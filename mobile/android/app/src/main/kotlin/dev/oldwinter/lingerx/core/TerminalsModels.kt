package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlin.math.roundToInt

@Serializable
data class TerminalOscStatusDto(
    val state: String = "",
    val kind: String = "",
    val msg: String = "",
    val app: String = "",
    val detail: String = "",
    val title: String = "",
    val progress: Double? = null,
) {
    fun progressPercent(): Int? {
        val raw = progress ?: return null
        if (raw.isNaN() || raw.isInfinite()) return null
        return raw.roundToInt().coerceIn(0, 100)
    }
}

@Serializable
data class TerminalComputerDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("display_name") val displayName: String = "",
    val status: String = "online",
    val online: Boolean = true,
    val platform: String = "",
) {
    val label: String get() = displayName.ifBlank { computerId }
}

@Serializable
data class TerminalMachineDto(
    val name: String = "",
    val id: String = "",
    val host: String = "",
    val state: String = "",
    val online: Boolean = true,
    val version: String = "",
    @SerialName("live_count") val liveCount: Int = 0,
    @SerialName("blocked_count") val blockedCount: Int = 0,
)

@Serializable
data class TerminalTemplateDto(
    val name: String = "",
    val description: String = "",
    val command: String = "",
    val argv: List<String> = emptyList(),
    val line: String = "",
    val agent: String = "",
    val cwd: String = "",
    val keep: Boolean = true,
)

@Serializable
data class TerminalCoreStatusDto(
    val available: Boolean = false,
    val version: String = "",
    @SerialName("core_id") val coreId: String = "",
    @SerialName("core_name") val coreName: String = "",
    @SerialName("live_count") val liveCount: Int = 0,
    @SerialName("finished_count") val finishedCount: Int = 0,
    @SerialName("blocked_count") val blockedCount: Int = 0,
    @SerialName("working_count") val workingCount: Int = 0,
    val reason: String = "",
)

@Serializable
data class TerminalItemDto(
    val address: String = "",
    val name: String = "",
    @SerialName("display_name") val displayName: String = "",
    val machine: String = "",
    val app: String = "",
    val template: String = "",
    val title: String = "",
    val where: String = "",
    val cwd: String = "",
    val state: String = "live",
    @SerialName("effective_state") val effectiveState: String = "",
    val status: TerminalOscStatusDto? = null,
    val turn: Int = 0,
    val keep: Boolean = false,
    val parent: String = "",
    val argv: List<String> = emptyList(),
    val command: String = "",
    @SerialName("room_label") val roomLabel: String = "",
    @SerialName("work_item_label") val workItemLabel: String = "",
    val preview: String = "",
    val progress: Int? = null,
    @SerialName("exit_code") val exitCode: Int? = null,
    val signal: String = "",
    @SerialName("is_blocked") val isBlocked: Boolean = false,
    @SerialName("is_working") val isWorking: Boolean = false,
    @SerialName("is_idle") val isIdle: Boolean = false,
    @SerialName("is_finished") val isFinished: Boolean = false,
    @SerialName("created_ms") val createdMs: Long = 0L,
    @SerialName("status_ms") val statusMs: Long = 0L,
) {
    val resolvedDisplayName: String
        get() = displayName.ifBlank { name.ifBlank { address } }

    val resolvedMachine: String
        get() {
            val trimmed = machine.trim()
            if (trimmed.isNotEmpty() && !trimmed.equals("local", ignoreCase = true)) {
                return trimmed
            }
            val slash = address.indexOf('/')
            if (slash > 0) {
                val prefix = address.substring(0, slash).trim()
                if (prefix.isNotEmpty() && !prefix.equals("local", ignoreCase = true)) {
                    return prefix
                }
            }
            return ""
        }

    val resolvedEffectiveState: String
        get() {
            val eff = effectiveState.trim().lowercase()
            if (eff.isNotEmpty()) return eff
            val st = status?.state?.trim()?.lowercase().orEmpty()
            if (st.isNotEmpty()) return st
            return when (state.trim().lowercase()) {
                "finished", "exited", "stopped" -> {
                    if ((exitCode != null && exitCode != 0) || signal.isNotBlank()) "error" else "done"
                }
                else -> "idle"
            }
        }

    val isStatusBlocked: Boolean
        get() = isBlocked || resolvedEffectiveState == "blocked"

    val isStatusRunning: Boolean
        get() = isWorking || resolvedEffectiveState in setOf("working", "running", "busy")

    val isStatusFinished: Boolean
        get() = isFinished ||
            state.trim().lowercase() in setOf("finished", "exited", "stopped") ||
            resolvedEffectiveState in setOf("done", "error", "failed")

    val isStatusIdle: Boolean
        get() = !isStatusBlocked && !isStatusRunning && !isStatusFinished

    val resolvedApp: String
        get() = app.ifBlank {
            status?.app?.takeIf { it.isNotBlank() }
                ?: template.takeIf { it.isNotBlank() }
                ?: argv.firstOrNull()?.takeIf { it.isNotBlank() }
                ?: "shell"
        }

    val resolvedCommand: String
        get() = command.ifBlank {
            argv.joinToString(" ").trim().ifBlank { resolvedApp }
        }

    val resolvedPreview: String
        get() = preview.ifBlank {
            status?.msg?.takeIf { it.isNotBlank() }
                ?: status?.title?.takeIf { it.isNotBlank() }
                ?: title.takeIf { it.isNotBlank() }
                ?: where
        }

    val resolvedProgress: Int?
        get() = if (isStatusFinished) null else (progress ?: status?.progressPercent())
}

