package dev.oldwinter.lingerx

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.view.KeyEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.lifecycle.ViewModelProvider
import dev.oldwinter.lingerx.core.*

/**
 * Run on an empty, English, offline AVD with the debug and androidTest APKs.
 * adb shell am instrument -w dev.oldwinter.lingerx.mobile.debug.test/dev.oldwinter.lingerx.BotRoutesInstrumentation
 * Uses platform accessibility actions to test the installed app, including same-room navigation.
 */
class BotRoutesInstrumentation : Instrumentation() {
    private lateinit var vm: LingerAppViewModel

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
            val activity = startActivitySync(
                Intent(targetContext, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            ) as MainActivity
            runOnMainSync { vm = ViewModelProvider(activity)[LingerAppViewModel::class.java] }
            await("offline core") { vm.uiState.value.nativeCoreActive }
            val initial = vm.uiState.value
            check(initial.core.demoMode || (initial.core.activeHost == null && initial.settingsScope.hosts.isEmpty()))
            if (!initial.core.demoMode) runOnMainSync { vm.enableDemoAndEnter() }
            await("demo") { vm.uiState.value.core.demoMode && node("Feed") != null }
            when (scenario) {
                "lock" -> checkLock()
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
            pixels.apply { for (i in indices) this[i] = android.graphics.Color.green(this[i]) }
        } finally {
            image.recycle()
        }
    }

    private fun checkLockTransition(before: IntArray, frames: List<IntArray>, locked: IntArray) {
        val prompt = locked.indices.filter { locked[it] - before[it] > 96 }
        val privateUi = locked.indices.filter { before[it] - locked[it] > 96 }
        check(prompt.isNotEmpty() && privateUi.isNotEmpty() && frames.isNotEmpty())
        frames.forEach { frame ->
            val showsPrompt = prompt.count { frame[it] > before[it] + 32 } > prompt.size / 2
            val showsPrivateUi = privateUi.count { frame[it] > locked[it] + 16 } > privateUi.size / 10
            check(!showsPrompt || !showsPrivateUi) { "A private window overlaps the lock prompt" }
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
            uiAutomation.waitForIdle(500L, 5_000L)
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
            target?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
        uiAutomation.waitForIdle(450L, 5_000L)
    }

    private fun back() {
        sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        uiAutomation.waitForIdle(450L, 5_000L)
    }
}
