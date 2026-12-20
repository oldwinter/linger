import Foundation
import LingerCoreBridge

// MARK: - DevTools Navigation (Terminals & Workspace)

public enum DevToolsNavDestination: Hashable, Sendable {
    case terminalsList
    case terminalDetail(address: String, computerId: String)
    case workspace(initialCwd: String?)
}

// MARK: - Terminals Domain & Logic (1:1 with Android TerminalsModels.kt + PR #1597 Conversation View)

public enum TerminalStatusFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "all"
    case blocked = "blocked"
    case running = "running"
    case idle = "idle"

    public var id: String { rawValue }
    public var key: String { rawValue }

    public static func fromKey(_ key: String) -> TerminalStatusFilter {
        TerminalStatusFilter(rawValue: key.lowercased()) ?? .all
    }
}

public enum TerminalViewMode: String, CaseIterable, Identifiable, Sendable {
    case terminal = "terminal"
    case conversation = "conversation"

    public var id: String { rawValue }
}

public enum TerminalLaunchMode: String, CaseIterable, Identifiable, Sendable {
    case preset = "preset"
    case command = "command"

    public var id: String { rawValue }
}

public struct TerminalMachineOption: Equatable, Identifiable, Sendable {
    public let id: String
    public let name: String
    public let isRemote: Bool
    public let online: Bool

    public init(id: String, name: String, isRemote: Bool, online: Bool) {
        self.id = id
        self.name = name
        self.isRemote = isRemote
        self.online = online
    }
}

public struct TerminalStatusCounts: Equatable, Sendable {
    public let all: Int
    public let blocked: Int
    public let running: Int
    public let idle: Int

    public init(all: Int = 0, blocked: Int = 0, running: Int = 0, idle: Int = 0) {
        self.all = all
        self.blocked = blocked
        self.running = running
        self.idle = idle
    }
}

public struct OutputFilterResult: Equatable, Sendable {
    public let text: String
    public let matchCount: Int
    public let totalLines: Int

    public init(text: String, matchCount: Int, totalLines: Int) {
        self.text = text
        self.matchCount = matchCount
        self.totalLines = totalLines
    }
}

public struct QuickLaunchPreset: Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let command: String
    public let agent: String

    public init(id: String, label: String, command: String, agent: String) {
        self.id = id
        self.label = label
        self.command = command
        self.agent = agent
    }
}

public struct TerminalQuickKey: Equatable, Identifiable, Sendable {
    public let id: String
    public let label: String
    public let key: String
    public let requiresInterruptConfirm: Bool

    public init(id: String, label: String, key: String, requiresInterruptConfirm: Bool = false) {
        self.id = id
        self.label = label
        self.key = key
        self.requiresInterruptConfirm = requiresInterruptConfirm
    }
}

/// Structured Conversation View entry aligned with herdr-core PR #1597 (`terminal-conversation.tsx`):
/// user turns, assistant responses, collapsible tool calls, and code/diff blocks.
public struct TerminalConversationEntry: Equatable, Identifiable, Sendable {
    public enum Kind: String, Equatable, Sendable {
        case user
        case assistant
        case tool
        case code
        case diff
    }

    public let id: String
    public let kind: Kind
    public let name: String
    public let text: String
    public let result: String
    public let truncated: Bool

    public init(
        id: String,
        kind: Kind,
        name: String = "",
        text: String = "",
        result: String = "",
        truncated: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.name = name
        self.text = text
        self.result = result
        self.truncated = truncated
    }
}

