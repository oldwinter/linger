package dev.oldwinter.lingerx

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

    override fun onCreate(arguments: Bundle?) {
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
            checkRoutes()
            checkFiles()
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
        await("switch to direct") { (vm.uiState.value.route as? AppRoute.RoomChat)?.roomId == "room_scout" }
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
    }

    private fun await(label: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 15_000L
        while (!condition()) {
            check(SystemClock.elapsedRealtime() < deadline) { "Timed out waiting for $label" }
            SystemClock.sleep(150)
        }
    }

    private fun node(label: String): AccessibilityNodeInfo? {
        fun find(n: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
            if (n == null) return null
            if (n.isVisibleToUser && (n.text?.toString() == label || n.contentDescription?.toString() == label)) return n
            for (i in 0 until n.childCount) find(n.getChild(i))?.let { return it }
            return null
        }
        return find(uiAutomation.rootInActiveWindow)
    }

    private fun visible(label: String) = await(label) { node(label) != null }

    private fun tap(label: String) {
        await("tap $label") {
            var target = node(label)
            while (target != null && !target.isClickable) target = target.parent
            target?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
        uiAutomation.waitForIdle(450L, 5_000L)
    }

    private fun back() {
        sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        uiAutomation.waitForIdle(450L, 5_000L)
    }
}
