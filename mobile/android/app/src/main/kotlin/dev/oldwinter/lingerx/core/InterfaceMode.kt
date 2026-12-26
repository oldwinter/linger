package dev.oldwinter.lingerx.core

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.decodeFromJsonElement
import java.io.File
import java.security.MessageDigest
import java.time.LocalDate
import java.util.concurrent.atomic.AtomicBoolean

enum class InterfaceMode {
    SIMPLE,
    EXPERT;

    val layoutKind: InterfaceLayoutKind
        get() = if (this == SIMPLE) InterfaceLayoutKind.EVERYDAY else InterfaceLayoutKind.ENGINEERING

    fun toggled(): InterfaceMode = if (this == SIMPLE) EXPERT else SIMPLE
}

enum class InterfaceLayoutKind {
    EVERYDAY,
    ENGINEERING,
}

/**
 * Declarative capability policy mapping persisted [InterfaceMode.SIMPLE] / [InterfaceMode.EXPERT]
 * preferences to Everyday Mode vs Engineering Mode capabilities (parity with Web `layout-policy.ts`
 * and iOS `InterfaceLayoutPolicy`).
 */
data class InterfaceLayoutPolicy(
    val mode: InterfaceMode,
    val layoutKind: InterfaceLayoutKind,
    val showTerminals: Boolean,
    val showWorkspaceBrowser: Boolean,
    val showChatStatusTelemetry: Boolean,
    val showContextTelemetryMenu: Boolean,
    val showHardwareTelemetry: Boolean,
    val showRawCodeDiffs: Boolean,
    val showRawCliToolTraces: Boolean,
    val simplifyApprovalCards: Boolean,
    val showRoomOrganizeMenu: Boolean,
    val showAdvancedRoomFilters: Boolean,
    val showLibraryAndAutomations: Boolean,
    val showPendingApprovals: Boolean,
    val showGraduationPrompts: Boolean,
    val showPreviewBanner: Boolean,
) {
    val isEveryday: Boolean get() = layoutKind == InterfaceLayoutKind.EVERYDAY
    val isEngineering: Boolean get() = layoutKind == InterfaceLayoutKind.ENGINEERING

    companion object {
        val EVERYDAY = InterfaceLayoutPolicy(
            mode = InterfaceMode.SIMPLE,
            layoutKind = InterfaceLayoutKind.EVERYDAY,
            showTerminals = false,
            showWorkspaceBrowser = false,
            showChatStatusTelemetry = false,
            showContextTelemetryMenu = false,
            showHardwareTelemetry = false,
            showRawCodeDiffs = false,
            showRawCliToolTraces = false,
            simplifyApprovalCards = true,
            showRoomOrganizeMenu = false,
            showAdvancedRoomFilters = false,
            showLibraryAndAutomations = true,
            showPendingApprovals = true,
            showGraduationPrompts = false,
            showPreviewBanner = false,
        )

        val ENGINEERING = InterfaceLayoutPolicy(
            mode = InterfaceMode.EXPERT,
            layoutKind = InterfaceLayoutKind.ENGINEERING,
            showTerminals = true,
            showWorkspaceBrowser = true,
            showChatStatusTelemetry = true,
            showContextTelemetryMenu = true,
            showHardwareTelemetry = true,
            showRawCodeDiffs = true,
            showRawCliToolTraces = true,
            simplifyApprovalCards = false,
            showRoomOrganizeMenu = true,
            showAdvancedRoomFilters = true,
            showLibraryAndAutomations = true,
            showPendingApprovals = true,
            showGraduationPrompts = false,
            showPreviewBanner = false,
        )

        fun resolve(mode: InterfaceMode): InterfaceLayoutPolicy =
            if (mode == InterfaceMode.SIMPLE) EVERYDAY else ENGINEERING
    }
}

enum class AdvancedAction { ROUTINE, TERMINAL, JURY }