public enum TerminalConversationParser {
    /// Parses coding-assistant PTY output (Claude Code, Codex CLI, Pi, shell) into structured
    /// conversation entries with collapsible tool calls (`Read`, `Edit`, `Write`, `Bash`, `Patch`).
    public static func parse(
        rawOutput: String,
        agentName: String = "",
        status: TerminalOscStatusDTO? = nil
    ) -> [TerminalConversationEntry] {
        let normalized = rawOutput.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var entries: [TerminalConversationEntry] = []
        var idx = 0
        var seq = 0

        func nextId(_ prefix: String) -> String {
            seq += 1
            return "\(prefix)_\(seq)"
        }

        var assistantBuf: [String] = []
        func flushAssistant() {
            let text = assistantBuf.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                entries.append(TerminalConversationEntry(id: nextId("asst"), kind: .assistant, name: agentName, text: text))
            }
            assistantBuf.removeAll()
        }

        while idx < lines.count {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            // 1. User prompt line (`> ...`, `❯ ...`, `You: ...`)
            if let userPrompt = extractUserPrompt(trimmed) {
                flushAssistant()
                entries.append(TerminalConversationEntry(id: nextId("usr"), kind: .user, text: userPrompt))
                idx += 1
                continue
            }

            // 2. Unified diff block (`diff --git ...`)
            if trimmed.hasPrefix("diff --git ") || trimmed.hasPrefix("--- a/") {
                flushAssistant()
                var diffLines: [String] = [line]
                idx += 1
                while idx < lines.count {
                    let next = lines[idx]
                    let nextTrim = next.trimmingCharacters(in: .whitespaces)
                    if extractUserPrompt(nextTrim) != nil || extractToolHeader(nextTrim) != nil {
                        break
                    }
                    let isDiffLine = next.hasPrefix("+")
                        || next.hasPrefix("-")
                        || next.hasPrefix(" ")
                        || nextTrim.hasPrefix("@@")
                        || nextTrim.hasPrefix("diff --git ")
                        || nextTrim.hasPrefix("index ")
                        || nextTrim.hasPrefix("--- ")
                        || nextTrim.hasPrefix("+++ ")
                        || nextTrim.hasPrefix("\\ ")
                    if !isDiffLine {
                        break
                    }
                    diffLines.append(next)
                    idx += 1
                }
                entries.append(
                    TerminalConversationEntry(
                        id: nextId("diff"),
                        kind: .diff,
                        name: extractDiffTargetName(diffLines),
                        text: diffLines.joined(separator: "\n")
                    )
                )
                continue
            }

            // 3. Tool call invocation line (`● Bash(...)`, `• Read(...)`, `[tool:bash] ...`, `$ cmd`)
            if let tool = extractToolHeader(trimmed) {
                flushAssistant()
                var resultLines: [String] = []
                idx += 1
                while idx < lines.count {
                    let next = lines[idx]
                    let nextTrim = next.trimmingCharacters(in: .whitespaces)
                    if extractUserPrompt(nextTrim) != nil || extractToolHeader(nextTrim) != nil {
                        break
                    }
                    if nextTrim.hasPrefix("diff --git ") {
                        break
                    }
                    if nextTrim.hasPrefix("⎿") || nextTrim.hasPrefix("│") || nextTrim.hasPrefix("├") || nextTrim.hasPrefix("└") {
                        let cleaned = nextTrim
                            .trimmingCharacters(in: CharacterSet(charactersIn: "⎿│├└─ "))
                        if !cleaned.isEmpty {
                            resultLines.append(cleaned)
                        }
                        idx += 1
                        continue
                    }
                    if next.hasPrefix("  ") || next.hasPrefix("\t") || nextTrim.hasPrefix("PASS") || nextTrim.hasPrefix("FAIL") || nextTrim.hasPrefix("ok ") || nextTrim.hasPrefix("?") {
                        resultLines.append(nextTrim)
                        idx += 1
                        continue
                    }
                    if nextTrim.isEmpty {
                        idx += 1
                        break
                    }
                    break
                }
                entries.append(
                    TerminalConversationEntry(
                        id: nextId("tool"),
                        kind: .tool,
                        name: tool.toolName,
                        text: tool.argumentSummary,
                        result: resultLines.joined(separator: "\n")
                    )
                )
                continue
            }

            // 4. Plain assistant output
            if !trimmed.isEmpty {
                let clean = trimmed.hasPrefix("● ") ? String(trimmed.dropFirst(2)) : line
                assistantBuf.append(clean)
            } else if !assistantBuf.isEmpty {
                assistantBuf.append("")
            }
            idx += 1
        }
        flushAssistant()

