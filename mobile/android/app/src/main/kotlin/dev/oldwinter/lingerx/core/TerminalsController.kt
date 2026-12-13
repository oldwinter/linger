package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put

data class TerminalsListUiState(
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val refreshing: Boolean = false,
    val available: Boolean = true,
    val computerOffline: Boolean = false,
    val notConnected: Boolean = false,
    val unavailableReason: String = "",
    val syncError: String? = null,
    val selectedComputerId: String = "",
    val computers: List<TerminalComputerDto> = emptyList(),
    val coreStatus: TerminalCoreStatusDto? = null,
    val machines: List<TerminalMachineDto> = emptyList(),
    val templates: List<TerminalTemplateDto> = emptyList(),
    val terminals: List<TerminalItemDto> = emptyList(),
    val machineFilter: String = TerminalsLogic.MACHINE_ALL,
    val statusFilter: TerminalStatusFilter = TerminalStatusFilter.ALL,
    val searchOpen: Boolean = false,
    val searchQuery: String = "",
    val demo: Boolean = false,
) {
    val activeComputer: TerminalComputerDto?
        get() = computers.firstOrNull { it.computerId == selectedComputerId }
            ?: computers.firstOrNull()

    val filteredTerminals: List<TerminalItemDto>
        get() = TerminalsLogic.filterTerminals(
            terminals = terminals,
            machineFilter = machineFilter,
            statusFilter = statusFilter,
            query = searchQuery,
        )

    val statusCounts: TerminalStatusCounts
        get() = TerminalsLogic.countByStatus(
            terminals = terminals,
            machineFilter = machineFilter,
            query = searchQuery,
        )

    val machineOptions: List<TerminalMachineOption>
        get() = TerminalsLogic.buildMachineOptions(machines = machines, terminals = terminals)
}

data class TerminalDetailUiState(
    val address: String = "",
    val computerId: String = "",
    val terminal: TerminalItemDto? = null,
    val output: String = "",
    val complete: Boolean = true,
    val readHow: String = "",
    val readWhy: String = "",
    val readLines: Int = TerminalsLogic.DEFAULT_SCROLLBACK_LINES,
    val lineCount: Int = 0,
    val loading: Boolean = false,
    val actionBusy: Boolean = false,
    val attachActive: Boolean = false,
    val attachMode: String = "disconnected", // "websocket" | "polling" | "disconnected"
    val observe: Boolean = true,
    val wrapLines: Boolean = false,
    val searchOpen: Boolean = false,
    val searchQuery: String = "",
    val moreKeysOpen: Boolean = false,
    val promptDraft: String = "",
    val error: String? = null,
    val scrollBottomSeq: Long = 0L,
) {
    val canControl: Boolean
        get() = attachActive &&
            (attachMode == "websocket" || attachMode == "polling") &&
            !observe &&
            terminal?.isStatusFinished != true

    val filteredOutput: OutputFilterResult
        get() = if (searchOpen && searchQuery.isNotBlank()) {
            TerminalsLogic.filterOutputLines(output, searchQuery)
        } else {
            OutputFilterResult(
                text = output,
                matchCount = TerminalsLogic.countLines(output),
                totalLines = TerminalsLogic.countLines(output),
            )
        }
}

enum class TerminalLaunchMode {
    PRESET,
    COMMAND,
}

data class TerminalLaunchUiState(
    val open: Boolean = false,
    val mode: TerminalLaunchMode = TerminalLaunchMode.PRESET,
    val selectedTemplate: String = "",
    val selectedQuickPresetId: String = "",
    val task: String = "",
    val command: String = "",
    val machineId: String = "", // "" = local
    val cwd: String = "",
    val name: String = "",
    val busy: Boolean = false,
    val error: String? = null,
)

/**
 * Screen-scoped feature controller for herdr-core Terminals (list, live detail
 * streaming/polling, quick keys, prompt send, interrupt/kill/remove, and launch sheet).
 */