@Serializable
data class ModeHistory(
    val choice: InterfaceMode? = null,
    val upgraded: Boolean = false,
    val activeDays: Set<Long> = emptySet(),
    val operations: Map<Long, Int> = emptyMap(),
    val lastAction: AdvancedAction? = null,
    val explored: Boolean = false,
    val prompted: Boolean = false,
) {
    val mode: InterfaceMode get() = choice ?: if (upgraded) InterfaceMode.EXPERT else InterfaceMode.SIMPLE
    val eligible: Boolean get() = mode == InterfaceMode.SIMPLE && !prompted && choice == null
    val canExplore: Boolean get() = eligible && !explored && activeDays.size >= 5

    fun active(day: Long): ModeHistory =
        if (!eligible || explored || day in activeDays || activeDays.size >= 5) this
        else copy(activeDays = activeDays + day)

    private fun recent(day: Long) = operations.filterKeys { it in (day - 6)..day }

    fun completed(day: Long, action: AdvancedAction): ModeHistory {
        if (!eligible) return this
        val days = recent(day)
        return active(day).copy(
            operations = days + (day to ((days[day] ?: 0) + 1).coerceAtMost(3)),
            lastAction = action,
        )
    }

    fun invitation(day: Long): AdvancedAction? {
        val days = recent(day)
        return lastAction?.takeIf { eligible && days.size >= 2 && days.values.sum() >= 3 }
    }

    fun finish(choice: InterfaceMode? = this.choice) =
        ModeHistory(choice = choice, upgraded = upgraded, prompted = true, explored = true)
}

// A receipt belongs to the original user gesture. No event IDs, commands or text are stored.
class ActionReceipt(private val credit: () -> Unit) {
    private val done = AtomicBoolean()
    fun success() {
        if (done.compareAndSet(false, true)) credit()
    }
}

class ModeSession(
    val target: String,
    initial: ModeHistory,
    private val today: () -> Long = { LocalDate.now().toEpochDay() },
    private val save: (ModeHistory) -> Unit,
) {
    var history by mutableStateOf(initial)
        private set
    var preview by mutableStateOf(false)
        private set
    val effectiveMode: InterfaceMode get() = history.mode
    val simple: Boolean get() = history.mode == InterfaceMode.SIMPLE
    val policy: InterfaceLayoutPolicy get() = InterfaceLayoutPolicy.resolve(effectiveMode)
    val canShowGraduationPrompt: Boolean get() = false
    val canShowPreviewBanner: Boolean get() = false

    private fun update(next: ModeHistory) {
        if (next != history) {
            save(next)
            history = next
        }
    }

    fun active() = update(history.active(today()))
    fun explored() = update(history.copy(explored = true, activeDays = emptySet()))
    fun completed(action: AdvancedAction) = update(history.completed(today(), action))
    fun invitation(): AdvancedAction? = null
    fun shown() = update(history.finish())
    fun choose(mode: InterfaceMode) {
        update(history.finish(mode))
        preview = false
    }

    fun toggleMode(): InterfaceMode {
        val next = effectiveMode.toggled()
        choose(next)
        return next
    }

    @Deprecated("Temporary preview bar is retired; use choose(InterfaceMode.EXPERT) directly.")
    fun previewExpert() {
        choose(InterfaceMode.EXPERT)
    }

    @Deprecated("Temporary preview bar is retired; use choose(InterfaceMode.SIMPLE) directly.")
    fun returnToSimple() {
        choose(InterfaceMode.SIMPLE)
    }
}

internal fun localKey(vararg parts: String): String =
    MessageDigest.getInstance("SHA-256").digest(parts.joinToString("\u0000").toByteArray()).toHexString()

internal fun CoreScopeDto.modeAccount(): String? {
    if (demoMode) return "demo"
    // Go persists the confirmed account on the paired host while a reconnect clears identity.
    val id = identity?.account?.id?.takeIf { it.isNotBlank() } ?: activeHost?.accountId
    if (!id.isNullOrBlank()) return localKey("account", id)
    val actor = currentActorId()
    return if (actor.isBlank()) null else localKey("actor", tenantId.orEmpty(), actor)
}

internal fun CoreScopeDto.draftTarget(owner: String) =
    if (usesWorkspaceContract && !demoMode) localKey("workspace", workspaceScope.orEmpty(), owner)
    else localKey(owner, activeHost?.id.orEmpty(), tenantId?.ifBlank { null } ?: activeHost?.tenantId.orEmpty())

internal fun legacyOwners(hosts: List<HostProfileDto>): Set<String> =
    hosts.map { host ->
        host.accountId?.takeIf { it.isNotBlank() }?.let { localKey("account", it) } ?: localKey("host", host.id)
    }.toSet().ifEmpty { setOf("first") }