        // Append live blocked prompt notice if not already represented in text
        if let status,
           status.state.lowercased() == "blocked",
           !status.msg.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
            let msg = status.msg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !entries.contains(where: { $0.text.contains(msg) }) {
                entries.append(
                    TerminalConversationEntry(
                        id: nextId("tool_blocked"),
                        kind: .tool,
                        name: status.kind.isEmpty ? "bash" : status.kind,
                        text: msg,
                        result: status.detail
                    )
                )
            }
        }
        return entries
    }

    public static func formatAgentDisplayName(_ agent: String, fallback: String = "Assistant") -> String {
        let trimmed = agent.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return fallback }
        switch trimmed.lowercased() {
        case "claude", "claude-code": return "Claude Code"
        case "codex": return "Codex"
        case "pi": return "Pi"
        case "zsh", "bash", "sh", "shell": return "Shell"
        default:
            return trimmed
                .split { $0 == "-" || $0 == "_" || $0 == " " }
                .map { $0.prefix(1).uppercased() + $0.dropFirst() }
                .joined(separator: " ")
        }
    }

    public static func toolActionKey(for toolName: String) -> String {
        switch toolName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "bash", "exec_command", "shell", "run", "cmd":
            return "ios_w7_term_tool_run"
        case "write_stdin", "input":
            return "ios_w7_term_tool_input"
        case "read", "read_file":
            return "ios_w7_term_tool_read"
        case "edit", "multiedit":
            return "ios_w7_term_tool_edit"
        case "write", "write_file":
            return "ios_w7_term_tool_write"
        case "apply_patch", "patch":
            return "ios_w7_term_tool_patch"
        default:
            return ""
        }
    }

    private static func extractUserPrompt(_ trimmed: String) -> String? {
        for prefix in ["❯ ", "> ", "You: ", "you: "] {
            if trimmed.hasPrefix(prefix) {
                let body = String(trimmed.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !body.isEmpty { return body }
            }
        }
        return nil
    }

    private static func extractToolHeader(_ trimmed: String) -> (toolName: String, argumentSummary: String)? {
        if trimmed.hasPrefix("$ ") {
            let cmd = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespacesAndNewlines)
            return cmd.isEmpty ? nil : ("bash", cmd)
        }
        let stripped: String = {
            for bullet in ["● ", "• ", "▸ ", "▶ ", "⚙ "] {
                if trimmed.hasPrefix(bullet) {
                    return String(trimmed.dropFirst(bullet.count)).trimmingCharacters(in: .whitespaces)
                }
            }
            return trimmed
        }()
        let knownTools = ["Bash", "Read", "Edit", "MultiEdit", "Write", "ApplyPatch", "Patch", "ExecCommand", "exec_command", "read_file", "write_file", "apply_patch"]
        for name in knownTools {
            if stripped.hasPrefix("\(name)(") && stripped.hasSuffix(")") {
                let start = stripped.index(stripped.startIndex, offsetBy: name.count + 1)
                let end = stripped.index(before: stripped.endIndex)
                let arg = String(stripped[start ..< end]).trimmingCharacters(in: .whitespacesAndNewlines)
                return (name.lowercased(), arg)
            }
        }
        if stripped.lowercased().hasPrefix("[tool:") {
            if let close = stripped.firstIndex(of: "]") {
                let nameStart = stripped.index(stripped.startIndex, offsetBy: 6)
                let tool = String(stripped[nameStart ..< close]).trimmingCharacters(in: .whitespaces)
                let rest = String(stripped[stripped.index(after: close)...]).trimmingCharacters(in: .whitespaces)
                if !tool.isEmpty {
                    return (tool.lowercased(), rest)
                }
            }
        }
        return nil
    }

    private static func extractDiffTargetName(_ lines: [String]) -> String {
        for line in lines {
            if line.hasPrefix("+++ b/") {
                return String(line.dropFirst(6)).trimmingCharacters(in: .whitespaces)
            }
            if line.hasPrefix("diff --git ") {
                let parts = line.split(separator: " ")
                if let last = parts.last {
                    return last.hasPrefix("b/") ? String(last.dropFirst(2)) : String(last)
                }
            }
        }
        return "diff"
    }
}