@Serializable
data class TerminalsListResultDto(
    val available: Boolean = false,
    @SerialName("computer_offline") val computerOffline: Boolean = false,
    @SerialName("not_connected") val notConnected: Boolean = false,
    @SerialName("unavailable_reason") val unavailableReason: String = "",
    @SerialName("sync_error") val syncError: String = "",
    @SerialName("selected_computer_id") val selectedComputerId: String = "",
    val computers: List<TerminalComputerDto> = emptyList(),
    @SerialName("core_status") val coreStatus: TerminalCoreStatusDto? = null,
    val machines: List<TerminalMachineDto> = emptyList(),
    val templates: List<TerminalTemplateDto> = emptyList(),
    val terminals: List<TerminalItemDto> = emptyList(),
    val demo: Boolean = false,
)

@Serializable
data class TerminalReadResultDto(
    val address: String = "",
    @SerialName("computer_id") val computerId: String = "",
    val terminal: TerminalItemDto? = null,
    val text: String = "",
    val complete: Boolean = true,
    val how: String = "",
    val why: String = "",
    val lines: Int = TerminalsLogic.DEFAULT_SCROLLBACK_LINES,
    @SerialName("line_count") val lineCount: Int = 0,
    @SerialName("attach_mode") val attachMode: String = "disconnected",
    @SerialName("attach_active") val attachActive: Boolean = false,
    val observe: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class TerminalAttachStateDto(
    val address: String = "",
    @SerialName("computer_id") val computerId: String = "",
    val active: Boolean = false,
    val mode: String = "disconnected",
    val observe: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class TerminalAttachEventDto(
    val kind: String = "",
    val address: String = "",
    @SerialName("computer_id") val computerId: String = "",
    val text: String = "",
    val replace: Boolean = false,
    val mode: String = "",
    val complete: Boolean = true,
    val how: String = "",
    val why: String = "",
    val status: TerminalOscStatusDto? = null,
    @SerialName("effective_state") val effectiveState: String = "",
    @SerialName("exit_code") val exitCode: Int? = null,
    val reason: String = "",
    val error: String = "",
)

@Serializable
data class TerminalActionResultDto(
    val ok: Boolean = false,
    val address: String = "",
    @SerialName("computer_id") val computerId: String = "",
    val sent: Boolean = false,
    val keys: List<String> = emptyList(),
    val state: String = "",
    val status: String = "",
    val effect: String = "",
    val reason: String = "",
    @SerialName("exit_code") val exitCode: Int? = null,
    val removed: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class TerminalLaunchResultDto(
    val terminal: TerminalItemDto? = null,
    @SerialName("computer_id") val computerId: String = "",
    val demo: Boolean = false,
)

enum class TerminalStatusFilter(val key: String) {
    ALL("all"),
    BLOCKED("blocked"),
    RUNNING("running"),
    IDLE("idle"),
    ;

    companion object {
        fun fromKey(key: String): TerminalStatusFilter =
            entries.firstOrNull { it.key == key } ?: ALL
    }
}

data class TerminalMachineOption(
    val id: String,
    val name: String,
    val isRemote: Boolean,
    val online: Boolean,
)

data class TerminalStatusCounts(
    val all: Int = 0,
    val blocked: Int = 0,
    val running: Int = 0,
    val idle: Int = 0,
)

data class OutputFilterResult(
    val text: String,
    val matchCount: Int,
    val totalLines: Int,
)

data class QuickLaunchPreset(
    val id: String,
    val label: String,
    val command: String,
    val agent: String,
)

data class TerminalQuickKey(
    val id: String,
    val label: String,
    val key: String,
    val requiresInterruptConfirm: Boolean = false,
)

object TerminalsLogic {
    const val MACHINE_ALL: String = "__all__"
    const val MACHINE_LOCAL: String = "__local__"
    const val DEFAULT_SCROLLBACK_LINES: Int = 120
    const val MAX_TERMINAL_BUFFER_CHARS: Int = 256 * 1024

    val SCROLLBACK_DEPTHS: List<Int> = listOf(120, 500, 2000)

    val PRIMARY_QUICK_KEYS: List<TerminalQuickKey> = listOf(
        TerminalQuickKey(id = "y", label = "y", key = "y"),
        TerminalQuickKey(id = "n", label = "n", key = "n"),
        TerminalQuickKey(id = "enter", label = "Enter", key = "enter"),
        TerminalQuickKey(id = "esc", label = "Esc", key = "esc"),
        TerminalQuickKey(id = "ctrl_c", label = "Ctrl+C", key = "ctrl+c", requiresInterruptConfirm = true),
        TerminalQuickKey(id = "tab", label = "Tab", key = "tab"),
        TerminalQuickKey(id = "up", label = "\u2191", key = "up"),
        TerminalQuickKey(id = "down", label = "\u2193", key = "down"),
        TerminalQuickKey(id = "left", label = "\u2190", key = "left"),
        TerminalQuickKey(id = "right", label = "\u2192", key = "right"),
    )

    val EXTRA_QUICK_KEYS: List<TerminalQuickKey> = listOf(
        TerminalQuickKey(id = "ctrl_d", label = "Ctrl+D", key = "ctrl+d"),
        TerminalQuickKey(id = "ctrl_z", label = "Ctrl+Z", key = "ctrl+z"),
        TerminalQuickKey(id = "ctrl_l", label = "Ctrl+L", key = "ctrl+l"),
        TerminalQuickKey(id = "shift_tab", label = "Shift+Tab", key = "shift+tab"),
        TerminalQuickKey(id = "pgup", label = "PgUp", key = "pageup"),
        TerminalQuickKey(id = "pgdn", label = "PgDn", key = "pagedown"),
        TerminalQuickKey(id = "space", label = "Space", key = "space"),
    )

    val QUICK_CLI_PRESETS: List<QuickLaunchPreset> = listOf(
        QuickLaunchPreset(id = "cli_claude", label = "Claude Code", command = "claude", agent = "claude"),
        QuickLaunchPreset(id = "cli_codex", label = "Codex CLI", command = "codex", agent = "codex"),
        QuickLaunchPreset(id = "cli_shell", label = "Interactive Shell", command = "zsh -l", agent = "shell"),
    )

    fun nextScrollbackDepth(current: Int): Int = when {
        current < 400 -> 500
        current < 1500 -> 2000
        else -> DEFAULT_SCROLLBACK_LINES
    }

    fun countLines(text: String): Int {
        val trimmed = text.trimEnd('\n')
        if (trimmed.isEmpty()) return 0
        var count = 1
        for (ch in trimmed) {
            if (ch == '\n') count++
        }
        return count
    }

    fun filterOutputLines(output: String, query: String): OutputFilterResult {
        val total = countLines(output)
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) {
            return OutputFilterResult(text = output, matchCount = total, totalLines = total)
        }
        if (output.isEmpty()) {
            return OutputFilterResult(text = "", matchCount = 0, totalLines = 0)
        }
        val lines = output.trimEnd('\n').split('\n')
        val matched = lines.filter { it.lowercase().contains(needle) }
        return OutputFilterResult(
            text = matched.joinToString("\n"),
            matchCount = matched.size,
            totalLines = total,
        )
    }

    fun appendOutputBuffer(
        current: String,
        chunk: String,
        replace: Boolean,
        maxChars: Int = MAX_TERMINAL_BUFFER_CHARS,
    ): String {
        val combined = if (replace) chunk else current + chunk
        return if (maxChars > 0 && combined.length > maxChars) {
            var start = combined.length - maxChars
            if (start < combined.length && Character.isLowSurrogate(combined[start])) {
                start++
            }
            combined.substring(start)
        } else {
            combined
        }
    }

    fun matchesMachine(term: TerminalItemDto, machineFilter: String): Boolean = when (machineFilter) {
        "", MACHINE_ALL -> true
        MACHINE_LOCAL -> term.resolvedMachine.isEmpty()
        else -> term.resolvedMachine.equals(machineFilter, ignoreCase = true)
    }

    fun matchesStatus(term: TerminalItemDto, filter: TerminalStatusFilter): Boolean = when (filter) {
        TerminalStatusFilter.ALL -> true
        TerminalStatusFilter.BLOCKED -> term.isStatusBlocked
        TerminalStatusFilter.RUNNING -> term.isStatusRunning
        TerminalStatusFilter.IDLE -> term.isStatusIdle
    }

    fun matchesQuery(term: TerminalItemDto, query: String): Boolean {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) return true
        val haystack = buildString {
            append(term.resolvedDisplayName).append(' ')
            append(term.address).append(' ')
            append(term.resolvedApp).append(' ')
            append(term.resolvedCommand).append(' ')
            append(term.cwd).append(' ')
            append(term.resolvedMachine).append(' ')
            append(term.resolvedPreview).append(' ')
            append(term.status?.msg.orEmpty()).append(' ')
            append(term.status?.title.orEmpty()).append(' ')
            append(term.roomLabel).append(' ')
            append(term.workItemLabel)
        }.lowercase()
        return haystack.contains(needle)
    }

    fun sortRank(term: TerminalItemDto): Int = when {
        term.isStatusBlocked -> 0
        term.isStatusRunning -> 1
        term.isStatusIdle -> 2
        else -> 3
    }

    fun filterTerminals(
        terminals: List<TerminalItemDto>,
        machineFilter: String = MACHINE_ALL,
        statusFilter: TerminalStatusFilter = TerminalStatusFilter.ALL,
        query: String = "",
    ): List<TerminalItemDto> = terminals
        .filter { term ->
            matchesMachine(term, machineFilter) &&
                matchesStatus(term, statusFilter) &&
                matchesQuery(term, query)
        }
        .sortedWith(compareBy<TerminalItemDto> { sortRank(it) }.thenBy { it.address })

    fun countByStatus(
        terminals: List<TerminalItemDto>,
        machineFilter: String = MACHINE_ALL,
        query: String = "",
    ): TerminalStatusCounts {
        var all = 0
        var blocked = 0
        var running = 0
        var idle = 0
        terminals.forEach { term ->
            if (!matchesMachine(term, machineFilter) || !matchesQuery(term, query)) return@forEach
            all++
            when {
                term.isStatusBlocked -> blocked++
                term.isStatusRunning -> running++
                term.isStatusIdle -> idle++
            }
        }
        return TerminalStatusCounts(all = all, blocked = blocked, running = running, idle = idle)
    }

    fun buildMachineOptions(
        machines: List<TerminalMachineDto>,
        terminals: List<TerminalItemDto>,
    ): List<TerminalMachineOption> {
        val seen = linkedSetOf<String>()
        val result = mutableListOf(
            TerminalMachineOption(id = MACHINE_ALL, name = "", isRemote = false, online = true),
            TerminalMachineOption(id = MACHINE_LOCAL, name = "", isRemote = false, online = true),
        )
        machines.forEach { mach ->
            val name = mach.name.trim()
            if (name.isNotEmpty() && !name.equals("local", ignoreCase = true) && seen.add(name.lowercase())) {
                result.add(TerminalMachineOption(id = name, name = name, isRemote = true, online = mach.online))
            }
        }
        terminals.forEach { term ->
            val name = term.resolvedMachine
            if (name.isNotEmpty() && seen.add(name.lowercase())) {
                result.add(TerminalMachineOption(id = name, name = name, isRemote = true, online = true))
            }
        }
        return result
    }

    /**
     * Checks only the structured OSC 7501 status kind field (never matches natural-language prose).
     */
    fun isDestructiveBlockKind(status: TerminalOscStatusDto?): Boolean {
        val kind = status?.kind?.trim()?.lowercase().orEmpty()
        return kind == "destructive" || kind == "confirm_destructive"
    }
}