/** Device-private preferences. Only accounts present at migration inherit the full layout. */
class InterfaceModeStore(context: Context) {
    private val prefs = context.getSharedPreferences("interface_modes_v1", Context.MODE_PRIVATE)
    @Volatile
    var current: ModeSession? = null
        private set

    init {
        // The old app created this directory even before pairing. Check before CoreBridge.start.
        if (!prefs.contains("legacy") && !File(context.filesDir, "linger-core").isDirectory) {
            prefs.edit().putStringSet("legacy", emptySet()).apply()
        }
    }

    fun interact(state: LingerUiState) {
        if (state.route !is AppRoute.Connect && !state.core.biometricLocked && !state.core.demoMode) {
            current?.active()
        }
    }

    fun migrate(hosts: List<HostProfileDto>) {
        if (!prefs.contains("legacy")) prefs.edit().putStringSet("legacy", legacyOwners(hosts)).apply()
    }

    fun bind(core: CoreScopeDto): ModeSession {
        val host = localKey("host", core.activeHost?.id.orEmpty())
        val account = core.modeAccount()
        val owner = account ?: host
        val target = core.draftTarget(owner)
        current?.takeIf { it.target == target }?.let { return it }
        val key = "history.$owner"
        val legacy = prefs.getStringSet("legacy", null)
        val upgraded = legacy == null || owner in legacy || host in legacy || "first" in legacy
        val saved = prefs.getString(key, null)?.let {
            runCatching { CoreBridgeJson.decodeFromString<ModeHistory>(it) }.getOrNull()
        }
        val initial = saved ?: ModeHistory(upgraded = upgraded)
        if (legacy != null && upgraded && account != null && !core.demoMode) {
            prefs.edit().putStringSet("legacy", legacy - owner - host - "first")
                .putString(key, CoreBridgeJson.encodeToString(initial)).apply()
        }
        return ModeSession(target, initial) { value ->
            prefs.edit().putString(key, CoreBridgeJson.encodeToString(value)).apply()
        }.also { current = it }
    }
}

internal fun terminalAction(type: String, blockedReply: Boolean): Boolean =
    type == "terminals.launch" || (type == "terminals.sendPrompt" && !blockedReply)

internal fun ActionResponseDto.confirmsTerminalAction(type: String): Boolean {
    if (!ok) return false
    val payload = data ?: return false
    return runCatching {
        when (type) {
            "terminals.launch" -> CoreBridgeJson.decodeFromJsonElement<TerminalLaunchResultDto>(payload)
                .let { !it.demo && !it.terminal?.address.isNullOrBlank() }
            "terminals.sendPrompt" -> CoreBridgeJson.decodeFromJsonElement<TerminalActionResultDto>(payload)
                .let { !it.demo && it.sent }
            else -> false
        }
    }.getOrDefault(false)
}

internal val rootDestinations = listOf(RootTab.FEED, RootTab.BOTS, RootTab.SESSIONS, RootTab.ACTIVITY, RootTab.MORE)

internal fun LingerUiState.pendingCount(includeTerminals: Boolean = true): Int {
    val decisionCount = maxOf(
        core.pendingDecisionCount,
        liveScope.pendingDecisions.size,
        roomsScope.pendingDecisions.size,
    )
    if (!includeTerminals) return decisionCount
    return maxOf(
        decisionCount + maxOf(core.blockedTerminalCount, liveScope.blockedTerminals.size),
        if (core.needsYouAvailable) core.needsYouCounts.needsYou else 0,
        if (liveScope.needsYouAvailable) liveScope.needsYouCounts.needsYou else 0,
    )
}

internal fun LingerUiState.canInvite(): Boolean =
    route == AppRoute.Main(RootTab.FEED) && core.isConnected && core.online &&
        !core.demoMode && !core.biometricLocked && !core.suspended && !busy && !isRefreshing &&
        activeVoiceSession == null && minimizedVoice == null && toast == null && bannerError == null &&
        pendingCount() == 0 && liveScope.activeRuns.isEmpty() && liveScope.runningTasks.isEmpty() &&
        roomsScope.workingRoomIds.values.none { it } && roomsScope.runningTasksByRoom.values.all { it.isEmpty() }