public enum TerminalsLogic {
    public static let machineAll = "__all__"
    public static let machineLocal = "__local__"
    public static let defaultScrollbackLines = 120
    public static let maxTerminalBufferChars = 256 * 1024

    public static let scrollbackDepths = [120, 500, 2000]

    public static let primaryQuickKeys: [TerminalQuickKey] = [
        TerminalQuickKey(id: "y", label: "y", key: "y"),
        TerminalQuickKey(id: "n", label: "n", key: "n"),
        TerminalQuickKey(id: "enter", label: "Enter", key: "enter"),
        TerminalQuickKey(id: "esc", label: "Esc", key: "esc"),
        TerminalQuickKey(id: "ctrl_c", label: "Ctrl+C", key: "ctrl+c", requiresInterruptConfirm: true),
        TerminalQuickKey(id: "tab", label: "Tab", key: "tab"),
        TerminalQuickKey(id: "up", label: "\u{2191}", key: "up"),
        TerminalQuickKey(id: "down", label: "\u{2193}", key: "down"),
        TerminalQuickKey(id: "left", label: "\u{2190}", key: "left"),
        TerminalQuickKey(id: "right", label: "\u{2192}", key: "right"),
    ]

    public static let extraQuickKeys: [TerminalQuickKey] = [
        TerminalQuickKey(id: "ctrl_d", label: "Ctrl+D", key: "ctrl+d"),
        TerminalQuickKey(id: "ctrl_z", label: "Ctrl+Z", key: "ctrl+z"),
        TerminalQuickKey(id: "ctrl_l", label: "Ctrl+L", key: "ctrl+l"),
        TerminalQuickKey(id: "shift_tab", label: "Shift+Tab", key: "shift+tab"),
        TerminalQuickKey(id: "pgup", label: "PgUp", key: "pageup"),
        TerminalQuickKey(id: "pgdn", label: "PgDn", key: "pagedown"),
        TerminalQuickKey(id: "space", label: "Space", key: "space"),
    ]

    public static let quickCliPresets: [QuickLaunchPreset] = [
        QuickLaunchPreset(id: "cli_claude", label: "Claude Code", command: "claude", agent: "claude"),
        QuickLaunchPreset(id: "cli_codex", label: "Codex CLI", command: "codex", agent: "codex"),
        QuickLaunchPreset(id: "cli_shell", label: "Interactive Shell", command: "zsh -l", agent: "shell"),
    ]

    public static func nextScrollbackDepth(_ current: Int) -> Int {
        if current < 400 { return 500 }
        if current < 1500 { return 2000 }
        return defaultScrollbackLines
    }