class TerminalsController(
    private val scope: CoroutineScope,
    private val isNativeCoreActive: () -> Boolean,
    private val refreshLiveScope: () -> Unit = {},
    private val showToast: (message: String, isError: Boolean) -> Unit = { _, _ -> },
    private val strings: (Int) -> String = { "" },
    private val dispatch: (String, JsonElement?) -> ActionResponseDto = { type, payload ->
        CoreBridge.dispatch(type, payload)
    },
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val fallbackPollIntervalMs: Long = 2_000L,
) {
    private val _list = MutableStateFlow(TerminalsListUiState())
    val list: StateFlow<TerminalsListUiState> = _list.asStateFlow()

    private val _detail = MutableStateFlow(TerminalDetailUiState())
    val detail: StateFlow<TerminalDetailUiState> = _detail.asStateFlow()

    private val _launch = MutableStateFlow(TerminalLaunchUiState())
    val launch: StateFlow<TerminalLaunchUiState> = _launch.asStateFlow()

    private var listLoadJob: Job? = null
    private var detailLoadJob: Job? = null
    private var attachStartJob: Job? = null
    private var detailPollJob: Job? = null
    private var detailSessionSeq: Long = 0L

    /** Cancels all active jobs and detaches any live terminal session. */
    fun reset() {
        closeDetail()
        listLoadJob?.cancel()
        listLoadJob = null
        _list.value = TerminalsListUiState()
        _launch.value = TerminalLaunchUiState()
    }

    // --- Terminals List ---

    fun loadList(computerId: String? = null, pullToRefresh: Boolean = false) {
        val targetComp = computerId?.trim() ?: _list.value.selectedComputerId
        if (!isNativeCoreActive()) {
            _list.update {
                it.copy(
                    loaded = true,
                    loading = false,
                    refreshing = false,
                    available = true,
                    notConnected = false,
                    syncError = null,
                )
            }
            return
        }

        listLoadJob?.cancel()
        _list.update {
            it.copy(
                loading = !it.loaded && !pullToRefresh,
                refreshing = pullToRefresh || it.loaded,
                syncError = null,
                selectedComputerId = targetComp.ifBlank { it.selectedComputerId },
            )
        }
        listLoadJob = scope.launch(ioDispatcher) {
            val payload = if (targetComp.isNotBlank()) {
                buildJsonObject { put("computer_id", targetComp) }
            } else {
                null
            }
            val resp = dispatch("terminals.list", payload)
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<TerminalsListResultDto>(resp.data)
                }.getOrNull()
                if (decoded != null) {
                    _list.update { prev ->
                        prev.copy(
                            loaded = true,
                            loading = false,
                            refreshing = false,
                            available = decoded.available,
                            computerOffline = decoded.computerOffline,
                            notConnected = decoded.notConnected,
                            unavailableReason = decoded.unavailableReason,
                            syncError = decoded.syncError.takeIf { it.isNotBlank() },
                            selectedComputerId = decoded.selectedComputerId.ifBlank { prev.selectedComputerId },
                            computers = decoded.computers,
                            coreStatus = decoded.coreStatus,
                            machines = decoded.machines,
                            templates = decoded.templates,
                            terminals = decoded.terminals,
                            demo = decoded.demo,
                        )
                    }
                    // Also keep detail terminal metadata fresh if detail is currently open.
                    val openAddr = _detail.value.address
                    if (openAddr.isNotBlank()) {
                        decoded.terminals.firstOrNull { it.address == openAddr }?.let { updated ->
                            _detail.update { d ->
                                if (d.address == openAddr) d.copy(terminal = updated) else d
                            }
                        }
                    }
                    return@launch
                }
            }
            _list.update { prev ->
                prev.copy(
                    loaded = true,
                    loading = false,
                    refreshing = false,
                    syncError = resp.message?.takeIf { it.isNotBlank() }
                        ?: strings(R.string.terminals_err_load).ifBlank { "Unable to load terminals" },
                )
            }
        }
    }

    fun selectComputer(computerId: String) {
        val clean = computerId.trim()
        if (clean.isEmpty() || clean == _list.value.selectedComputerId) return
        _list.update {
            it.copy(
                selectedComputerId = clean,
                machineFilter = TerminalsLogic.MACHINE_ALL,
                computerOffline = false,
                unavailableReason = "",
                syncError = null,
            )
        }
        loadList(computerId = clean, pullToRefresh = false)
    }

    fun setMachineFilter(machineId: String) {
        _list.update { it.copy(machineFilter = machineId) }
    }

    fun setStatusFilter(filter: TerminalStatusFilter) {
        _list.update { it.copy(statusFilter = filter) }
    }

    fun toggleSearch() {
        _list.update { prev ->
            val nextOpen = !prev.searchOpen
            prev.copy(
                searchOpen = nextOpen,
                searchQuery = if (nextOpen) prev.searchQuery else "",
            )
        }
    }

    fun setSearchQuery(query: String) {
        _list.update { it.copy(searchQuery = query) }
    }

    fun resetFilters() {
        _list.update {
            it.copy(
                machineFilter = TerminalsLogic.MACHINE_ALL,
                statusFilter = TerminalStatusFilter.ALL,
                searchQuery = "",
            )
        }
    }

    // --- Terminal Detail & Live Attach / Polling ---

    fun openDetail(address: String, computerId: String = "") {
        val cleanAddr = address.trim()
        if (cleanAddr.isEmpty()) return
        val resolvedComp = computerId.trim().ifBlank { _list.value.selectedComputerId }
        val knownTerm = _list.value.terminals.firstOrNull { it.address == cleanAddr }

        val prevAddr = _detail.value.address
        detailSessionSeq++
        val sessionId = detailSessionSeq
        detailLoadJob?.cancel()
        attachStartJob?.cancel()
        attachStartJob = null
        stopFallbackPolling()

        _detail.value = TerminalDetailUiState(
            address = cleanAddr,
            computerId = resolvedComp,
            terminal = knownTerm,
            readLines = TerminalsLogic.DEFAULT_SCROLLBACK_LINES,
            loading = isNativeCoreActive(),
        )

        if (!isNativeCoreActive()) return

        detailLoadJob = scope.launch(ioDispatcher) {
            if (prevAddr.isNotBlank()) {
                dispatch("terminals.attach.stop", buildJsonObject { put("address", prevAddr) })
                if (sessionId != detailSessionSeq) return@launch
            }
            val readOk = fetchReadSnapshotLocked(
                sessionId = sessionId,
                address = cleanAddr,
                computerId = resolvedComp,
                lines = TerminalsLogic.DEFAULT_SCROLLBACK_LINES,
                scrollToBottom = true,
            )
            if (sessionId != detailSessionSeq) return@launch
            val termFinished = _detail.value.terminal?.isStatusFinished == true
            if (readOk && !termFinished) {
                startAttachInternal(sessionId = sessionId, address = cleanAddr, computerId = _detail.value.computerId)
            }
        }
    }

    fun closeDetail() {
        val prevAddr = _detail.value.address
        detailSessionSeq++
        detailLoadJob?.cancel()
        detailLoadJob = null
        attachStartJob?.cancel()
        attachStartJob = null
        stopFallbackPolling()
        if (prevAddr.isNotBlank() && isNativeCoreActive()) {
            stopNativeAttachAsync(prevAddr)
        }
        _detail.value = TerminalDetailUiState()
    }

    fun refreshDetail(lines: Int = _detail.value.readLines) {
        val cur = _detail.value
        if (cur.address.isBlank() || !isNativeCoreActive()) return
        val sessionId = detailSessionSeq
        val targetLines = if (lines > 0) lines else TerminalsLogic.DEFAULT_SCROLLBACK_LINES
        _detail.update { it.copy(loading = true, readLines = targetLines, error = null) }
        scope.launch(ioDispatcher) {
            fetchReadSnapshotLocked(
                sessionId = sessionId,
                address = cur.address,
                computerId = cur.computerId,
                lines = targetLines,
                scrollToBottom = true,
            )
        }
    }

    fun cycleScrollbackDepth() {
        val nextDepth = TerminalsLogic.nextScrollbackDepth(_detail.value.readLines)
        _detail.update { it.copy(readLines = nextDepth) }
        refreshDetail(lines = nextDepth)
    }

    fun toggleLiveAttach() {
        val cur = _detail.value
        if (cur.address.isBlank() || cur.actionBusy || !isNativeCoreActive()) return
        if (cur.terminal?.isStatusFinished == true) return
        if (cur.attachActive) {
            stopAttach()
        } else {
            val sessionId = detailSessionSeq
            attachStartJob?.cancel()
            attachStartJob = scope.launch(ioDispatcher) {
                startAttachInternal(sessionId = sessionId, address = cur.address, computerId = cur.computerId)
            }
        }
    }

    fun toggleControl() {
        val cur = _detail.value
        val modeSupported = cur.attachMode == "websocket" || cur.attachMode == "polling"
        if (cur.actionBusy || !cur.attachActive || !modeSupported ||
            cur.terminal?.isStatusFinished == true || !isNativeCoreActive()) return
        val sessionId = detailSessionSeq
        val observe = !cur.observe
        _detail.update { it.copy(actionBusy = true, observe = true, error = null) }
        scope.launch(ioDispatcher) {
            val response = dispatch("terminals.attach.mode", buildJsonObject {
                put("address", cur.address)
                if (cur.computerId.isNotBlank()) put("computer_id", cur.computerId)
                put("observe", observe)
            })
            if (sessionId != detailSessionSeq) return@launch
            val state = response.data?.let {
                runCatching { CoreBridgeJson.decodeFromJsonElement<TerminalAttachStateDto>(it) }.getOrNull()
            }
            val respMode = state?.mode.orEmpty()
            val respModeSupported = respMode == "websocket" || respMode == "polling"
            val compMatches = cur.computerId.isBlank() ||
                state?.computerId.isNullOrBlank() ||
                state?.computerId == cur.computerId
            val confirmed = response.ok && state?.active == true && state.address == cur.address &&
                compMatches && respModeSupported && state.observe == observe
            _detail.update { prev ->
                val stillLive = prev.attachActive &&
                    (prev.attachMode == "websocket" || prev.attachMode == "polling")
                val errMsg = response.message?.takeIf { it.isNotBlank() }
                    ?: strings(R.string.terminals_mode_failed).ifBlank { "Unable to switch terminal control." }
                prev.copy(
                    computerId = state?.computerId?.takeIf { it.isNotBlank() } ?: prev.computerId,
                    attachMode = if (confirmed) respMode else prev.attachMode,
                    actionBusy = false,
                    observe = !confirmed || observe || !stillLive,
                    error = if (confirmed) null else errMsg,
                )
            }
            if (!confirmed && observe) stopAttach()
        }
    }

    fun stopAttach() {
        val cur = _detail.value
        attachStartJob?.cancel()
        attachStartJob = null
        stopFallbackPolling()
        _detail.update { it.copy(attachActive = false, observe = true, attachMode = "disconnected") }
        if (cur.address.isNotBlank() && isNativeCoreActive()) {
            stopNativeAttachAsync(cur.address)
        }
    }

    fun toggleDetailWrap() {
        _detail.update { it.copy(wrapLines = !it.wrapLines) }
    }

    fun toggleDetailSearch() {
        _detail.update { prev ->
            val next = !prev.searchOpen
            prev.copy(searchOpen = next, searchQuery = if (next) prev.searchQuery else "")
        }
    }

    fun setDetailSearchQuery(query: String) {
        _detail.update { it.copy(searchQuery = query) }
    }

    fun toggleMoreKeys() {
        _detail.update { it.copy(moreKeysOpen = !it.moreKeysOpen) }
    }

    fun setPromptDraft(text: String) {
        _detail.update { it.copy(promptDraft = text) }
    }

    fun requestScrollToBottom() {
        _detail.update { it.copy(scrollBottomSeq = it.scrollBottomSeq + 1L) }
    }

    fun handleAttachEvent(event: TerminalAttachEventDto) {
        val cur = _detail.value
        if (cur.address.isBlank() || event.address != cur.address) return
        if (cur.computerId.isNotBlank() && event.computerId.isNotBlank() && cur.computerId != event.computerId) return

        when (event.kind) {
            "output" -> {
                _detail.update { prev ->
                    if (prev.address != event.address) return@update prev
                    val updated = TerminalsLogic.appendOutputBuffer(
                        current = prev.output,
                        chunk = event.text,
                        replace = event.replace,
                    )
                    val mode = event.mode.ifBlank { prev.attachMode }
                    prev.copy(
                        output = updated,
                        lineCount = TerminalsLogic.countLines(updated),
                        complete = if (event.replace) event.complete else prev.complete,
                        readHow = if (event.replace && event.how.isNotBlank()) event.how else prev.readHow,
                        readWhy = if (event.replace) event.why else prev.readWhy,
                        attachMode = mode,
                        attachActive = mode != "disconnected" || prev.attachActive,
                        loading = false,
                        error = null,
                        scrollBottomSeq = prev.scrollBottomSeq + 1L,
                    )
                }
            }

            "mode" -> {
                val mode = event.mode.ifBlank { "disconnected" }
                val active = mode == "websocket" || mode == "polling"
                if (active) {
                    stopFallbackPolling()
                }
                _detail.update { prev ->
                    if (prev.address != event.address) return@update prev
                    prev.copy(
                        attachMode = mode,
                        attachActive = active,
                        observe = if (active) prev.observe else true,
                        error = if (active) null else prev.error,
                    )
                }
            }

            "status" -> {
                val st = event.status
                val eff = event.effectiveState.ifBlank { st?.state.orEmpty() }.lowercase()
                _detail.update { prev ->
                    if (prev.address != event.address) return@update prev
                    val existing = prev.terminal ?: TerminalItemDto(address = event.address)
                    val updated = existing.copy(
                        status = st,
                        effectiveState = eff.ifBlank { existing.effectiveState },
                        isBlocked = eff == "blocked",
                        isWorking = eff in setOf("working", "running", "busy"),
                        isIdle = eff in setOf("idle", "ready", "live", ""),
                        progress = st?.progressPercent(),
                    )
                    prev.copy(terminal = updated)
                }
            }

            "exit" -> {
                stopFallbackPolling()
                _detail.update { prev ->
                    if (prev.address != event.address) return@update prev
                    val existing = prev.terminal ?: TerminalItemDto(address = event.address)
                    val code = event.exitCode
                    val eff = if (code != null && code != 0) "error" else "done"
                    prev.copy(
                        attachActive = false,
                        observe = true,
                        attachMode = "disconnected",
                        terminal = existing.copy(
                            state = "finished",
                            effectiveState = eff,
                            status = null,
                            exitCode = code,
                            isBlocked = false,
                            isWorking = false,
                            isIdle = false,
                            isFinished = true,
                            progress = null,
                        ),
                    )
                }
                refreshDetail()
            }

            "error" -> {
                if (event.error.isNotBlank()) {
                    _detail.update { prev ->
                        if (prev.address != event.address) return@update prev
                        prev.copy(error = event.error)
                    }
                }
            }
        }
    }

    fun sendPrompt(overrideText: String? = null) {
        val cur = _detail.value
        val text = (overrideText ?: cur.promptDraft).trim()
        if (cur.address.isBlank() || text.isEmpty() || cur.actionBusy) return
        if (!isNativeCoreActive()) {
            _detail.update { it.copy(promptDraft = "") }
            return
        }

        val sessionId = detailSessionSeq
        if (!cur.canControl) return
        val term = cur.terminal
        val isBlocked = term?.isStatusBlocked == true
        val turn = term?.turn ?: 0

        _detail.update { it.copy(actionBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("address", cur.address)
                if (cur.computerId.isNotBlank()) put("computer_id", cur.computerId)
                put("text", text)
                if (isBlocked) {
                    put("if_blocked", true)
                    if (turn > 0) put("turn", turn)
                }
            }
            val resp = dispatch("terminals.sendPrompt", payload)
            if (sessionId != detailSessionSeq) return@launch
            if (resp.ok) {
                _detail.update { it.copy(actionBusy = false, promptDraft = "", error = null) }
                val toast = strings(R.string.terminals_toast_sent).ifBlank { "Sent" }
                showToast(toast, false)
                if (isBlocked || _detail.value.attachMode != "websocket") {
                    fetchReadSnapshotLocked(sessionId, cur.address, cur.computerId, _detail.value.readLines, true)
                }
                if (isBlocked) {
                    refreshLiveScope()
                    loadList(computerId = cur.computerId)
                }
            } else {
                val msg = if (resp.code == "PRECONDITION_FAILED") {
                    strings(R.string.terminals_toast_cas_stale).ifBlank { resp.message ?: "Terminal state changed" }
                } else {
                    resp.message?.takeIf { it.isNotBlank() }
                        ?: strings(R.string.terminals_err_action).ifBlank { "Action failed" }
                }
                _detail.update { it.copy(actionBusy = false, error = msg) }
                showToast(msg, true)
                if (resp.code == "PRECONDITION_FAILED") {
                    fetchReadSnapshotLocked(sessionId, cur.address, cur.computerId, _detail.value.readLines, true)
                    refreshLiveScope()
                }
            }
        }
    }

    fun sendKeys(keys: List<String>, displayLabel: String = keys.joinToString(" ")) {
        val cur = _detail.value
        val cleaned = keys.map { it.trim() }.filter { it.isNotEmpty() }
        if (!cur.canControl || cur.address.isBlank() || cleaned.isEmpty() || cur.actionBusy) return
        if (!isNativeCoreActive()) return

        val sessionId = detailSessionSeq
        _detail.update { it.copy(actionBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("address", cur.address)
                if (cur.computerId.isNotBlank()) put("computer_id", cur.computerId)
                put("keys", buildJsonArray { cleaned.forEach { add(kotlinx.serialization.json.JsonPrimitive(it)) } })
            }
            val resp = dispatch("terminals.sendKeys", payload)
            if (sessionId != detailSessionSeq) return@launch
            if (resp.ok) {
                _detail.update { it.copy(actionBusy = false, error = null) }
                val prefix = strings(R.string.terminals_toast_key_sent).ifBlank { "Sent key" }
                showToast("$prefix $displayLabel", false)
                if (_detail.value.attachMode != "websocket") {
                    fetchReadSnapshotLocked(sessionId, cur.address, cur.computerId, _detail.value.readLines, true)
                }
                refreshLiveScope()
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() }
                    ?: strings(R.string.terminals_err_action).ifBlank { "Action failed" }
                _detail.update { it.copy(actionBusy = false, error = msg) }
                showToast(msg, true)
            }
        }
    }

    fun interrupt() {
        val cur = _detail.value
        if (!cur.canControl || cur.address.isBlank() || cur.actionBusy || !isNativeCoreActive()) return

        val sessionId = detailSessionSeq
        _detail.update { it.copy(actionBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("address", cur.address)
                if (cur.computerId.isNotBlank()) put("computer_id", cur.computerId)
                put("timeout", 10)
            }
            val resp = dispatch("terminals.interrupt", payload)
            if (sessionId != detailSessionSeq) return@launch
            if (resp.ok) {
                _detail.update { it.copy(actionBusy = false, error = null) }
                showToast(strings(R.string.terminals_toast_interrupted).ifBlank { "Interrupt sent" }, false)
                fetchReadSnapshotLocked(sessionId, cur.address, cur.computerId, _detail.value.readLines, true)
                refreshLiveScope()
                loadList(computerId = cur.computerId)
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() }
                    ?: strings(R.string.terminals_err_action).ifBlank { "Interrupt failed" }
                _detail.update { it.copy(actionBusy = false, error = msg) }
                showToast(msg, true)
            }
        }
    }

    fun kill() {
        val cur = _detail.value
        if (!cur.canControl || cur.address.isBlank() || cur.actionBusy || !isNativeCoreActive()) return

        val sessionId = detailSessionSeq
        _detail.update { it.copy(actionBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("address", cur.address)
                if (cur.computerId.isNotBlank()) put("computer_id", cur.computerId)
            }
            val resp = dispatch("terminals.kill", payload)
            if (sessionId != detailSessionSeq) return@launch
            if (resp.ok) {
                stopFallbackPolling()
                _detail.update {
                    it.copy(
                        actionBusy = false,
                        attachActive = false,
                        observe = true,
                        attachMode = "disconnected",
                        error = null,
                    )
                }
                showToast(strings(R.string.terminals_toast_killed).ifBlank { "Terminal killed" }, false)
                fetchReadSnapshotLocked(sessionId, cur.address, cur.computerId, _detail.value.readLines, true)
                refreshLiveScope()
                loadList(computerId = cur.computerId)
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() }
                    ?: strings(R.string.terminals_err_action).ifBlank { "Kill failed" }
                _detail.update { it.copy(actionBusy = false, error = msg) }
                showToast(msg, true)
            }
        }
    }

    fun remove(onRemoved: () -> Unit) {
        val cur = _detail.value
        if (cur.address.isBlank() || cur.actionBusy || !isNativeCoreActive()) return

        val sessionId = detailSessionSeq
        _detail.update { it.copy(actionBusy = true, error = null) }
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                put("address", cur.address)
                if (cur.computerId.isNotBlank()) put("computer_id", cur.computerId)
            }
            val resp = dispatch("terminals.remove", payload)
            if (sessionId != detailSessionSeq) return@launch
            if (resp.ok) {
                showToast(strings(R.string.terminals_toast_removed).ifBlank { "Terminal removed" }, false)
                loadList(computerId = cur.computerId)
                refreshLiveScope()
                closeDetail()
                onRemoved()
            } else {
                val msg = resp.message?.takeIf { it.isNotBlank() }
                    ?: strings(R.string.terminals_err_action).ifBlank { "Remove failed" }
                _detail.update { it.copy(actionBusy = false, error = msg) }
                showToast(msg, true)
            }
        }
    }

    // --- Launch Sheet ---

    fun openLaunchSheet() {
        val listState = _list.value
        val templates = listState.templates
        val defaultMachine = when (listState.machineFilter) {
            TerminalsLogic.MACHINE_ALL, TerminalsLogic.MACHINE_LOCAL -> ""
            else -> listState.machineFilter
        }
        val defaultTemplate = templates.firstOrNull()?.name.orEmpty()
        val defaultQuick = if (defaultTemplate.isEmpty()) {
            TerminalsLogic.QUICK_CLI_PRESETS.first().id
        } else {
            ""
        }
        _launch.value = TerminalLaunchUiState(
            open = true,
            mode = TerminalLaunchMode.PRESET,
            selectedTemplate = defaultTemplate,
            selectedQuickPresetId = defaultQuick,
            machineId = defaultMachine,
        )
    }

    fun closeLaunchSheet() {
        _launch.update { it.copy(open = false, error = null, busy = false) }
    }

    fun setLaunchMode(mode: TerminalLaunchMode) {
        _launch.update { it.copy(mode = mode, error = null) }
    }

    fun selectLaunchTemplate(name: String) {
        _launch.update {
            it.copy(
                selectedTemplate = name,
                selectedQuickPresetId = "",
                error = null,
            )
        }
    }

    fun selectLaunchQuickPreset(presetId: String) {
        _launch.update {
            it.copy(
                selectedQuickPresetId = presetId,
                selectedTemplate = "",
                error = null,
            )
        }
    }

    fun updateLaunchFields(
        task: String? = null,
        command: String? = null,
        machineId: String? = null,
        cwd: String? = null,
        name: String? = null,
    ) {
        _launch.update { prev ->
            prev.copy(
                task = task ?: prev.task,
                command = command ?: prev.command,
                machineId = machineId ?: prev.machineId,
                cwd = cwd ?: prev.cwd,
                name = name ?: prev.name,
                error = null,
            )
        }
    }

    fun submitLaunch(onLaunched: (address: String, computerId: String) -> Unit) {
        val cur = _launch.value
        if (cur.busy) return

        val preset: String
        val command: String
        val task: String
        if (cur.mode == TerminalLaunchMode.PRESET) {
            val tpl = cur.selectedTemplate.trim()
            val quick = TerminalsLogic.QUICK_CLI_PRESETS.firstOrNull { it.id == cur.selectedQuickPresetId }
            when {
                tpl.isNotEmpty() -> {
                    preset = tpl
                    command = ""
                    task = cur.task.trim()
                }
                quick != null -> {
                    preset = quick.id
                    command = quick.command
                    task = ""
                }
                else -> {
                    _launch.update {
                        it.copy(
                            error = strings(R.string.terminals_launch_err_select_preset)
                                .ifBlank { "Select a preset or template first." },
                        )
                    }
                    return
                }
            }
        } else {
            val cmd = cur.command.trim()
            if (cmd.isEmpty()) {
                _launch.update {
                    it.copy(
                        error = strings(R.string.terminals_launch_err_enter_command)
                            .ifBlank { "Enter a command to launch." },
                    )
                }
                return
            }
            preset = ""
            command = cmd
            task = ""
        }

        if (!isNativeCoreActive()) {
            _launch.update { it.copy(open = false, busy = false, error = null) }
            return
        }

        val compId = _list.value.selectedComputerId
        _launch.update { it.copy(busy = true, error = null) }
        scope.launch(ioDispatcher) {
            val payload = buildJsonObject {
                if (compId.isNotBlank()) put("computer_id", compId)
                if (cur.machineId.isNotBlank()) put("machine_id", cur.machineId.trim())
                if (command.isNotBlank()) put("command", command)
                if (preset.isNotBlank()) put("preset", preset)
                if (task.isNotBlank()) put("task", task)
                if (cur.cwd.isNotBlank()) put("cwd", cur.cwd.trim())
                if (cur.name.isNotBlank()) put("name", cur.name.trim())
            }
            val resp = dispatch("terminals.launch", payload)
            if (resp.ok && resp.data != null) {
                val decoded = runCatching {
                    CoreBridgeJson.decodeFromJsonElement<TerminalLaunchResultDto>(resp.data)
                }.getOrNull()
                val launched = decoded?.terminal
                val resolvedComp = decoded?.computerId?.ifBlank { compId } ?: compId
                _launch.value = TerminalLaunchUiState(open = false)
                showToast(strings(R.string.terminals_toast_launched).ifBlank { "Terminal launched" }, false)
                loadList(computerId = resolvedComp)
                if (launched != null && launched.address.isNotBlank()) {
                    onLaunched(launched.address, resolvedComp)
                }
                return@launch
            }
            val errMsg = resp.message?.takeIf { it.isNotBlank() }
                ?: strings(R.string.terminals_err_launch).ifBlank { "Failed to launch terminal" }
            _launch.update { it.copy(busy = false, error = errMsg) }
        }
    }

    // --- Internal helpers ---

    private fun fetchReadSnapshotLocked(
        sessionId: Long,
        address: String,
        computerId: String,
        lines: Int,
        scrollToBottom: Boolean,
    ): Boolean {
        val payload = buildJsonObject {
            put("address", address)
            if (computerId.isNotBlank()) put("computer_id", computerId)
            put("lines", lines)
        }
        val resp = dispatch("terminals.read", payload)
        if (sessionId != detailSessionSeq) return false
        if (resp.ok && resp.data != null) {
            val decoded = runCatching {
                CoreBridgeJson.decodeFromJsonElement<TerminalReadResultDto>(resp.data)
            }.getOrNull()
            if (decoded != null) {
                _detail.update { prev ->
                    if (prev.address != address) return@update prev
                    prev.copy(
                        computerId = decoded.computerId.ifBlank { prev.computerId },
                        terminal = decoded.terminal ?: prev.terminal,
                        output = decoded.text,
                        complete = decoded.complete,
                        readHow = decoded.how,
                        readWhy = decoded.why,
                        readLines = decoded.lines.takeIf { it > 0 } ?: prev.readLines,
                        lineCount = decoded.lineCount.takeIf { it > 0 } ?: TerminalsLogic.countLines(decoded.text),
                        attachMode = if (prev.attachActive) prev.attachMode else decoded.attachMode,
                        attachActive = prev.attachActive || decoded.attachActive,
                        loading = false,
                        error = null,
                        scrollBottomSeq = if (scrollToBottom) prev.scrollBottomSeq + 1L else prev.scrollBottomSeq,
                    )
                }
                return true
            }
        }
        _detail.update { prev ->
            if (prev.address != address) return@update prev
            prev.copy(
                loading = false,
                error = resp.message?.takeIf { it.isNotBlank() }
                    ?: strings(R.string.terminals_err_read).ifBlank { "Unable to read terminal output" },
            )
        }
        return false
    }

    private fun startAttachInternal(sessionId: Long, address: String, computerId: String) {
        val payload = buildJsonObject {
            put("address", address)
            if (computerId.isNotBlank()) put("computer_id", computerId)
            put("lines", _detail.value.readLines)
            put("observe", true)
        }
        val resp = dispatch("terminals.attach.start", payload)
        if (sessionId != detailSessionSeq) {
            stopNativeAttachAsync(address)
            return
        }
        if (resp.ok && resp.data != null) {
            val decoded = runCatching {
                CoreBridgeJson.decodeFromJsonElement<TerminalAttachStateDto>(resp.data)
            }.getOrNull()
            if (decoded != null && decoded.active) {
                stopFallbackPolling()
                _detail.update { prev ->
                    if (prev.address != address) return@update prev
                    prev.copy(
                        computerId = decoded.computerId.ifBlank { prev.computerId },
                        attachActive = true,
                        attachMode = decoded.mode.ifBlank { "polling" },
                        observe = true,
                        error = null,
                    )
                }
                return
            }
        }
        // Clean Kotlin-side polling fallback if native attach could not open.
        startFallbackPolling(sessionId = sessionId, address = address, computerId = computerId)
    }

    private fun startFallbackPolling(sessionId: Long, address: String, computerId: String) {
        stopFallbackPolling()
        _detail.update { prev ->
            if (prev.address != address) return@update prev
            prev.copy(attachActive = true, attachMode = "polling")
        }
        detailPollJob = scope.launch(ioDispatcher) {
            while (isActive && sessionId == detailSessionSeq) {
                delay(fallbackPollIntervalMs)
                if (!isActive || sessionId != detailSessionSeq) break
                val cur = _detail.value
                if (!cur.attachActive || cur.address != address) break
                if (cur.terminal?.isStatusFinished == true) {
                    _detail.update { it.copy(attachActive = false, observe = true, attachMode = "disconnected") }
                    break
                }
                fetchReadSnapshotLocked(
                    sessionId = sessionId,
                    address = address,
                    computerId = computerId,
                    lines = cur.readLines,
                    scrollToBottom = false,
                )
            }
        }
    }

    private fun stopFallbackPolling() {
        detailPollJob?.cancel()
        detailPollJob = null
    }

    private fun stopNativeAttachAsync(address: String = "") {
        if (!isNativeCoreActive()) return
        scope.launch(ioDispatcher) {
            val payload = if (address.isNotBlank()) {
                buildJsonObject { put("address", address) }
            } else {
                null
            }
            dispatch("terminals.attach.stop", payload)
        }
    }
}
