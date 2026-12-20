import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Feature controller for herdr-core Terminals (multi-computer / remote SSH machine list,
/// live detail WebSocket/polling streaming, Raw Terminal vs PR #1597 Conversation View with
/// collapsible tool calls, explicit observe/control takeover, quick keys, CAS prompt send,
/// interrupt/kill/remove, and Launch Sheet).
@MainActor
@Observable
public final class TerminalsController {
    // List state
    public var loaded: Bool = false
    public var loading: Bool = false
    public var refreshing: Bool = false
    public var available: Bool = true
    public var computerOffline: Bool = false
    public var notConnected: Bool = false
    public var unavailableReason: String = ""
    public var syncError: String?
    public var selectedComputerId: String = ""
    public var computers: [TerminalComputerDTO] = []
    public var coreStatus: TerminalCoreStatusDTO?
    public var machines: [TerminalMachineDTO] = []
    public var templates: [TerminalTemplateDTO] = []
    public var terminals: [TerminalItemDTO] = []
    public var machineFilter: String = TerminalsLogic.machineAll
    public var statusFilter: TerminalStatusFilter = .all
    public var searchOpen: Bool = false
    public var searchQuery: String = ""
    public var isDemo: Bool = false

    // Detail state
    public var detailAddress: String = ""
    public var detailComputerId: String = ""
    public var detailTerminal: TerminalItemDTO?
    public var detailOutput: String = ""
    public var detailComplete: Bool = true
    public var detailReadHow: String = ""
    public var detailReadWhy: String = ""
    public var detailReadLines: Int = TerminalsLogic.defaultScrollbackLines
    public var detailLineCount: Int = 0
    public var detailLoading: Bool = false
    public var detailActionBusy: Bool = false
    public var detailAttachActive: Bool = false
    public var detailAttachMode: String = "disconnected"
    public var detailObserve: Bool = true
    public var detailViewMode: TerminalViewMode = .terminal
    public var detailWrapLines: Bool = false
    public var detailSearchOpen: Bool = false
    public var detailSearchQuery: String = ""
    public var detailMoreKeysOpen: Bool = false
    public var detailPromptDraft: String = ""
    public var detailError: String?
    public var detailScrollBottomSeq: UInt64 = 0

    // Launch Sheet state
    public var launchOpen: Bool = false
    public var launchMode: TerminalLaunchMode = .preset
    public var launchSelectedTemplate: String = ""
    public var launchSelectedQuickPresetId: String = ""
    public var launchTask: String = ""
    public var launchCommand: String = ""
    public var launchMachineId: String = ""
    public var launchCwd: String = ""
    public var launchName: String = ""
    public var launchBusy: Bool = false
    public var launchError: String?

    private let bridge: any CoreBridgeClient
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private let onRefreshLiveScope: () async -> Void
    private let onRecordTerminalAddress: (String) -> Void
    private let fallbackPollIntervalMs: UInt64

    private var boundScopeKey: WorkIdentityScopeKey?
    private var listLoadGen: UInt64 = 0
    private var detailSessionGen: UInt64 = 0
    private var fallbackPollTask: Task<Void, Never>?
    private var demoOutputByAddress: [String: String] = [:]
    private var demoTerminalsOverride: [TerminalItemDTO] = []

    public init(
        bridge: any CoreBridgeClient,
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void,
        onRefreshLiveScope: @escaping () async -> Void = {},
        onRecordTerminalAddress: @escaping (String) -> Void = { _ in },
        fallbackPollIntervalMs: UInt64 = 2000
    ) {
        self.bridge = bridge
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.onToast = onToast
        self.onRefreshLiveScope = onRefreshLiveScope
        self.onRecordTerminalAddress = onRecordTerminalAddress
        self.fallbackPollIntervalMs = fallbackPollIntervalMs
    }

    // MARK: - Computed Projections

    public var activeComputer: TerminalComputerDTO? {
        computers.first { $0.computerId == selectedComputerId } ?? computers.first
    }

    public var filteredTerminals: [TerminalItemDTO] {
        TerminalsLogic.filterTerminals(
            terminals,
            machineFilter: machineFilter,
            statusFilter: statusFilter,
            query: searchQuery
        )
    }

    public var statusCounts: TerminalStatusCounts {
        TerminalsLogic.countByStatus(
            terminals,
            machineFilter: machineFilter,
            query: searchQuery
        )
    }

    public var machineOptions: [TerminalMachineOption] {
        TerminalsLogic.buildMachineOptions(machines: machines, terminals: terminals)
    }

    public var canControl: Bool {
        detailAttachActive
            && (detailAttachMode == "websocket" || detailAttachMode == "polling")
            && !detailObserve
            && detailTerminal?.isStatusFinished != true
    }

    public var filteredDetailOutput: OutputFilterResult {
        if detailSearchOpen && !detailSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return TerminalsLogic.filterOutputLines(detailOutput, query: detailSearchQuery)
        }
        let total = TerminalsLogic.countLines(detailOutput)
        return OutputFilterResult(text: detailOutput, matchCount: total, totalLines: total)
    }

    public var conversationEntries: [TerminalConversationEntry] {
        TerminalConversationParser.parse(
            rawOutput: detailOutput,
            agentName: detailTerminal?.resolvedApp ?? "",
            status: detailTerminal?.status
        )
    }

    // MARK: - Scope Isolation & Reset

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            reset()
        }
        boundScopeKey = scope
    }

    public func reset() {
        closeDetail()
        listLoadGen &+= 1
        loaded = false
        loading = false
        refreshing = false
        available = true
        computerOffline = false
        notConnected = false
        unavailableReason = ""
        syncError = nil
        selectedComputerId = ""
        computers = []
        coreStatus = nil
        machines = []
        templates = []
        terminals = []
        machineFilter = TerminalsLogic.machineAll
        statusFilter = .all
        searchOpen = false
        searchQuery = ""
        isDemo = false
        launchOpen = false
        launchBusy = false
        launchError = nil
        demoOutputByAddress.removeAll()
        demoTerminalsOverride.removeAll()
    }

    // MARK: - Terminals List

    public func loadList(computerId: String? = nil, pullToRefresh: Bool = false) async {
        let targetComp = (computerId ?? selectedComputerId).trimmingCharacters(in: .whitespacesAndNewlines)
        listLoadGen &+= 1
        let gen = listLoadGen

        if !loaded && !pullToRefresh {
            loading = true
        } else {
            refreshing = true
        }
        syncError = nil
        if !targetComp.isEmpty {
            selectedComputerId = targetComp
        }

        if isOffline() {
            loaded = true
            loading = false
            refreshing = false
            available = false
            computerOffline = true
            notConnected = false
            unavailableReason = TownL10n.string("terminals_empty_offline_body", language: languageProvider())
            return
        }

        let payload: JSONValue? = targetComp.isEmpty ? nil : .object(["computer_id": .string(targetComp)])
        let resp = await bridge.dispatch(type: "terminals.list", payload: payload)
        guard gen == listLoadGen else { return }

        if isDemoMode() {
            let demoList = Wave7DemoFixtures.demoTerminalsList(language: languageProvider())
            var combinedTerms = demoList.terminals
            if !demoTerminalsOverride.isEmpty {
                for ov in demoTerminalsOverride {
                    if let idx = combinedTerms.firstIndex(where: { $0.address == ov.address }) {
                        combinedTerms[idx] = ov
                    } else {
                        combinedTerms.insert(ov, at: 0)
                    }
                }
            }
            if resp.ok, let coreList = try? resp.data?.decode(TerminalsListResultDTO.self) {
                for t in coreList.terminals where !combinedTerms.contains(where: { $0.address == t.address }) && !t.address.hasPrefix("demo/") {
                    combinedTerms.append(t)
                }
            }
            loaded = true
            loading = false
            refreshing = false
            available = true
            computerOffline = false
            notConnected = false
            unavailableReason = ""
            syncError = nil
            selectedComputerId = targetComp.isEmpty ? demoList.selectedComputerId : targetComp
            computers = demoList.computers
            coreStatus = demoList.coreStatus
            machines = demoList.machines
            templates = demoList.templates
            terminals = combinedTerms
            isDemo = true
            if !detailAddress.isEmpty, let match = combinedTerms.first(where: { $0.address == detailAddress }) {
                detailTerminal = match
            }
            return
        }

        if resp.ok, let decoded = try? resp.data?.decode(TerminalsListResultDTO.self) {
            loaded = true
            loading = false
            refreshing = false
            available = decoded.available
            computerOffline = decoded.computerOffline
            notConnected = decoded.notConnected
            unavailableReason = decoded.unavailableReason
            syncError = decoded.syncError.isEmpty ? nil : decoded.syncError
            if !decoded.selectedComputerId.isEmpty { selectedComputerId = decoded.selectedComputerId }
            computers = decoded.computers
            coreStatus = decoded.coreStatus
            machines = decoded.machines
            templates = decoded.templates
            terminals = decoded.terminals
            isDemo = decoded.demo
            if !detailAddress.isEmpty, let match = decoded.terminals.first(where: { $0.address == detailAddress }) {
                detailTerminal = match
            }
            return
        }

        loaded = true
        loading = false
        refreshing = false
        syncError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("terminals_err_load", language: languageProvider())
    }

    public func selectComputer(_ computerId: String) async {
        let clean = computerId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean != selectedComputerId else { return }
        selectedComputerId = clean
        machineFilter = TerminalsLogic.machineAll
        computerOffline = false
        unavailableReason = ""
        syncError = nil
        await loadList(computerId: clean, pullToRefresh: false)
    }

    public func toggleSearch() {
        searchOpen.toggle()
        if !searchOpen { searchQuery = "" }
    }

    public func resetFilters() {
        machineFilter = TerminalsLogic.machineAll
        statusFilter = .all
        searchQuery = ""
    }

    // MARK: - Detail, Live Attach & Conversation View

    public func openDetail(address: String, computerId: String = "", preferConversation: Bool = false) async {
        let cleanAddr = address.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanAddr.isEmpty else { return }
        let resolvedComp = computerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? selectedComputerId
            : computerId.trimmingCharacters(in: .whitespacesAndNewlines)
        let known = terminals.first { $0.address == cleanAddr }

        let prevAddr = detailAddress
        detailSessionGen &+= 1
        let sessionGen = detailSessionGen
        stopFallbackPolling()

        detailAddress = cleanAddr
        detailComputerId = resolvedComp
        detailTerminal = known
        detailOutput = ""
        detailComplete = true
        detailReadHow = ""
        detailReadWhy = ""
        detailReadLines = TerminalsLogic.defaultScrollbackLines
        detailLineCount = 0
        detailLoading = true
        detailActionBusy = false
        detailAttachActive = false
        detailAttachMode = "disconnected"
        detailObserve = true
        detailViewMode = preferConversation ? .conversation : .terminal
        detailSearchOpen = false
        detailSearchQuery = ""
        detailMoreKeysOpen = false
        detailPromptDraft = ""
        detailError = nil

        onRecordTerminalAddress(cleanAddr)

        if !prevAddr.isEmpty && prevAddr != cleanAddr {
            _ = await bridge.dispatch(type: "terminals.attach.stop", payload: .object(["address": .string(prevAddr)]))
            guard sessionGen == detailSessionGen else { return }
        }

        if isDemoMode() && (cleanAddr == Wave7DemoFixtures.terminalCodexAddress || cleanAddr == Wave7DemoFixtures.terminalClaudeAddress || cleanAddr == Wave7DemoFixtures.terminalShellAddress || demoOutputByAddress[cleanAddr] != nil) {
            let output = demoOutputByAddress[cleanAddr] ?? Wave7DemoFixtures.demoTerminalRawOutput(address: cleanAddr, language: languageProvider())
            demoOutputByAddress[cleanAddr] = output
            detailLoading = false
            detailOutput = output
            detailLineCount = TerminalsLogic.countLines(output)
            detailAttachActive = known?.isStatusFinished != true
            detailAttachMode = known?.isStatusFinished == true ? "disconnected" : "websocket"
            detailObserve = true
            detailScrollBottomSeq &+= 1
            return
        }

        let readOk = await fetchReadSnapshot(
            sessionGen: sessionGen,
            address: cleanAddr,
            computerId: resolvedComp,
            lines: TerminalsLogic.defaultScrollbackLines,
            scrollToBottom: true
        )
        guard sessionGen == detailSessionGen else { return }
        if readOk && detailTerminal?.isStatusFinished != true {
            await startAttachInternal(sessionGen: sessionGen, address: cleanAddr, computerId: detailComputerId)
        }
    }

    public func closeDetail() {
        let prevAddr = detailAddress
        detailSessionGen &+= 1
        stopFallbackPolling()
        detailAddress = ""
        detailComputerId = ""
        detailTerminal = nil
        detailOutput = ""
        detailLineCount = 0
        detailLoading = false
        detailActionBusy = false
        detailAttachActive = false
        detailAttachMode = "disconnected"
        detailObserve = true
        detailError = nil
        if !prevAddr.isEmpty {
            let bridgeRef = bridge
            Task {
                _ = await bridgeRef.dispatch(type: "terminals.attach.stop", payload: .object(["address": .string(prevAddr)]))
            }
        }
    }

    public func refreshDetail(lines: Int? = nil) async {
        guard !detailAddress.isEmpty else { return }
        let targetLines = (lines ?? detailReadLines) > 0 ? (lines ?? detailReadLines) : TerminalsLogic.defaultScrollbackLines
        detailLoading = true
        detailReadLines = targetLines
        detailError = nil

        if isDemoMode(), let cached = demoOutputByAddress[detailAddress] {
            detailLoading = false
            detailOutput = cached
            detailLineCount = TerminalsLogic.countLines(cached)
            detailScrollBottomSeq &+= 1
            return
        }
        _ = await fetchReadSnapshot(
            sessionGen: detailSessionGen,
            address: detailAddress,
            computerId: detailComputerId,
            lines: targetLines,
            scrollToBottom: true
        )
    }

    public func cycleScrollbackDepth() async {
        let next = TerminalsLogic.nextScrollbackDepth(detailReadLines)
        detailReadLines = next
        await refreshDetail(lines: next)
    }

    public func toggleLiveAttach() async {
        guard !detailAddress.isEmpty, !detailActionBusy, detailTerminal?.isStatusFinished != true else { return }
        if detailAttachActive {
            stopAttach()
        } else {
            if isDemoMode(), demoOutputByAddress[detailAddress] != nil {
                detailAttachActive = true
                detailAttachMode = "websocket"
                return
            }
            await startAttachInternal(sessionGen: detailSessionGen, address: detailAddress, computerId: detailComputerId)
        }
    }

    public func toggleControl() async {
        let modeSupported = detailAttachMode == "websocket" || detailAttachMode == "polling"
        guard !detailActionBusy, detailAttachActive, modeSupported, detailTerminal?.isStatusFinished != true else { return }

        let targetObserve = !detailObserve
        if isDemoMode(), demoOutputByAddress[detailAddress] != nil {
            detailObserve = targetObserve
            detailError = nil
            return
        }

        let sessionGen = detailSessionGen
        detailActionBusy = true
        detailObserve = true
        detailError = nil

        var obj: [String: JSONValue] = [
            "address": .string(detailAddress),
            "observe": .bool(targetObserve),
        ]
        if !detailComputerId.isEmpty { obj["computer_id"] = .string(detailComputerId) }

        let resp = await bridge.dispatch(type: "terminals.attach.mode", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return }
        detailActionBusy = false

        let state = try? resp.data?.decode(TerminalAttachStateDTO.self)
        let respMode = state?.mode ?? ""
        let respSupported = respMode == "websocket" || respMode == "polling"
        let compMatches = detailComputerId.isEmpty || (state?.computerId.isEmpty ?? true) || state?.computerId == detailComputerId
        let confirmed = resp.ok && state?.active == true && state?.address == detailAddress && compMatches && respSupported && state?.observe == targetObserve

        if let cid = state?.computerId, !cid.isEmpty { detailComputerId = cid }
        if confirmed {
            detailAttachMode = respMode
            detailObserve = targetObserve
            detailError = nil
        } else {
            detailObserve = true
            detailError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("terminals_mode_failed", language: languageProvider())
            if targetObserve { stopAttach() }
        }
    }

    public func stopAttach() {
        stopFallbackPolling()
        let addr = detailAddress
        detailAttachActive = false
        detailObserve = true
        detailAttachMode = "disconnected"
        if !addr.isEmpty {
            let bridgeRef = bridge
            Task {
                _ = await bridgeRef.dispatch(type: "terminals.attach.stop", payload: .object(["address": .string(addr)]))
            }
        }
    }

    public func handleAttachEvent(_ event: TerminalAttachEventDTO) {
        guard !detailAddress.isEmpty, event.address == detailAddress else { return }
        if !detailComputerId.isEmpty && !event.computerId.isEmpty && detailComputerId != event.computerId {
            return
        }

        switch event.kind {
        case "output":
            let updated = TerminalsLogic.appendOutputBuffer(
                current: detailOutput,
                chunk: event.text,
                replace: event.replace
            )
            detailOutput = updated
            detailLineCount = TerminalsLogic.countLines(updated)
            if event.replace {
                detailComplete = event.complete
                if !event.how.isEmpty { detailReadHow = event.how }
                detailReadWhy = event.why
            }
            if !event.mode.isEmpty {
                detailAttachMode = event.mode
                if event.mode != "disconnected" { detailAttachActive = true }
            }
            detailLoading = false
            detailError = nil
            detailScrollBottomSeq &+= 1

        case "mode":
            let mode = event.mode.isEmpty ? "disconnected" : event.mode
            let active = mode == "websocket" || mode == "polling"
            if active { stopFallbackPolling() }
            detailAttachMode = mode
            detailAttachActive = active
            if !active { detailObserve = true }
            else { detailError = nil }

        case "status":
            let st = event.status
            let eff = (event.effectiveState.isEmpty ? (st?.state ?? "") : event.effectiveState).lowercased()
            var existing = detailTerminal ?? TerminalItemDTO(address: event.address)
            existing.status = st
            if !eff.isEmpty { existing.effectiveState = eff }
            existing.isBlocked = eff == "blocked"
            existing.isWorking = eff == "working" || eff == "running" || eff == "busy"
            existing.isIdle = eff == "idle" || eff == "ready" || eff == "live" || eff.isEmpty
            existing.progress = st?.progressPercent()
            detailTerminal = existing

        case "exit":
            stopFallbackPolling()
            detailAttachActive = false
            detailObserve = true
            detailAttachMode = "disconnected"
            var existing = detailTerminal ?? TerminalItemDTO(address: event.address)
            let code = event.exitCode
            existing.state = "finished"
            existing.effectiveState = (code != nil && code != 0) ? "error" : "done"
            existing.status = nil
            existing.exitCode = code
            existing.isBlocked = false
            existing.isWorking = false
            existing.isIdle = false
            existing.isFinished = true
            existing.progress = nil
            detailTerminal = existing
            Task { await refreshDetail() }

        case "error":
            if !event.error.isEmpty { detailError = event.error }

        default:
            break
        }
    }

    // MARK: - Control Actions (Send Prompt / Keys / Interrupt / Kill / Remove)

    public func sendPrompt(overrideText: String? = nil) async {
        let text = (overrideText ?? detailPromptDraft).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !detailAddress.isEmpty, !text.isEmpty, !detailActionBusy, canControl else { return }

        if isDemoMode(), demoOutputByAddress[detailAddress] != nil {
            let chunk = "\n> \(text)\n● Bash(\(text))\n  ⎿ Executed cleanly (exit 0)\n"
            let updated = TerminalsLogic.appendOutputBuffer(current: detailOutput, chunk: chunk, replace: false)
            demoOutputByAddress[detailAddress] = updated
            detailOutput = updated
            detailLineCount = TerminalsLogic.countLines(updated)
            detailPromptDraft = ""
            if var term = detailTerminal, term.isStatusBlocked {
                term.isBlocked = false
                term.isWorking = true
                term.effectiveState = "working"
                term.status = TerminalOscStatusDTO(state: "working", kind: "running", msg: text, progress: 85)
                term.progress = 85
                detailTerminal = term
                upsertDemoTerminal(term)
            }
            detailScrollBottomSeq &+= 1
            onToast(TownL10n.string("terminals_toast_sent", language: languageProvider()), false)
            return
        }

        let sessionGen = detailSessionGen
        let term = detailTerminal
        let isBlocked = term?.isStatusBlocked == true
        let turn = term?.turn ?? 0

        detailActionBusy = true
        detailError = nil
        defer { if sessionGen == detailSessionGen { detailActionBusy = false } }

        var obj: [String: JSONValue] = [
            "address": .string(detailAddress),
            "text": .string(text),
        ]
        if !detailComputerId.isEmpty { obj["computer_id"] = .string(detailComputerId) }
        if isBlocked {
            obj["if_blocked"] = .bool(true)
            if turn > 0 { obj["turn"] = .integer(Int64(turn)) }
        }

        let resp = await bridge.dispatch(type: "terminals.sendPrompt", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return }
        if resp.ok {
            detailPromptDraft = ""
            detailError = nil
            onToast(TownL10n.string("terminals_toast_sent", language: languageProvider()), false)
            if isBlocked || detailAttachMode != "websocket" {
                _ = await fetchReadSnapshot(sessionGen: sessionGen, address: detailAddress, computerId: detailComputerId, lines: detailReadLines, scrollToBottom: true)
            }
            if isBlocked {
                await onRefreshLiveScope()
                await loadList(computerId: detailComputerId)
            }
        } else {
            let msg = resp.code == "PRECONDITION_FAILED"
                ? TownL10n.string("terminals_toast_cas_stale", language: languageProvider())
                : (CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("terminals_err_action", language: languageProvider()))
            detailError = msg
            onToast(msg, true)
            if resp.code == "PRECONDITION_FAILED" {
                _ = await fetchReadSnapshot(sessionGen: sessionGen, address: detailAddress, computerId: detailComputerId, lines: detailReadLines, scrollToBottom: true)
                await onRefreshLiveScope()
            }
        }
    }

    public func sendKeys(_ keys: [String], displayLabel: String? = nil) async {
        let cleaned = keys.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard canControl, !detailAddress.isEmpty, !cleaned.isEmpty, !detailActionBusy else { return }
        let label = displayLabel ?? cleaned.joined(separator: " ")

        if isDemoMode(), demoOutputByAddress[detailAddress] != nil {
            let updated = TerminalsLogic.appendOutputBuffer(
                current: detailOutput,
                chunk: "\n[key: \(label)]\n",
                replace: false
            )
            demoOutputByAddress[detailAddress] = updated
            detailOutput = updated
            detailLineCount = TerminalsLogic.countLines(updated)
            if cleaned.contains("y") || cleaned.contains("enter"), var term = detailTerminal, term.isStatusBlocked {
                term.isBlocked = false
                term.isWorking = true
                term.effectiveState = "working"
                term.status = TerminalOscStatusDTO(state: "working", kind: "running", msg: "Running XCTest suite…", progress: 78)
                term.progress = 78
                detailTerminal = term
                upsertDemoTerminal(term)
            }
            detailScrollBottomSeq &+= 1
            onToast("\(TownL10n.string("terminals_toast_key_sent", language: languageProvider())) \(label)", false)
            return
        }

        let sessionGen = detailSessionGen
        detailActionBusy = true
        detailError = nil
        defer { if sessionGen == detailSessionGen { detailActionBusy = false } }

        var obj: [String: JSONValue] = [
            "address": .string(detailAddress),
            "keys": .array(cleaned.map { .string($0) }),
        ]
        if !detailComputerId.isEmpty { obj["computer_id"] = .string(detailComputerId) }

        let resp = await bridge.dispatch(type: "terminals.sendKeys", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return }
        if resp.ok {
            onToast("\(TownL10n.string("terminals_toast_key_sent", language: languageProvider())) \(label)", false)
            if detailAttachMode != "websocket" {
                _ = await fetchReadSnapshot(sessionGen: sessionGen, address: detailAddress, computerId: detailComputerId, lines: detailReadLines, scrollToBottom: true)
            }
            await onRefreshLiveScope()
        } else {
            let msg = CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("terminals_err_action", language: languageProvider())
            detailError = msg
            onToast(msg, true)
        }
    }

    public func interrupt() async {
        guard canControl, !detailAddress.isEmpty, !detailActionBusy else { return }

        if isDemoMode(), demoOutputByAddress[detailAddress] != nil {
            let updated = TerminalsLogic.appendOutputBuffer(current: detailOutput, chunk: "\n^C\n", replace: false)
            demoOutputByAddress[detailAddress] = updated
            detailOutput = updated
            detailLineCount = TerminalsLogic.countLines(updated)
            if var term = detailTerminal {
                term.isBlocked = false
                term.isWorking = false
                term.isIdle = true
                term.effectiveState = "idle"
                term.status = nil
                term.progress = nil
                detailTerminal = term
                upsertDemoTerminal(term)
            }
            onToast(TownL10n.string("terminals_toast_interrupted", language: languageProvider()), false)
            return
        }

        let sessionGen = detailSessionGen
        detailActionBusy = true
        detailError = nil
        defer { if sessionGen == detailSessionGen { detailActionBusy = false } }

        var obj: [String: JSONValue] = ["address": .string(detailAddress), "timeout": .integer(10)]
        if !detailComputerId.isEmpty { obj["computer_id"] = .string(detailComputerId) }

        let resp = await bridge.dispatch(type: "terminals.interrupt", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return }
        if resp.ok {
            onToast(TownL10n.string("terminals_toast_interrupted", language: languageProvider()), false)
            _ = await fetchReadSnapshot(sessionGen: sessionGen, address: detailAddress, computerId: detailComputerId, lines: detailReadLines, scrollToBottom: true)
            await onRefreshLiveScope()
            await loadList(computerId: detailComputerId)
        } else {
            let msg = CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("terminals_err_action", language: languageProvider())
            detailError = msg
            onToast(msg, true)
        }
    }

    public func kill() async {
        guard canControl, !detailAddress.isEmpty, !detailActionBusy else { return }

        if isDemoMode(), demoOutputByAddress[detailAddress] != nil {
            detailAttachActive = false
            detailObserve = true
            detailAttachMode = "disconnected"
            if var term = detailTerminal {
                term.state = "finished"
                term.effectiveState = "done"
                term.isBlocked = false
                term.isWorking = false
                term.isIdle = false
                term.isFinished = true
                term.exitCode = 137
                term.status = nil
                term.progress = nil
                detailTerminal = term
                upsertDemoTerminal(term)
            }
            onToast(TownL10n.string("terminals_toast_killed", language: languageProvider()), false)
            return
        }

        let sessionGen = detailSessionGen
        detailActionBusy = true
        detailError = nil
        defer { if sessionGen == detailSessionGen { detailActionBusy = false } }

        var obj: [String: JSONValue] = ["address": .string(detailAddress)]
        if !detailComputerId.isEmpty { obj["computer_id"] = .string(detailComputerId) }

        let resp = await bridge.dispatch(type: "terminals.kill", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return }
        if resp.ok {
            stopFallbackPolling()
            detailAttachActive = false
            detailObserve = true
            detailAttachMode = "disconnected"
            onToast(TownL10n.string("terminals_toast_killed", language: languageProvider()), false)
            _ = await fetchReadSnapshot(sessionGen: sessionGen, address: detailAddress, computerId: detailComputerId, lines: detailReadLines, scrollToBottom: true)
            await onRefreshLiveScope()
            await loadList(computerId: detailComputerId)
        } else {
            let msg = CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("terminals_err_action", language: languageProvider())
            detailError = msg
            onToast(msg, true)
        }
    }

    @discardableResult
    public func remove() async -> Bool {
        guard !detailAddress.isEmpty, !detailActionBusy else { return false }
        let targetAddr = detailAddress

        if isDemoMode(), demoOutputByAddress[targetAddr] != nil {
            demoOutputByAddress.removeValue(forKey: targetAddr)
            demoTerminalsOverride.removeAll { $0.address == targetAddr }
            terminals.removeAll { $0.address == targetAddr }
            onToast(TownL10n.string("terminals_toast_removed", language: languageProvider()), false)
            closeDetail()
            return true
        }

        let sessionGen = detailSessionGen
        detailActionBusy = true
        detailError = nil
        defer { if sessionGen == detailSessionGen { detailActionBusy = false } }

        var obj: [String: JSONValue] = ["address": .string(targetAddr)]
        if !detailComputerId.isEmpty { obj["computer_id"] = .string(detailComputerId) }

        let resp = await bridge.dispatch(type: "terminals.remove", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return false }
        if resp.ok {
            onToast(TownL10n.string("terminals_toast_removed", language: languageProvider()), false)
            await loadList(computerId: detailComputerId)
            await onRefreshLiveScope()
            closeDetail()
            return true
        }
        let msg = CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("terminals_err_action", language: languageProvider())
        detailError = msg
        onToast(msg, true)
        return false
    }

    // MARK: - Launch Sheet

    public func openLaunchSheet() {
        let defaultMachine = (machineFilter == TerminalsLogic.machineAll || machineFilter == TerminalsLogic.machineLocal) ? "" : machineFilter
        let defaultTemplate = templates.first?.name ?? ""
        launchOpen = true
        launchMode = .preset
        launchSelectedTemplate = defaultTemplate
        launchSelectedQuickPresetId = defaultTemplate.isEmpty ? (TerminalsLogic.quickCliPresets.first?.id ?? "") : ""
        launchTask = ""
        launchCommand = ""
        launchMachineId = defaultMachine
        launchCwd = ""
        launchName = ""
        launchBusy = false
        launchError = nil
    }

    public func closeLaunchSheet() {
        launchOpen = false
        launchBusy = false
        launchError = nil
    }

    public func submitLaunch() async -> (address: String, computerId: String)? {
        guard !launchBusy else { return nil }
        var obj: [String: JSONValue] = [:]
        if !selectedComputerId.isEmpty { obj["computer_id"] = .string(selectedComputerId) }

        switch launchMode {
        case .preset:
            if !launchSelectedTemplate.isEmpty {
                obj["template"] = .string(launchSelectedTemplate)
                let task = launchTask.trimmingCharacters(in: .whitespacesAndNewlines)
                if !task.isEmpty { obj["task"] = .string(task) }
            } else if let preset = TerminalsLogic.quickCliPresets.first(where: { $0.id == launchSelectedQuickPresetId }) {
                obj["command"] = .string(preset.command)
            } else {
                launchError = TownL10n.string("terminals_launch_err_select_preset", language: languageProvider())
                return nil
            }
        case .command:
            let cmd = launchCommand.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cmd.isEmpty else {
                launchError = TownL10n.string("terminals_launch_err_enter_command", language: languageProvider())
                return nil
            }
            obj["command"] = .string(cmd)
        }

        let mach = launchMachineId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !mach.isEmpty { obj["machine_id"] = .string(mach) }
        let cwd = launchCwd.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cwd.isEmpty { obj["cwd"] = .string(cwd) }
        let name = launchName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !name.isEmpty { obj["name"] = .string(name) }

        launchBusy = true
        launchError = nil
        defer { launchBusy = false }

        let resp = await bridge.dispatch(type: "terminals.launch", payload: .object(obj))
        if resp.ok, let decoded = try? resp.data?.decode(TerminalLaunchResultDTO.self),
           let term = decoded.terminal, !term.address.isEmpty
        {
            launchOpen = false
            let comp = decoded.computerId.isEmpty ? selectedComputerId : decoded.computerId
            if isDemoMode() {
                upsertDemoTerminal(term)
                demoOutputByAddress[term.address] = "$ \(term.resolvedCommand)\nReady.\n"
            }
            await loadList(computerId: comp)
            return (term.address, comp)
        }

        launchError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("terminals_err_action", language: languageProvider())
        return nil
    }

    // MARK: - Internal Read & Attach Helpers

    private func fetchReadSnapshot(
        sessionGen: UInt64,
        address: String,
        computerId: String,
        lines: Int,
        scrollToBottom: Bool
    ) async -> Bool {
        var obj: [String: JSONValue] = [
            "address": .string(address),
            "lines": .integer(Int64(lines)),
        ]
        if !computerId.isEmpty { obj["computer_id"] = .string(computerId) }

        let resp = await bridge.dispatch(type: "terminals.read", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return false }
        detailLoading = false

        if resp.ok, let decoded = try? resp.data?.decode(TerminalReadResultDTO.self) {
            if !decoded.computerId.isEmpty { detailComputerId = decoded.computerId }
            if let term = decoded.terminal { detailTerminal = term }
            detailOutput = decoded.text
            detailComplete = decoded.complete
            detailReadHow = decoded.how
            detailReadWhy = decoded.why
            detailReadLines = decoded.lines > 0 ? decoded.lines : lines
            detailLineCount = decoded.lineCount > 0 ? decoded.lineCount : TerminalsLogic.countLines(decoded.text)
            if decoded.attachActive {
                detailAttachActive = true
                detailAttachMode = decoded.attachMode
            }
            detailError = nil
            if scrollToBottom { detailScrollBottomSeq &+= 1 }
            return true
        }
        detailError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("terminals_err_load", language: languageProvider())
        return false
    }

    private func startAttachInternal(sessionGen: UInt64, address: String, computerId: String) async {
        var obj: [String: JSONValue] = [
            "address": .string(address),
            "observe": .bool(true),
        ]
        if !computerId.isEmpty { obj["computer_id"] = .string(computerId) }

        let resp = await bridge.dispatch(type: "terminals.attach.start", payload: .object(obj))
        guard sessionGen == detailSessionGen else { return }

        if resp.ok, let state = try? resp.data?.decode(TerminalAttachStateDTO.self), state.active {
            if !state.computerId.isEmpty { detailComputerId = state.computerId }
            detailAttachActive = true
            detailAttachMode = state.mode.isEmpty ? "websocket" : state.mode
            detailObserve = state.observe
            detailError = nil
            return
        }

        // Engage resilient fallback polling when WebSocket attach is unavailable
        detailAttachActive = true
        detailAttachMode = "polling"
        detailObserve = true
        startFallbackPolling(sessionGen: sessionGen, address: address, computerId: computerId)
    }

    private func startFallbackPolling(sessionGen: UInt64, address: String, computerId: String) {
        stopFallbackPolling()
        let intervalNs = fallbackPollIntervalMs * 1_000_000
        fallbackPollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: intervalNs)
                guard !Task.isCancelled, let self, self.detailSessionGen == sessionGen, self.detailAddress == address else { break }
                if self.detailTerminal?.isStatusFinished == true { break }
                _ = await self.fetchReadSnapshot(
                    sessionGen: sessionGen,
                    address: address,
                    computerId: computerId,
                    lines: self.detailReadLines,
                    scrollToBottom: false
                )
            }
        }
    }

    private func stopFallbackPolling() {
        fallbackPollTask?.cancel()
        fallbackPollTask = nil
    }

    private func upsertDemoTerminal(_ term: TerminalItemDTO) {
        if let idx = demoTerminalsOverride.firstIndex(where: { $0.address == term.address }) {
            demoTerminalsOverride[idx] = term
        } else {
            demoTerminalsOverride.append(term)
        }
        if let idx = terminals.firstIndex(where: { $0.address == term.address }) {
            terminals[idx] = term
        }
    }
}