    public static func countLines(_ text: String) -> Int {
        var trimmed = text
        while trimmed.hasSuffix("\n") {
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty else { return 0 }
        var count = 1
        for ch in trimmed where ch == "\n" {
            count += 1
        }
        return count
    }

    public static func filterOutputLines(_ output: String, query: String) -> OutputFilterResult {
        let total = countLines(output)
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if needle.isEmpty {
            return OutputFilterResult(text: output, matchCount: total, totalLines: total)
        }
        if output.isEmpty {
            return OutputFilterResult(text: "", matchCount: 0, totalLines: 0)
        }
        var trimmed = output
        while trimmed.hasSuffix("\n") { trimmed.removeLast() }
        let lines = trimmed.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let matched = lines.filter { $0.lowercased().contains(needle) }
        return OutputFilterResult(
            text: matched.joined(separator: "\n"),
            matchCount: matched.count,
            totalLines: total
        )
    }

    public static func appendOutputBuffer(
        current: String,
        chunk: String,
        replace: Bool,
        maxChars: Int = maxTerminalBufferChars
    ) -> String {
        let combined = replace ? chunk : current + chunk
        guard maxChars > 0, combined.utf16.count > maxChars else { return combined }
        // Trim from the front on safe Character boundaries so emoji / surrogate pairs are never split.
        var excess = combined.utf16.count - maxChars
        var startIdx = combined.startIndex
        while excess > 0 && startIdx < combined.endIndex {
            let charUtf16 = combined[startIdx].utf16.count
            excess -= charUtf16
            startIdx = combined.index(after: startIdx)
        }
        return String(combined[startIdx...])
    }

    public static func matchesMachine(_ term: TerminalItemDTO, machineFilter: String) -> Bool {
        switch machineFilter {
        case "", machineAll:
            return true
        case machineLocal:
            return term.resolvedMachine.isEmpty
        default:
            return term.resolvedMachine.caseInsensitiveCompare(machineFilter) == .orderedSame
        }
    }

    public static func matchesStatus(_ term: TerminalItemDTO, filter: TerminalStatusFilter) -> Bool {
        switch filter {
        case .all: return true
        case .blocked: return term.isStatusBlocked
        case .running: return term.isStatusRunning
        case .idle: return term.isStatusIdle
        }
    }

    public static func matchesQuery(_ term: TerminalItemDTO, query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return true }
        let haystack = [
            term.resolvedDisplayName,
            term.address,
            term.resolvedApp,
            term.resolvedCommand,
            term.cwd,
            term.resolvedMachine,
            term.resolvedPreview,
            term.status?.msg ?? "",
            term.status?.title ?? "",
            term.roomLabel,
            term.workItemLabel,
        ].joined(separator: " ").lowercased()
        return haystack.contains(needle)
    }

    public static func sortRank(_ term: TerminalItemDTO) -> Int {
        if term.isStatusBlocked { return 0 }
        if term.isStatusRunning { return 1 }
        if term.isStatusIdle { return 2 }
        return 3
    }

    public static func filterTerminals(
        _ terminals: [TerminalItemDTO],
        machineFilter: String = machineAll,
        statusFilter: TerminalStatusFilter = .all,
        query: String = ""
    ) -> [TerminalItemDTO] {
        terminals
            .filter { term in
                matchesMachine(term, machineFilter: machineFilter)
                    && matchesStatus(term, filter: statusFilter)
                    && matchesQuery(term, query: query)
            }
            .sorted { lhs, rhs in
                let lr = sortRank(lhs)
                let rr = sortRank(rhs)
                if lr != rr { return lr < rr }
                return lhs.address < rhs.address
            }
    }

    public static func countByStatus(
        _ terminals: [TerminalItemDTO],
        machineFilter: String = machineAll,
        query: String = ""
    ) -> TerminalStatusCounts {
        var all = 0
        var blocked = 0
        var running = 0
        var idle = 0
        for term in terminals {
            guard matchesMachine(term, machineFilter: machineFilter), matchesQuery(term, query: query) else {
                continue
            }
            all += 1
            if term.isStatusBlocked { blocked += 1 }
            else if term.isStatusRunning { running += 1 }
            else if term.isStatusIdle { idle += 1 }
        }
        return TerminalStatusCounts(all: all, blocked: blocked, running: running, idle: idle)
    }

    public static func buildMachineOptions(
        machines: [TerminalMachineDTO],
        terminals: [TerminalItemDTO]
    ) -> [TerminalMachineOption] {
        var seen: Set<String> = []
        var result: [TerminalMachineOption] = [
            TerminalMachineOption(id: machineAll, name: "", isRemote: false, online: true),
            TerminalMachineOption(id: machineLocal, name: "", isRemote: false, online: true),
        ]
        for mach in machines {
            let name = mach.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !name.isEmpty && name.lowercased() != "local" && seen.insert(name.lowercased()).inserted {
                result.append(TerminalMachineOption(id: name, name: name, isRemote: true, online: mach.online))
            }
        }
        for term in terminals {
            let name = term.resolvedMachine
            if !name.isEmpty && seen.insert(name.lowercased()).inserted {
                result.append(TerminalMachineOption(id: name, name: name, isRemote: true, online: true))
            }
        }
        return result
    }

    /// Inspects ONLY the structured OSC 7501 status kind (never natural-language prose).
    public static func isDestructiveBlockKind(_ status: TerminalOscStatusDTO?) -> Bool {
        let kind = status?.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return kind == "destructive" || kind == "confirm_destructive"
    }
}

// MARK: - Workspace Browser Domain & Logic (1:1 with Android WorkspaceModels.kt)

public enum WorkspaceAccessState: Equatable, Sendable {
    case ready
    case notConnected
    case companionRequired
    case unavailable
}

public enum WorkspaceSegment: String, CaseIterable, Identifiable, Sendable {
    case files = "FILES"
    case git = "GIT"

    public var id: String { rawValue }
}

public enum WorkspaceGitSubTab: String, CaseIterable, Identifiable, Sendable {
    case changes = "CHANGES"
    case commits = "COMMITS"

    public var id: String { rawValue }
}

public enum WorkspaceGitTone: Equatable, Sendable {
    case info
    case success
    case warning
    case danger
    case brand
}

public struct GitFileClassification: Equatable, Sendable {
    public let badge: String
    public let tone: WorkspaceGitTone

    public init(badge: String, tone: WorkspaceGitTone) {
        self.badge = badge
        self.tone = tone
    }
}

public enum DiffLineKind: Equatable, Sendable {
    case header
    case hunk
    case addition
    case deletion
    case context
}

public struct DiffChunk: Equatable, Identifiable, Sendable {
    public let id: Int
    public let kind: DiffLineKind
    public let text: String

    public init(id: Int = 0, kind: DiffLineKind, text: String) {
        self.id = id
        self.kind = kind
        self.text = text
    }
}

public struct WorkspacePathCrumb: Equatable, Identifiable, Sendable {
    public var id: String { path }
    public let label: String
    public let path: String
    public let isCurrent: Bool

    public init(label: String, path: String, isCurrent: Bool) {
        self.label = label
        self.path = path
        self.isCurrent = isCurrent
    }
}

public struct WorkspaceNumberedLine: Equatable, Identifiable, Sendable {
    public var id: Int { lineNumber }
    public let lineNumber: Int
    public let text: String

    public init(lineNumber: Int, text: String) {
        self.lineNumber = lineNumber
        self.text = text
    }
}

public enum WorkspaceRelativeTime: Equatable, Sendable {
    case empty
    case justNow
    case minutes(Int64)
    case hours(Int64)
    case days(Int64)
    case dateLabel(String)
}

public enum WorkspaceLogic {
    public static func classifyGitFile(_ file: WorkspaceGitFileChangeDTO) -> GitFileClassification {
        if file.untracked {
            return GitFileClassification(badge: "?", tone: .info)
        }
        let raw = (file.indexStatus + file.worktreeStatus)
            .replacingOccurrences(of: ".", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let code = raw.isEmpty ? "M" : raw
        if code.contains("?") { return GitFileClassification(badge: "?", tone: .info) }
        if code.contains("A") { return GitFileClassification(badge: code, tone: .success) }
        if code.contains("D") { return GitFileClassification(badge: code, tone: .danger) }
        if code.contains("R") { return GitFileClassification(badge: code, tone: .brand) }
        return GitFileClassification(badge: code, tone: .warning)
    }

    public static func diffLineKind(_ line: String) -> DiffLineKind {
        if line.hasPrefix("+++")
            || line.hasPrefix("---")
            || line.hasPrefix("diff --git")
            || line.hasPrefix("index ")
            || line.hasPrefix("new file mode")
            || line.hasPrefix("deleted file mode")
            || line.hasPrefix("similarity index")
            || line.hasPrefix("rename from")
            || line.hasPrefix("rename to")
        {
            return .header
        }
        if line.hasPrefix("@@") { return .hunk }
        if line.hasPrefix("+") { return .addition }
        if line.hasPrefix("-") { return .deletion }
        return .context
    }

    public static func groupDiffLines(_ rawDiff: String, maxChunkLines: Int = 40) -> [DiffChunk] {
        guard !rawDiff.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        var trimmed = rawDiff
        while trimmed.hasSuffix("\n") { trimmed.removeLast() }
        guard !trimmed.isEmpty else { return [] }
        let lines = trimmed.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var chunks: [DiffChunk] = []
        var currentKind: DiffLineKind?
        var buf: [String] = []
        var nextId = 0

        func flush() {
            guard let kind = currentKind, !buf.isEmpty else { return }
            chunks.append(DiffChunk(id: nextId, kind: kind, text: buf.joined(separator: "\n")))
            nextId += 1
            buf.removeAll()
        }

        for line in lines {
            let kind = diffLineKind(line)
            if currentKind == nil {
                currentKind = kind
                buf.append(line)
            } else if kind == currentKind && buf.count < maxChunkLines {
                buf.append(line)
            } else {
                flush()
                currentKind = kind
                buf.append(line)
            }
        }
        flush()
        return chunks
    }

    public static func hasPathTraversal(_ raw: String) -> Bool {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\", with: "/")
        if s.isEmpty { return false }
        if s.hasPrefix("/") { return true }
        return s.split(separator: "/").contains("..")
    }

    public static func normalizePath(_ raw: String) -> String {
        let replaced = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if replaced.isEmpty || replaced == "." { return "" }
        return replaced
            .split(separator: "/")
            .map(String.init)
            .filter { !$0.isEmpty && $0 != "." && $0 != ".." }
            .joined(separator: "/")
    }

    public static func parentPath(_ currentPath: String) -> String {
        let normalized = normalizePath(currentPath)
        guard let idx = normalized.lastIndex(of: "/"), idx > normalized.startIndex else { return "" }
        return String(normalized[..<idx])
    }

    public static func fileBasename(_ path: String) -> String {
        let normalized = normalizePath(path)
        guard !normalized.isEmpty else { return "" }
        guard let idx = normalized.lastIndex(of: "/") else { return normalized }
        let next = normalized.index(after: idx)
        return next < normalized.endIndex ? String(normalized[next...]) : normalized
    }

    public static func buildBreadcrumbs(rootLabel: String, currentPath: String) -> [WorkspacePathCrumb] {
        let cleanRoot = rootLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let root = cleanRoot.isEmpty ? "/" : cleanRoot
        let segments = normalizePath(currentPath).split(separator: "/").map(String.init).filter { !$0.isEmpty }
        var out: [WorkspacePathCrumb] = [
            WorkspacePathCrumb(label: root, path: "", isCurrent: segments.isEmpty),
        ]
        var acc = ""
        for (index, segment) in segments.enumerated() {
            acc = index == 0 ? segment : "\(acc)/\(segment)"
            out.append(
                WorkspacePathCrumb(
                    label: segment,
                    path: acc,
                    isCurrent: index == segments.count - 1
                )
            )
        }
        return out
    }

    public static func isMarkdownFile(path: String, language: String = "") -> Bool {
        let lang = language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lang == "markdown" || lang == "md" { return true }
        let lower = path.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower.hasSuffix(".md") || lower.hasSuffix(".markdown") || lower.hasSuffix(".mdx")
    }

    public static func fileKindLabel(_ entry: WorkspaceTreeEntryDTO) -> String {
        guard !entry.isDir else { return "" }
        let ext = DocContentClassifier.extractExtension(entry.name)
        return ext.isEmpty ? "" : ext.uppercased()
    }

    public static func matchWorkspaceByPath(_ workspaces: [WorkspaceSummaryDTO], cwd: String) -> String? {
        let normalizedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\", with: "/")
        guard !normalizedCwd.isEmpty, !workspaces.isEmpty else { return nil }
        var bestId: String?
        var bestScore = 0
        for ws in workspaces {
            let disp = ws.displayPath.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "\\", with: "/")
            let root = ws.rootName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !disp.isEmpty {
                let dispNoTilde = disp.hasPrefix("~/") ? String(disp.dropFirst(2)) : disp
                if normalizedCwd == disp || normalizedCwd.hasSuffix("/\(dispNoTilde)") || normalizedCwd.contains(disp) {
                    if disp.count > bestScore {
                        bestScore = disp.count
                        bestId = ws.id
                    }
                }
            }
            if !root.isEmpty && (normalizedCwd.hasSuffix("/\(root)") || normalizedCwd.contains("/\(root)/")) {
                if root.count > bestScore {
                    bestScore = root.count
                    bestId = ws.id
                }
            }
        }
        return bestId
    }

    public static func filterGitFilesByStage(
        _ files: [WorkspaceGitFileChangeDTO],
        staged: Bool
    ) -> [WorkspaceGitFileChangeDTO] {
        files.filter { staged ? $0.isStagedChange() : $0.isUnstagedChange() }
    }

    public static func filterFileLines(content: String, filterQuery: String) -> [WorkspaceNumberedLine] {
        guard !content.isEmpty else { return [] }
        let trimmedContent = content.hasSuffix("\n") ? String(content.dropLast()) : content
        let rawLines = trimmedContent.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        let needle = filterQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if needle.isEmpty {
            return rawLines.enumerated().map { WorkspaceNumberedLine(lineNumber: $0.offset + 1, text: $0.element) }
        }
        return rawLines.enumerated().compactMap { idx, line in
            line.lowercased().contains(needle) ? WorkspaceNumberedLine(lineNumber: idx + 1, text: line) : nil
        }
    }

    public static func parseRelativeTime(
        _ iso: String,
        nowEpochSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> WorkspaceRelativeTime {
        let raw = iso.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return .empty }
        let fmtWithFrac = ISO8601DateFormatter()
        fmtWithFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let fmtPlain = ISO8601DateFormatter()
        fmtPlain.formatOptions = [.withInternetDateTime]
        guard let date = fmtWithFrac.date(from: raw) ?? fmtPlain.date(from: raw) else {
            return .dateLabel(String(raw.prefix(10)))
        }
        let deltaSec = nowEpochSec - Int64(date.timeIntervalSince1970)
        if deltaSec < 60 { return .justNow }
        if deltaSec < 3600 { return .minutes(deltaSec / 60) }
        if deltaSec < 86400 { return .hours(deltaSec / 3600) }
        if deltaSec < 14 * 86400 { return .days(deltaSec / 86400) }
        return .dateLabel(String(raw.prefix(10)))
    }

    public static func formatByteSize(_ bytes: Int64) -> String {
        let safe = max(0, bytes)
        if safe < 1024 { return "\(safe) B" }
        if safe < 1024 * 1024 { return String(format: "%.1f KB", Double(safe) / 1024.0) }
        return String(format: "%.1f MB", Double(safe) / (1024.0 * 1024.0))
    }
}
