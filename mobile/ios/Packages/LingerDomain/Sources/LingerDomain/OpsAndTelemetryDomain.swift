import Foundation
import LingerCoreBridge

// MARK: - Ops Status Tone & Memory Math (1:1 with Android OpsModels.kt)

public enum OpsStatusTone: Equatable, Sendable {
    case success
    case info
    case warn
    case danger
    case neutral
}

public struct OpsModelFitAssessment: Equatable, Sendable {
    public let fitsDirectly: Bool
    public let shortfallBytes: Int64
    public let maxFreeBytes: Int64
    public let reclaimableBytes: Int64
    public let fitsAfterMakeRoom: Bool
    public let makeRoomUnloadIds: [String]
    public let makeRoomUnloadNames: [String]

    public init(
        fitsDirectly: Bool,
        shortfallBytes: Int64,
        maxFreeBytes: Int64,
        reclaimableBytes: Int64,
        fitsAfterMakeRoom: Bool,
        makeRoomUnloadIds: [String],
        makeRoomUnloadNames: [String]
    ) {
        self.fitsDirectly = fitsDirectly
        self.shortfallBytes = shortfallBytes
        self.maxFreeBytes = maxFreeBytes
        self.reclaimableBytes = reclaimableBytes
        self.fitsAfterMakeRoom = fitsAfterMakeRoom
        self.makeRoomUnloadIds = makeRoomUnloadIds
        self.makeRoomUnloadNames = makeRoomUnloadNames
    }
}

public enum OpsMemoryMath {
    private static let kib: Int64 = 1024
    private static let mib: Int64 = 1024 * 1024
    private static let gib: Int64 = 1024 * 1024 * 1024
    private static let tib: Int64 = 1024 * 1024 * 1024 * 1024

    public static func formatBytes(_ bytes: Int64) -> String {
        let safe = max(0, bytes)
        if safe >= tib {
            return String(format: "%.1f TB", locale: Locale(identifier: "en_US_POSIX"), Double(safe) / Double(tib))
        } else if safe >= gib {
            return String(format: "%.1f GB", locale: Locale(identifier: "en_US_POSIX"), Double(safe) / Double(gib))
        } else if safe >= mib {
            return String(format: "%.0f MB", locale: Locale(identifier: "en_US_POSIX"), Double(safe) / Double(mib))
        } else if safe >= kib {
            return String(format: "%.0f KB", locale: Locale(identifier: "en_US_POSIX"), Double(safe) / Double(kib))
        } else {
            return "\(safe) B"
        }
    }

    public static func poolUtilization(_ pool: LocalModelPoolDTO) -> Float {
        guard pool.totalBytes > 0 else { return 0 }
        return Float(min(1.0, max(0.0, Double(pool.usedBytes) / Double(pool.totalBytes))))
    }

    public static func poolFreeBytes(_ pool: LocalModelPoolDTO) -> Int64 {
        max(0, pool.totalBytes - pool.usedBytes)
    }

    public static func maxFreePoolBytes(_ pools: [LocalModelPoolDTO]) -> Int64 {
        pools.map(poolFreeBytes).max() ?? 0
    }

    public static func downloadFraction(_ progress: LocalModelDownloadProgressDTO?) -> Float {
        guard let progress, progress.totalBytes > 0 else { return 0 }
        return Float(min(1.0, max(0.0, Double(progress.doneBytes) / Double(progress.totalBytes))))
    }

    public static func downloadPercent(_ progress: LocalModelDownloadProgressDTO?) -> Int {
        min(100, max(0, Int((downloadFraction(progress) * 100).rounded())))
    }

    public static func loadedModels(_ view: LocalModelsViewDTO?) -> [LocalModelDTO] {
        (view?.models ?? []).map(\.model).filter { $0.state.lowercased() == "loaded" }
    }

    public static func assessMemoryFit(
        model: LocalModelDTO,
        pools: [LocalModelPoolDTO],
        loaded: [LocalModelDTO]
    ) -> OpsModelFitAssessment {
        let matchingPool: LocalModelPoolDTO? = {
            guard let pid = model.pool?.trimmingCharacters(in: .whitespacesAndNewlines), !pid.isEmpty else {
                return nil
            }
            return pools.first { $0.id == pid }
        }()
        let freeBytes = matchingPool.map(poolFreeBytes) ?? maxFreePoolBytes(pools)
        let needBytes = max(0, model.memoryBytes)
        let otherLoaded = loaded.filter { $0.id != model.id }
        let reclaimable = otherLoaded.reduce(Int64(0)) { $0 + max(0, $1.memoryBytes) }

        if needBytes <= 0 || (freeBytes <= 0 && pools.isEmpty) {
            return OpsModelFitAssessment(
                fitsDirectly: true,
                shortfallBytes: 0,
                maxFreeBytes: freeBytes,
                reclaimableBytes: reclaimable,
                fitsAfterMakeRoom: true,
                makeRoomUnloadIds: otherLoaded.map(\.id),
                makeRoomUnloadNames: otherLoaded.map(\.displayName)
            )
        }

        let directShortfall = max(0, needBytes - freeBytes)
        let fitsDirectly = directShortfall == 0
        let fitsAfterMakeRoom = !fitsDirectly && !otherLoaded.isEmpty && (freeBytes + reclaimable >= needBytes)
        return OpsModelFitAssessment(
            fitsDirectly: fitsDirectly,
            shortfallBytes: directShortfall,
            maxFreeBytes: freeBytes,
            reclaimableBytes: reclaimable,
            fitsAfterMakeRoom: fitsAfterMakeRoom,
            makeRoomUnloadIds: otherLoaded.map(\.id),
            makeRoomUnloadNames: otherLoaded.map(\.displayName)
        )
    }

    public static func resolveFriendlyModelName(
        _ raw: String,
        localModels: LocalModelsViewDTO?,
        fallback: String = ""
    ) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return fallback }
        let trimmedId = trimmed.hasPrefix("localmodels/") ? String(trimmed.dropFirst("localmodels/".count)) : trimmed
        if let match = localModels?.models.first(where: { $0.model.id == trimmed || $0.model.id == trimmedId }) {
            return match.model.displayName
        }
        return trimmedId
    }
}

// MARK: - Agent Drafts, Templates & Skills Helpers

public struct AgentDraft: Equatable, Sendable {
    public var name: String
    public var description: String
    public var model: String
    public var instructions: String
    public var templateId: String

    public init(
        name: String = "",
        description: String = "",
        model: String = "",
        instructions: String = "",
        templateId: String = AgentTemplateCatalog.blankId
    ) {
        self.name = name
        self.description = description
        self.model = model
        self.instructions = instructions
        self.templateId = templateId
    }

    public var canCreate: Bool {
        !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

public struct AgentStarterTemplate: Equatable, Identifiable, Sendable {
    public let id: String
    public let defaultName: String
    public let defaultDescription: String
    public let defaultModel: String
    public let defaultInstructions: String

    public init(
        id: String,
        defaultName: String,
        defaultDescription: String,
        defaultModel: String,
        defaultInstructions: String
    ) {
        self.id = id
        self.defaultName = defaultName
        self.defaultDescription = defaultDescription
        self.defaultModel = defaultModel
        self.defaultInstructions = defaultInstructions
    }
}

public enum AgentTemplateCatalog {
    public static let blankId = "blank"
    public static let releaseReviewerId = "release_reviewer"
    public static let researchAnalystId = "research_analyst"
    public static let notesClerkId = "notes_clerk"
    public static let incidentTriageId = "incident_triage"

    public static let templates: [AgentStarterTemplate] = [
        AgentStarterTemplate(
            id: blankId,
            defaultName: "",
            defaultDescription: "",
            defaultModel: "",
            defaultInstructions: ""
        ),
        AgentStarterTemplate(
            id: releaseReviewerId,
            defaultName: "Release Reviewer",
            defaultDescription: "Reviews changes, tests, and release verification gates",
            defaultModel: "localmodels/qwen3-4b:Q4_K_M",
            defaultInstructions: "Inspect changes, verify tests and packaging checks, flag breaking regressions clearly, and summarize release readiness."
        ),
        AgentStarterTemplate(
            id: researchAnalystId,
            defaultName: "Research Analyst",
            defaultDescription: "Synthesizes primary sources, benchmarks, and technical docs",
            defaultModel: "",
            defaultInstructions: "Gather primary sources, compare tradeoffs objectively, cite exact references or URLs, and highlight open uncertainties."
        ),
        AgentStarterTemplate(
            id: notesClerkId,
            defaultName: "Notes Clerk",
            defaultDescription: "Structures meeting notes, action items, and workspace briefs",
            defaultModel: "localmodels/qwen3-4b:Q4_K_M",
            defaultInstructions: "Distill raw notes into clear decisions, owners, and follow-ups while keeping durable terminology consistent."
        ),
        AgentStarterTemplate(
            id: incidentTriageId,
            defaultName: "Incident Triage",
            defaultDescription: "Isolates runtime failures, logs, and root-cause reproductions",
            defaultModel: "",
            defaultInstructions: "Trace failures to the earliest root cause, verify hypotheses against concrete logs, and propose minimal safe fixes."
        ),
    ]

    public static func byId(_ id: String) -> AgentStarterTemplate? {
        templates.first { $0.id == id }
    }

    public static func applyTemplate(_ template: AgentStarterTemplate) -> AgentDraft {
        AgentDraft(
            name: template.defaultName,
            description: template.defaultDescription,
            model: template.defaultModel,
            instructions: template.defaultInstructions,
            templateId: template.id
        )
    }
}

public struct OpsSkillBindingChange: Equatable, Sendable {
    public let skillId: String
    public let enabled: Bool
    public let manifestVersion: String
    public let expectedBindingVersion: Int64

    public init(skillId: String, enabled: Bool, manifestVersion: String, expectedBindingVersion: Int64) {
        self.skillId = skillId
        self.enabled = enabled
        self.manifestVersion = manifestVersion
        self.expectedBindingVersion = expectedBindingVersion
    }
}

public enum OpsAgentSkillsHelper {
    public static func effectiveEnabledSkillIds(
        agent: OpsAgentDTO?,
        fetchedBindings: [AgentSkillBindingDTO]?
    ) -> Set<String> {
        if let fetchedBindings {
            return Set(
                fetchedBindings
                    .filter { $0.enabled && !$0.skill.skillId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                    .map(\.skill.skillId)
            )
        }
        return Set(
            (agent?.skillBindings ?? [])
                .filter { $0.enabled && !$0.skillId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                .map(\.skillId)
        )
    }

    public static func bindingVersionFor(
        skillId: String,
        fetchedBindings: [AgentSkillBindingDTO]?
    ) -> Int64 {
        let found = fetchedBindings?.first { $0.skill.skillId == skillId }
        return max(1, found?.bindingVersion ?? 1)
    }

    public static func diffSkillBindings(
        currentEnabled: Set<String>,
        desiredEnabled: Set<String>,
        manifests: [SkillManifestDTO],
        bindings: [AgentSkillBindingDTO]
    ) -> [OpsSkillBindingChange] {
        let manifestsById = Dictionary(uniqueKeysWithValues: manifests.map { ($0.skillId, $0) })
        let toEnable = desiredEnabled.subtracting(currentEnabled).sorted().map { skillId -> OpsSkillBindingChange in
            let mv = manifestsById[skillId]?.manifestVersion.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return OpsSkillBindingChange(
                skillId: skillId,
                enabled: true,
                manifestVersion: mv.isEmpty ? "1.0.0" : mv,
                expectedBindingVersion: bindingVersionFor(skillId: skillId, fetchedBindings: bindings)
            )
        }
        let toDisable = currentEnabled.subtracting(desiredEnabled).sorted().map { skillId -> OpsSkillBindingChange in
            OpsSkillBindingChange(
                skillId: skillId,
                enabled: false,
                manifestVersion: manifestsById[skillId]?.manifestVersion ?? "",
                expectedBindingVersion: bindingVersionFor(skillId: skillId, fetchedBindings: bindings)
            )
        }
        return toEnable + toDisable
    }

    public static func availabilityTone(_ status: String) -> OpsStatusTone {
        switch status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "working", "busy": return .info
        case "offline", "unavailable", "degraded": return .warn
        case "error", "failed": return .danger
        default: return .success
        }
    }
}

// MARK: - BYOK Form Draft & Model Source Helpers

public struct ByokFormDraft: Equatable, Sendable {
    public var runtime: String
    public var protocolName: String
    public var baseUrl: String
    public var path: String
    public var endpoint: String
    public var modelId: String
    public var apiKey: String
    public var keySaved: Bool

    public init(
        runtime: String = "pi",
        protocolName: String = "openai-chat",
        baseUrl: String = "https://api.openai.com",
        path: String = "/v1",
        endpoint: String = "/chat/completions",
        modelId: String = "",
        apiKey: String = "",
        keySaved: Bool = false
    ) {
        self.runtime = runtime
        self.protocolName = protocolName
        self.baseUrl = baseUrl
        self.path = path
        self.endpoint = endpoint
        self.modelId = modelId
        self.apiKey = apiKey
        self.keySaved = keySaved
    }

    public var canTestOrApply: Bool {
        !baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !modelId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public var canBrowseModels: Bool {
        !baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public func toByokInput() -> ByokInputDTO {
        let trimmedKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let keyOrNil = trimmedKey.isEmpty ? nil : trimmedKey
        let reuse: Bool? = (keyOrNil == nil && keySaved) ? true : nil
        return ByokInputDTO(
            baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            path: path.trimmingCharacters(in: .whitespacesAndNewlines),
            endpoint: endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
            protocolName: OpsModelSourceHelper.normalizeByokProtocol(protocolName),
            modelId: modelId.trimmingCharacters(in: .whitespacesAndNewlines),
            apiKey: keyOrNil,
            reuseSavedKey: reuse,
            contextWindow: nil
        )
    }
}

public enum OpsModelSourceHelper {
    public static let supportedRuntimes = ["pi", "claude", "codex"]
    public static let supportedProtocols = ["openai-chat", "openai-responses", "anthropic"]
    public static let validRuntimes: Set<String> = [
        "pi", "claude", "codex", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh",
    ]

    public static func validRuntime(_ rt: String?) -> Bool {
        guard let t = rt?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
        return validRuntimes.contains(t)
    }

    public static func validByokProtocol(_ protocolName: String?) -> Bool {
        guard let t = protocolName?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
        return supportedProtocols.contains(t)
    }

    public static func normalizeByokProtocol(_ protocolName: String?) -> String {
        guard let t = protocolName?.trimmingCharacters(in: .whitespacesAndNewlines),
              supportedProtocols.contains(t)
        else {
            return "openai-chat"
        }
        return t
    }

    public static func effectiveSubscriptionRuntime(
        modelSource: ModelSourceViewDTO?,
        computers: [LocalComputerDTO],
        selectedComputerId: String,
        savedRuntime: String? = nil
    ) -> String {
        if savedRuntime == "claude" || savedRuntime == "codex" {
            return savedRuntime!
        }
        if let statusRt = modelSource?.status?.runtime, statusRt == "claude" || statusRt == "codex" {
            return statusRt
        }
        let trimmedSel = selectedComputerId.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetComputer = computers.first { trimmedSel.isEmpty || $0.computerId == trimmedSel }
        if let discovered = targetComputer?.runtimes.first(where: { $0.type == "claude" || $0.type == "codex" })?.type {
            return discovered
        }
        return "claude"
    }

    public static func draftFromStatus(_ status: ModelSourceStatusDTO?) -> ByokFormDraft {
        guard let status else { return ByokFormDraft() }
        let b = status.byok
        let runtime = validRuntime(status.runtime) ? status.runtime : "pi"
        let protocolName = normalizeByokProtocol(b.protocolName)
        let baseUrl: String = {
            if let u = b.baseUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !u.isEmpty {
                return u
            }
            return "https://api.openai.com"
        }()
        let path: String = {
            if let p = b.path { return p }
            return b.configured ? "" : "/v1"
        }()
        let endpoint: String = {
            if let e = b.endpoint { return e }
            return b.configured ? "" : "/chat/completions"
        }()
        return ByokFormDraft(
            runtime: runtime,
            protocolName: protocolName,
            baseUrl: baseUrl,
            path: path,
            endpoint: endpoint,
            modelId: b.modelId ?? "",
            apiKey: "",
            keySaved: b.keySaved
        )
    }
}

public func inferLocalByokBackend(baseUrl: String?) -> String? {
    let raw = (baseUrl ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if raw.contains(":11434") { return "ollama" }
    if raw.contains(":1234") { return "lmstudio" }
    return nil
}

public func formatByokBackendLabel(_ raw: String) -> String {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "ollama": return "Ollama"
    case "lmstudio": return "LM Studio"
    case "llama-server", "llama_cpp": return "llama.cpp"
    case "omlx": return "oMLX"
    default:
        let cleaned = raw.replacingOccurrences(of: "_", with: " ")
        guard let first = cleaned.first else { return cleaned }
        return String(first).uppercased() + cleaned.dropFirst()
    }
}

// MARK: - Telemetry Formatting, Context Gauge, Segmented Bars & Memory Ledger (1:1 with TelemetryModels.kt)

public enum ContextAvailabilityConstants {
    public static let exact = "exact"
    public static let stalePostCompaction = "stale_post_compaction"
    public static let unavailable = "unavailable"
}

public enum LocalHealthStatusCode {
    public static let hiddenCloudOnly = "hidden_cloud_only"
    public static let collecting = "collecting"
    public static let healthy = "healthy"
    public static let advisory = "advisory"
    public static let critical = "critical"
    public static let regressed = "regressed"
}

public enum LocalHealthConflictCode {
    public static let applyInProgress = "APPLY_IN_PROGRESS"
    public static let configDrifted = "CONFIG_DRIFTED"
    public static let manualDriftDetected = "MANUAL_DRIFT_DETECTED"
    public static let rollbackInProgress = "ROLLBACK_IN_PROGRESS"
}

public enum LocalHealthDismissVerb {
    public static let snooze = "snooze"
    public static let dismiss = "dismiss"
    public static let markViewed = "mark_viewed"
}

public enum LocalHealthRuleCode {
    public static let r01OomStepdown = "R01_OOM_STEPDOWN"
    public static let r02ExternalVramContention = "R02_EXTERNAL_VRAM_CONTENTION"
    public static let r03QueueContention = "R03_QUEUE_CONTENTION"
    public static let r04KvCacheThrash = "R04_KV_CACHE_THRASH"
    public static let r05DecodeTooSlowForTier = "R05_DECODE_TOO_SLOW_FOR_TIER"
    public static let r06ReasoningBloat = "R06_REASONING_BLOAT"
    public static let r07TtlTooShortColdChurn = "R07_TTL_TOO_SHORT_COLD_CHURN"
    public static let r08TtlTooLongMemPressure = "R08_TTL_TOO_LONG_MEM_PRESSURE"
    public static let r09StandbyBgStarvation = "R09_STANDBY_BG_STARVATION"
    public static let r10OmlxStallOrErrorSpike = "R10_OMLX_STALL_OR_ERROR_SPIKE"
    public static let r11ThermalThrottleSustained = "R11_THERMAL_THROTTLE_SUSTAINED"
    public static let r12HeadroomUpgradeOpportunity = "R12_HEADROOM_UPGRADE_OPPORTUNITY"

    public static let all: [String] = [
        r01OomStepdown,
        r02ExternalVramContention,
        r03QueueContention,
        r04KvCacheThrash,
        r05DecodeTooSlowForTier,
        r06ReasoningBloat,
        r07TtlTooShortColdChurn,
        r08TtlTooLongMemPressure,
        r09StandbyBgStarvation,
        r10OmlxStallOrErrorSpike,
        r11ThermalThrottleSustained,
        r12HeadroomUpgradeOpportunity,
    ]
}

public enum TelemetryColorKey: String, Equatable, Sendable {
    case pinned
    case weights
    case kv
    case compute
    case multimodal
    case voice
    case wired
    case apps
    case compressed
    case free
    case ok
    case warn
    case bad
    case ink
}

public enum ContextOccupancyTone: Equatable, Sendable {
    case muted
    case warn
    case bad
    case unavailable
}

public struct ContextGaugePresentation: Equatable, Sendable {
    public let availability: String
    public let isDashed: Bool
    public let progressFraction: Float
    public let occupancyPct: Double?
    public let showNumericPercentInComposer: Bool
    public let tone: ContextOccupancyTone
    public let usedTokens: Int64
    public let contextWindow: Int64?
    public let compactionThresholdTokens: Int64?
    public let cacheHitPct: Double?
    public let kvHitRatio: Double?
    public let kvDegradedReason: String?
    public let isLocal: Bool
    public let instructionTier: String
    public let compactionCount: Int64
    public let isByorUnavailable: Bool

    public init(
        availability: String,
        isDashed: Bool,
        progressFraction: Float,
        occupancyPct: Double?,
        showNumericPercentInComposer: Bool,
        tone: ContextOccupancyTone,
        usedTokens: Int64,
        contextWindow: Int64?,
        compactionThresholdTokens: Int64?,
        cacheHitPct: Double?,
        kvHitRatio: Double?,
        kvDegradedReason: String?,
        isLocal: Bool,
        instructionTier: String,
        compactionCount: Int64,
        isByorUnavailable: Bool = false
    ) {
        self.availability = availability
        self.isDashed = isDashed
        self.progressFraction = progressFraction
        self.occupancyPct = occupancyPct
        self.showNumericPercentInComposer = showNumericPercentInComposer
        self.tone = tone
        self.usedTokens = usedTokens
        self.contextWindow = contextWindow
        self.compactionThresholdTokens = compactionThresholdTokens
        self.cacheHitPct = cacheHitPct
        self.kvHitRatio = kvHitRatio
        self.kvDegradedReason = kvDegradedReason
        self.isLocal = isLocal
        self.instructionTier = instructionTier
        self.compactionCount = compactionCount
        self.isByorUnavailable = isByorUnavailable
    }
}

public enum TelemetryFormat {
    private static let posix = Locale(identifier: "en_US_POSIX")

    public static func compactTokens(_ tokens: Int64) -> String {
        let v = max(0, tokens)
        if v >= 1_000_000_000 {
            return trimTrailingZero(String(format: "%.2fB", locale: posix, Double(v) / 1_000_000_000.0), suffix: "B")
        } else if v >= 1_000_000 {
            return trimTrailingZero(String(format: "%.2fM", locale: posix, Double(v) / 1_000_000.0), suffix: "M")
        } else if v >= 100_000 {
            return String(format: "%.0fK", locale: posix, Double(v) / 1_000.0)
        } else if v >= 1_000 {
            return trimTrailingZero(String(format: "%.1fK", locale: posix, Double(v) / 1_000.0), suffix: "K")
        } else {
            return "\(v)"
        }
    }

    public static func compactBytes(_ bytes: Int64) -> String {
        let v = max(0, bytes)
        let giB = 1024.0 * 1024.0 * 1024.0
        let miB = 1024.0 * 1024.0
        if Double(v) >= giB * 10.0 {
            return String(format: "%.0f GB", locale: posix, Double(v) / giB)
        } else if Double(v) >= giB {
            return trimTrailingZero(String(format: "%.1f GB", locale: posix, Double(v) / giB), suffix: " GB")
        } else if Double(v) >= miB {
            return String(format: "%.0f MB", locale: posix, Double(v) / miB)
        } else if v >= 1024 {
            return String(format: "%.0f KB", locale: posix, Double(v) / 1024.0)
        } else {
            return "\(v) B"
        }
    }

    public static func percent(_ pct: Double) -> String {
        let clamped = min(100.0, max(0.0, pct))
        return "\(Int(clamped.rounded()))%"
    }

    public static func usd(_ amount: Double) -> String {
        let v = max(0.0, amount)
        if v == 0.0 { return "$0.00" }
        if v < 0.01 { return "<$0.01" }
        if v >= 100.0 { return String(format: "$%.0f", locale: posix, v) }
        return String(format: "$%.2f", locale: posix, v)
    }

    public static func durationMs(_ ms: Int64) -> String {
        let v = max(0, ms)
        if v < 1_000 {
            return "\(v)ms"
        } else if v < 60_000 {
            return trimTrailingZero(String(format: "%.1fs", locale: posix, Double(v) / 1_000.0), suffix: "s")
        } else {
            let mins = v / 60_000
            let secs = (v % 60_000) / 1_000
            return "\(mins)m \(secs)s"
        }
    }

    public static func tokPerSec(_ tps: Double) -> String {
        let v = max(0.0, tps)
        if v >= 100.0 {
            return String(format: "%.0f tok/s", locale: posix, v)
        }
        return trimTrailingZero(String(format: "%.1f tok/s", locale: posix, v), suffix: " tok/s")
    }

    private static func trimTrailingZero(_ value: String, suffix: String) -> String {
        guard value.hasSuffix(suffix) else { return value }
        var body = String(value.dropLast(suffix.count))
        if body.contains(".") {
            while body.last == "0" { body.removeLast() }
            if body.last == "." { body.removeLast() }
        }
        return body + suffix
    }
}

public enum ContextGaugeMapper {
    public static let composerShowPctThreshold: Double = 60.0
    public static let warnThresholdPct: Double = 65.0
    public static let badThresholdPct: Double = 85.0
    public static let compactionNearRatio: Double = 0.90

    private static let byorRuntimes: Set<String> = ["gemini", "cursor", "opencode", "hermes", "dsh"]

    public static func isByorUnavailable(_ item: RoomAgentContextTelemetryDTO?) -> Bool {
        guard let item,
              let runtime = item.runtimeType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              byorRuntimes.contains(runtime)
        else { return false }
        guard let session = item.sessionUsage else { return true }
        return session.totalTokens <= 0 && session.runCount <= 0
    }

    public static func isOverWindowContextUsage(
        _ usage: RoomContextLastUsageDTO?,
        contextWindow: Int64?
    ) -> Bool {
        guard let usage, let contextWindow, contextWindow > 0 else { return false }
        let input = max(0, usage.input)
        let cacheRead = max(0, usage.cacheRead)
        let cacheWrite = max(0, usage.cacheWrite)
        let output = max(0, usage.output)
        let promptTokens = input + cacheRead + cacheWrite
        let totalTokens = max(promptTokens + output, max(0, usage.contextUsedTokens))
        let promptLimit = contextWindow + max(contextWindow / 20, 4_096)
        let totalLimit = contextWindow + max(contextWindow / 5, 16_384)
        return promptTokens > promptLimit || totalTokens > totalLimit
    }

    public static func hasValidExactUsage(_ item: RoomAgentContextTelemetryDTO?) -> Bool {
        guard let item, item.availability == ContextAvailabilityConstants.exact, let usage = item.lastUsage else {
            return false
        }
        return !isOverWindowContextUsage(usage, contextWindow: item.contextWindow)
    }

    public static func selectPrimaryAgent(_ items: [RoomAgentContextTelemetryDTO]) -> RoomAgentContextTelemetryDTO? {
        guard !items.isEmpty else { return nil }
        let exactItems = items.filter { hasValidExactUsage($0) }
        if !exactItems.isEmpty {
            return exactItems.max { (effectiveOccupancyPct($0) ?? -1.0) < (effectiveOccupancyPct($1) ?? -1.0) }
        }
        return items.first { $0.availability == ContextAvailabilityConstants.stalePostCompaction } ?? items.first
    }

    public static func effectiveOccupancyPct(_ item: RoomAgentContextTelemetryDTO) -> Double? {
        let usage = item.lastUsage
        if isOverWindowContextUsage(usage, contextWindow: item.contextWindow) { return nil }
        if let pct = usage?.occupancyPct { return min(100.0, max(0.0, pct)) }
        guard let win = item.contextWindow, win > 0, let usage else { return nil }
        return min(100.0, max(0.0, (Double(usage.contextUsedTokens) / Double(win)) * 100.0))
    }

    public static func fromAgent(_ item: RoomAgentContextTelemetryDTO?) -> ContextGaugePresentation {
        guard let item else {
            return ContextGaugePresentation(
                availability: ContextAvailabilityConstants.unavailable,
                isDashed: true,
                progressFraction: 0,
                occupancyPct: nil,
                showNumericPercentInComposer: false,
                tone: .unavailable,
                usedTokens: 0,
                contextWindow: nil,
                compactionThresholdTokens: nil,
                cacheHitPct: nil,
                kvHitRatio: nil,
                kvDegradedReason: nil,
                isLocal: false,
                instructionTier: "full",
                compactionCount: 0
            )
        }
        let usage = item.lastUsage
        let overWindow = item.availability == ContextAvailabilityConstants.exact
            && isOverWindowContextUsage(usage, contextWindow: item.contextWindow)
        let effectiveAvailability = overWindow ? ContextAvailabilityConstants.unavailable : item.availability
        let isExact = effectiveAvailability == ContextAvailabilityConstants.exact
        let pct = isExact ? effectiveOccupancyPct(item) : nil
        let isDashed = !isExact || pct == nil
        let used = isExact ? (usage?.contextUsedTokens ?? 0) : 0
        let threshold = item.compactionThresholdTokens
        let nearCompaction = isExact
            && (threshold ?? 0) > 0
            && Double(used) >= Double(threshold ?? 0) * compactionNearRatio

        let tone: ContextOccupancyTone = {
            if isDashed { return .unavailable }
            if (pct ?? 0) >= badThresholdPct || nearCompaction { return .bad }
            if (pct ?? 0) >= warnThresholdPct { return .warn }
            return .muted
        }()

        let derivedCacheHitPct: Double? = {
            guard isExact, let u = usage else { return nil }
            if let explicit = u.cacheHitPct { return explicit }
            let denom = u.input + u.cacheRead + u.cacheWrite
            return denom > 0 ? (Double(u.cacheRead) / Double(denom)) * 100.0 : nil
        }()

        let tier = item.instructionTier.trimmingCharacters(in: .whitespacesAndNewlines)
        let degraded = usage?.kvDegradedReason?.trimmingCharacters(in: .whitespacesAndNewlines)

        return ContextGaugePresentation(
            availability: effectiveAvailability,
            isDashed: isDashed,
            progressFraction: isDashed ? 0 : Float(min(1.0, max(0.0, (pct ?? 0) / 100.0))),
            occupancyPct: pct,
            showNumericPercentInComposer: !isDashed && (pct ?? 0) >= composerShowPctThreshold,
            tone: tone,
            usedTokens: used,
            contextWindow: item.contextWindow,
            compactionThresholdTokens: threshold,
            cacheHitPct: derivedCacheHitPct,
            kvHitRatio: isExact ? usage?.kvHitRatio : nil,
            kvDegradedReason: (isExact && degraded?.isEmpty == false) ? degraded : nil,
            isLocal: item.isLocal,
            instructionTier: tier.isEmpty ? "full" : tier,
            compactionCount: max(0, item.compactionCount),
            isByorUnavailable: effectiveAvailability == ContextAvailabilityConstants.unavailable && isByorUnavailable(item)
        )
    }
}

public struct SegmentedBarSegmentData: Equatable, Sendable {
    public let id: String
    public let value: Double
    public let colorKey: TelemetryColorKey

    public init(id: String, value: Double, colorKey: TelemetryColorKey) {
        self.id = id
        self.value = value
        self.colorKey = colorKey
    }
}

public struct SegmentedBarMarkerData: Equatable, Sendable {
    public let id: String
    public let position: Double

    public init(id: String, position: Double) {
        self.id = id
        self.position = position
    }
}

public struct NormalizedBarSegment: Equatable, Identifiable, Sendable {
    public let id: String
    public let value: Double
    public let fraction: Float
    public let colorKey: TelemetryColorKey

    public init(id: String, value: Double, fraction: Float, colorKey: TelemetryColorKey) {
        self.id = id
        self.value = value
        self.fraction = fraction
        self.colorKey = colorKey
    }
}

public struct NormalizedBarMarker: Equatable, Identifiable, Sendable {
    public let id: String
    public let fraction: Float

    public init(id: String, fraction: Float) {
        self.id = id
        self.fraction = fraction
    }
}

public struct NormalizedSegmentedBar: Equatable, Sendable {
    public let total: Double
    public let segments: [NormalizedBarSegment]
    public let markers: [NormalizedBarMarker]

    public init(total: Double, segments: [NormalizedBarSegment], markers: [NormalizedBarMarker]) {
        self.total = total
        self.segments = segments
        self.markers = markers
    }
}

public enum SegmentedBarMath {
    public static func normalize(
        segments: [SegmentedBarSegmentData],
        total: Double,
        markers: [SegmentedBarMarkerData] = []
    ) -> NormalizedSegmentedBar {
        let positive = segments.filter { $0.value > 0 && $0.value.isFinite }
        let sum = positive.reduce(0.0) { $0 + $1.value }
        let safeTotal = (total.isFinite && total > 0) ? total : 0.0
        let denom = max(safeTotal, sum)
        guard denom > 0 else {
            return NormalizedSegmentedBar(total: 0, segments: [], markers: [])
        }
        let normalizedSegments = positive.map { seg in
            NormalizedBarSegment(
                id: seg.id,
                value: seg.value,
                fraction: Float(min(1.0, max(0.0, seg.value / denom))),
                colorKey: seg.colorKey
            )
        }
        let normalizedMarkers = markers.compactMap { m -> NormalizedBarMarker? in
            guard m.position.isFinite && m.position > 0 else { return nil }
            return NormalizedBarMarker(
                id: m.id,
                fraction: Float(min(1.0, max(0.0, m.position / denom)))
            )
        }
        return NormalizedSegmentedBar(
            total: denom,
            segments: normalizedSegments,
            markers: normalizedMarkers
        )
    }
}

public struct ContextBarModel: Equatable, Sendable {
    public let bar: NormalizedSegmentedBar
    public let cacheReadTokens: Int64
    public let uncachedInputTokens: Int64
    public let cacheWriteTokens: Int64
    public let outputAndReasoningTokens: Int64
    public let compactionMarkerTokens: Int64?
}

public enum TelemetryBarBuilders {
    public static func tokenUsageBar(
        cacheReadTokens: Int64,
        uncachedInputTokens: Int64,
        cacheWriteTokens: Int64,
        outputAndReasoningTokens: Int64,
        totalTokens: Int64,
        compactionMarkerTokens: Int64? = nil
    ) -> NormalizedSegmentedBar {
        let segments = [
            SegmentedBarSegmentData(id: "cache_read", value: Double(max(0, cacheReadTokens)), colorKey: .ok),
            SegmentedBarSegmentData(id: "uncached", value: Double(max(0, uncachedInputTokens)), colorKey: .kv),
            SegmentedBarSegmentData(id: "cache_write", value: Double(max(0, cacheWriteTokens)), colorKey: .weights),
            SegmentedBarSegmentData(id: "output", value: Double(max(0, outputAndReasoningTokens)), colorKey: .compute),
        ]
        var markers: [SegmentedBarMarkerData] = []
        if let m = compactionMarkerTokens, m > 0, totalTokens > 0, m <= totalTokens {
            markers.append(SegmentedBarMarkerData(id: "compaction", position: Double(m)))
        }
        return SegmentedBarMath.normalize(segments: segments, total: Double(max(0, totalTokens)), markers: markers)
    }
}

public enum ContextBarMapper {
    public static func build(_ item: RoomAgentContextTelemetryDTO) -> ContextBarModel {
        guard ContextGaugeMapper.hasValidExactUsage(item) else {
            return ContextBarModel(
                bar: NormalizedSegmentedBar(total: 0, segments: [], markers: []),
                cacheReadTokens: 0,
                uncachedInputTokens: 0,
                cacheWriteTokens: 0,
                outputAndReasoningTokens: 0,
                compactionMarkerTokens: nil
            )
        }
        let usage = item.lastUsage
        let cacheRead = max(0, usage?.cacheRead ?? 0)
        let uncached = max(0, usage?.input ?? 0)
        let cacheWrite = max(0, usage?.cacheWrite ?? 0)
        let outputPlusReasoning = max(0, max(usage?.output ?? 0, usage?.reasoning ?? 0))
        let sum = cacheRead + uncached + cacheWrite + outputPlusReasoning
        let window = (item.contextWindow ?? 0) > 0 ? item.contextWindow! : sum
        let marker: Int64? = {
            guard let t = item.compactionThresholdTokens, t > 0, window > 0, t <= window else { return nil }
            return t
        }()
        return ContextBarModel(
            bar: TelemetryBarBuilders.tokenUsageBar(
                cacheReadTokens: cacheRead,
                uncachedInputTokens: uncached,
                cacheWriteTokens: cacheWrite,
                outputAndReasoningTokens: outputPlusReasoning,
                totalTokens: window,
                compactionMarkerTokens: marker
            ),
            cacheReadTokens: cacheRead,
            uncachedInputTokens: uncached,
            cacheWriteTokens: cacheWrite,
            outputAndReasoningTokens: outputPlusReasoning,
            compactionMarkerTokens: marker
        )
    }
}

public struct MemoryLedgerSegmentItem: Equatable, Identifiable, Sendable {
    public let id: String
    public let bytes: Int64
    public let colorKey: TelemetryColorKey

    public init(id: String, bytes: Int64, colorKey: TelemetryColorKey) {
        self.id = id
        self.bytes = bytes
        self.colorKey = colorKey
    }
}

public struct MemoryLedgerModel: Equatable, Sendable {
    public let totalBytes: Int64
    public let usedBytes: Int64
    public let freeBytes: Int64
    public let safeCeilingBytes: Int64?
    public let isUnified: Bool
    public let pressure: String?
    public let items: [MemoryLedgerSegmentItem]
    public let bar: NormalizedSegmentedBar
}

public enum MemoryLedgerMapper {
    public static func build(
        memory: SystemTelemetryMemoryDTO?,
        pools: [LocalModelPoolDTO] = [],
        isUnifiedHint: Bool = true
    ) -> MemoryLedgerModel? {
        if let memory, memory.totalBytes > 0 {
            let total = memory.totalBytes
            let pinned = max(0, memory.pinnedRetrievalBytes ?? 0)
            let weights = max(0, memory.modelWeightsBytes)
            let kv = max(0, memory.kvCacheBytes)
            let compute = max(0, memory.computeBufferBytes)
            let multimodal = max(0, memory.multimodalBytes ?? 0)
            let voice = max(0, memory.voiceBytes ?? 0)
            let wired = max(0, memory.osWiredBytes ?? 0)
            let apps = max(0, memory.activeAppsBytes)
            let compressed = max(0, memory.compressedBytes ?? 0)

            var rawItems: [MemoryLedgerSegmentItem] = []
            if pinned > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "pinned", bytes: pinned, colorKey: .pinned)) }
            if weights > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "weights", bytes: weights, colorKey: .weights)) }
            if kv > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "kv", bytes: kv, colorKey: .kv)) }
            if compute > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "compute", bytes: compute, colorKey: .compute)) }
            if multimodal > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "multimodal", bytes: multimodal, colorKey: .multimodal)) }
            if voice > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "voice", bytes: voice, colorKey: .voice)) }
            if wired > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "wired", bytes: wired, colorKey: .wired)) }
            if apps > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "apps", bytes: apps, colorKey: .apps)) }
            if compressed > 0 { rawItems.append(MemoryLedgerSegmentItem(id: "compressed", bytes: compressed, colorKey: .compressed)) }

            let accounted = rawItems.reduce(Int64(0)) { $0 + $1.bytes }
            let used = min(total, max(memory.usedBytes, accounted))
            let free = max(0, memory.freeHeadroomBytes > 0 ? min(memory.freeHeadroomBytes, total - accounted) : (total - used))
            let ceiling: Int64? = {
                guard let c = memory.recommendedWorkingSetBytes, c > 0, c < total else { return nil }
                return c
            }()
            let segments = rawItems.map { SegmentedBarSegmentData(id: $0.id, value: Double($0.bytes), colorKey: $0.colorKey) }
            let markers = ceiling.map { [SegmentedBarMarkerData(id: "safe_ceiling", position: Double($0))] } ?? []
            let pressureClean = memory.memoryPressure?.trimmingCharacters(in: .whitespacesAndNewlines)

            return MemoryLedgerModel(
                totalBytes: total,
                usedBytes: used,
                freeBytes: free,
                safeCeilingBytes: ceiling,
                isUnified: isUnifiedHint || (memory.vramTotalBytes == nil),
                pressure: (pressureClean?.isEmpty == false) ? pressureClean : nil,
                items: rawItems,
                bar: SegmentedBarMath.normalize(segments: segments, total: Double(total), markers: markers)
            )
        }

        guard let pool = pools.first(where: { $0.totalBytes > 0 }) else { return nil }
        let used = min(pool.totalBytes, max(0, pool.usedBytes))
        let free = max(0, pool.totalBytes - used)
        let items: [MemoryLedgerSegmentItem] = used > 0
            ? [MemoryLedgerSegmentItem(id: "weights", bytes: used, colorKey: .weights)]
            : []
        let segments = items.map { SegmentedBarSegmentData(id: $0.id, value: Double($0.bytes), colorKey: $0.colorKey) }
        return MemoryLedgerModel(
            totalBytes: pool.totalBytes,
            usedBytes: used,
            freeBytes: free,
            safeCeilingBytes: nil,
            isUnified: pool.kind.lowercased() == "unified",
            pressure: nil,
            items: items,
            bar: SegmentedBarMath.normalize(segments: segments, total: Double(pool.totalBytes))
        )
    }
}

// MARK: - Local Model Health Checkup Projection (1:1 with Android LocalHealthProjection.kt)

public enum LocalHealthApplyStage: String, Equatable, Sendable {
    case idle
    case snapshot
    case writing
    case reloading
    case done
}

public struct LocalHealthRollbackDriftDialogState: Equatable, Sendable {
    public let computerId: String
    public let snapshotId: String
    public let driftedKeys: [String]
    public let message: String

    public init(computerId: String, snapshotId: String, driftedKeys: [String], message: String = "") {
        self.computerId = computerId
        self.snapshotId = snapshotId
        self.driftedKeys = driftedKeys
        self.message = message
    }
}

public enum LocalHealthCardKind: String, Equatable, Sendable {
    case collecting
    case healthy
    case advisory
    case critical
    case regressed
}

public enum LocalHealthGateReason: String, Equatable, Sendable {
    case none
    case offline
    case nonOwner
    case externalReadOnly
}

public enum LocalHealthSimpleSummaryKind: String, Equatable, Sendable {
    case collecting
    case healthy
    case regressed
    case memoryTight
    case speedSlow
    case stabilityIssue
    case qualityUpgrade
}

public struct LocalHealthCapabilities: Equatable, Sendable {
    public let isOnline: Bool
    public let isOwner: Bool
    public let isWritable: Bool
    public let isExternalReadOnly: Bool
    public let canRunCheckup: Bool
    public let canApplyTuning: Bool
    public let canRollback: Bool
    public let canDismiss: Bool
    public let gateReason: LocalHealthGateReason

    public init(
        isOnline: Bool,
        isOwner: Bool,
        isWritable: Bool,
        isExternalReadOnly: Bool,
        canRunCheckup: Bool,
        canApplyTuning: Bool,
        canRollback: Bool,
        canDismiss: Bool,
        gateReason: LocalHealthGateReason
    ) {
        self.isOnline = isOnline
        self.isOwner = isOwner
        self.isWritable = isWritable
        self.isExternalReadOnly = isExternalReadOnly
        self.canRunCheckup = canRunCheckup
        self.canApplyTuning = canApplyTuning
        self.canRollback = canRollback
        self.canDismiss = canDismiss
        self.gateReason = gateReason
    }
}

public struct LocalHealthCardProjection: Equatable, Sendable {
    public let visible: Bool
    public let kind: LocalHealthCardKind
    public let capabilities: LocalHealthCapabilities
    public let sampleTurns: Int
    public let minSampleTurns: Int
    public let sampleProgress: Float
    public let healthScore: Int
    public let decodeTokSAvg: Double?
    public let ttftMsP50: Double?
    public let windowDays: Int
    public let actionableCount: Int
    public let topRuleId: String?
    public let topBottleneckCode: String?
    public let rollbackSnapshotId: String?
    public let verificationVerdict: String?
}

public struct LocalHealthSimpleActionCard: Equatable, Identifiable, Sendable {
    public var id: String { findingId }
    public let findingId: String
    public let ruleId: String
    public let impactCategory: String
    public let writable: Bool
    public let requiresReload: Bool
    public let estimatedReloadSec: Int
    public let manualCommands: [LocalHealthManualCommandDTO]
}

public struct LocalHealthSimpleSheetProjection: Equatable, Sendable {
    public let summaryKind: LocalHealthSimpleSummaryKind
    public let cardKind: LocalHealthCardKind
    public let actionCards: [LocalHealthSimpleActionCard]
    public let rollbackSnapshotId: String?
    public let verificationVerdict: String?
    public let canMutate: Bool
    public let gateReason: LocalHealthGateReason
    public let sampleTurns: Int
    public let minSampleTurns: Int
}

public enum LocalHealthProjection {
    private static let externalEngineKinds: Set<String> = ["ollama", "lmstudio", "omlx_attached", "byok_other"]
    private static let localInstalledStates: Set<String> = ["loaded", "loading", "idle"]
    private static let posix = Locale(identifier: "en_US_POSIX")

    /// Low-level engine jargon strictly prohibited in Simple mode user-facing copy.
    public static let forbiddenSimpleJargonPatterns: [String] = [
        #"\bKV\s*Cache\b"#,
        #"\bBPW\b"#,
        #"\bn_parallel\b"#,
        #"\bn_ctx\b"#,
        #"\bTTFT\b"#,
        #"\bOOM\b"#,
        #"\bUMA\b"#,
        #"\bQ4_K_M\b"#,
        #"\bflash_attn\b"#,
        #"\bprefill\b"#,
        #"\bdecode\b"#,
        #"\bVRAM\b"#,
        #"\btok/s\b"#,
    ]

    public static func findForbiddenSimpleJargon(in text: String) -> [String] {
        var hits: [String] = []
        let nsRange = NSRange(text.startIndex..<text.endIndex, in: text)
        for pattern in forbiddenSimpleJargonPatterns {
            guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else {
                continue
            }
            if let match = regex.firstMatch(in: text, options: [], range: nsRange),
               let swiftRange = Range(match.range, in: text)
            {
                hits.append(String(text[swiftRange]))
            }
        }
        return hits
    }

    public static func shouldShowCard(
        overview: LocalHealthOverviewDTO?,
        modelSource: ModelSourceViewDTO?,
        localModels: LocalModelsViewDTO?
    ) -> Bool {
        guard let overview, overview.supported else { return false }
        let status = overview.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if status == LocalHealthStatusCode.hiddenCloudOnly { return false }
        let mode = modelSource?.status?.mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let engine = overview.engineKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if mode == "subscription" && engine == "none" {
            let hasLocalModel = (localModels?.models ?? []).contains { item in
                localInstalledStates.contains(item.model.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
            }
            if !hasLocalModel { return false }
        }
        return true
    }

    public static func activeFindings(_ overview: LocalHealthOverviewDTO) -> [LocalHealthFindingDTO] {
        (overview.latestReport?.findings ?? []).filter { !$0.applied && !$0.dismissed }
    }

    public static func selectableFindings(_ overview: LocalHealthOverviewDTO) -> [LocalHealthFindingDTO] {
        activeFindings(overview).filter(\.canApplyDirectly)
    }

    public static func latestRollbackSnapshot(_ overview: LocalHealthOverviewDTO) -> LocalHealthTuningSnapshotDTO? {
        if let activeSnapId = overview.activeVerification?.snapshotId.trimmingCharacters(in: .whitespacesAndNewlines),
           !activeSnapId.isEmpty,
           let matched = overview.snapshots.first(where: { $0.snapshotId == activeSnapId && $0.canRollback })
        {
            return matched
        }
        return overview.snapshots.first(where: \.canRollback)
    }

    public static func assessCapabilities(
        _ overview: LocalHealthOverviewDTO,
        computerOnline: Bool
    ) -> LocalHealthCapabilities {
        let online = overview.online && computerOnline
        let owner = overview.viewerIsOwner
        let writable = overview.writable
        let findings = activeFindings(overview)
        let engine = overview.engineKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let externalReadOnly = !writable && (
            externalEngineKinds.contains(engine)
                || findings.contains { $0.actionKind.lowercased() == "manual_guide" || !$0.manualCommands.isEmpty }
        )
        let gateReason: LocalHealthGateReason = {
            if !online { return .offline }
            if !owner { return .nonOwner }
            if externalReadOnly || !writable { return .externalReadOnly }
            return .none
        }()
        return LocalHealthCapabilities(
            isOnline: online,
            isOwner: owner,
            isWritable: writable,
            isExternalReadOnly: externalReadOnly,
            canRunCheckup: online && owner,
            canApplyTuning: online && owner && writable,
            canRollback: online && owner && writable,
            canDismiss: online && owner,
            gateReason: gateReason
        )
    }

    public static func resolveCardKind(_ overview: LocalHealthOverviewDTO) -> LocalHealthCardKind {
        let status = overview.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let verdict = overview.activeVerification?.verdict.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let active = activeFindings(overview)
        if status == LocalHealthStatusCode.regressed
            || verdict == "regressed"
            || overview.activeVerification?.rollbackRecommended == true
        {
            return .regressed
        }
        if status == LocalHealthStatusCode.critical || active.contains(where: \.isCritical) {
            return .critical
        }
        if status == LocalHealthStatusCode.advisory || !active.isEmpty {
            return .advisory
        }
        if status == LocalHealthStatusCode.collecting || !overview.samplingProgress.ready {
            return .collecting
        }
        return .healthy
    }

    public static func projectCard(
        overview: LocalHealthOverviewDTO?,
        modelSource: ModelSourceViewDTO?,
        localModels: LocalModelsViewDTO?,
        computerOnline: Bool
    ) -> LocalHealthCardProjection {
        let visible = shouldShowCard(overview: overview, modelSource: modelSource, localModels: localModels)
        guard visible, let overview else {
            return LocalHealthCardProjection(
                visible: false,
                kind: .healthy,
                capabilities: LocalHealthCapabilities(
                    isOnline: false,
                    isOwner: false,
                    isWritable: false,
                    isExternalReadOnly: false,
                    canRunCheckup: false,
                    canApplyTuning: false,
                    canRollback: false,
                    canDismiss: false,
                    gateReason: .offline
                ),
                sampleTurns: 0,
                minSampleTurns: 20,
                sampleProgress: 0,
                healthScore: 0,
                decodeTokSAvg: nil,
                ttftMsP50: nil,
                windowDays: 7,
                actionableCount: 0,
                topRuleId: nil,
                topBottleneckCode: nil,
                rollbackSnapshotId: nil,
                verificationVerdict: nil
            )
        }
        let kind = resolveCardKind(overview)
        let caps = assessCapabilities(overview, computerOnline: computerOnline)
        let active = activeFindings(overview)
        let minTurns = max(1, overview.samplingProgress.minSampleTurns)
        let turns = max(0, overview.samplingProgress.validTurns)
        let progress = Float(min(1.0, max(0.0, Double(turns) / Double(minTurns))))
        let topFinding = active.sorted { ($0.isCritical ? 1 : 0) > ($1.isCritical ? 1 : 0) }.first
        let reportBottleneck = overview.latestReport?.primaryBottleneckCode.trimmingCharacters(in: .whitespacesAndNewlines)
        let findingBottleneck = topFinding?.bottleneckCode.trimmingCharacters(in: .whitespacesAndNewlines)
        let verdict = overview.activeVerification?.verdict.trimmingCharacters(in: .whitespacesAndNewlines)

        return LocalHealthCardProjection(
            visible: true,
            kind: kind,
            capabilities: caps,
            sampleTurns: turns,
            minSampleTurns: minTurns,
            sampleProgress: progress,
            healthScore: min(100, max(0, overview.healthScore)),
            decodeTokSAvg: overview.currentMetrics.decodeTokSAvg ?? overview.latestReport?.metrics.decodeTokSAvg,
            ttftMsP50: overview.currentMetrics.ttftMsP50 ?? overview.latestReport?.metrics.ttftMsP50,
            windowDays: max(1, overview.samplingProgress.windowDays),
            actionableCount: active.count,
            topRuleId: topFinding?.ruleId,
            topBottleneckCode: (reportBottleneck?.isEmpty == false) ? reportBottleneck : ((findingBottleneck?.isEmpty == false) ? findingBottleneck : nil),
            rollbackSnapshotId: latestRollbackSnapshot(overview)?.snapshotId,
            verificationVerdict: (verdict?.isEmpty == false) ? verdict : nil
        )
    }

    public static func projectSimpleSheet(
        overview: LocalHealthOverviewDTO,
        computerOnline: Bool
    ) -> LocalHealthSimpleSheetProjection {
        let kind = resolveCardKind(overview)
        let caps = assessCapabilities(overview, computerOnline: computerOnline)
        let ranked = activeFindings(overview).sorted { a, b in
            if a.isCritical != b.isCritical { return a.isCritical && !b.isCritical }
            if a.canApplyDirectly != b.canApplyDirectly { return a.canApplyDirectly && !b.canApplyDirectly }
            return false
        }
        let topCards = ranked.prefix(2).map { finding in
            LocalHealthSimpleActionCard(
                findingId: finding.findingId,
                ruleId: finding.ruleId,
                impactCategory: finding.impactCategory,
                writable: finding.canApplyDirectly && caps.canApplyTuning,
                requiresReload: finding.requiresReload,
                estimatedReloadSec: finding.estimatedReloadSec,
                manualCommands: finding.manualCommands
            )
        }
        let topRule = ranked.first?.ruleId ?? ""
        let topCategory = ranked.first?.impactCategory.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let memoryRules: Set<String> = [
            LocalHealthRuleCode.r01OomStepdown,
            LocalHealthRuleCode.r02ExternalVramContention,
            LocalHealthRuleCode.r04KvCacheThrash,
            LocalHealthRuleCode.r08TtlTooLongMemPressure,
        ]
        let stabilityRules: Set<String> = [
            LocalHealthRuleCode.r10OmlxStallOrErrorSpike,
            LocalHealthRuleCode.r11ThermalThrottleSustained,
        ]
        let summaryKind: LocalHealthSimpleSummaryKind = {
            if kind == .regressed { return .regressed }
            if kind == .collecting { return .collecting }
            if kind == .healthy { return .healthy }
            if memoryRules.contains(topRule) || topCategory == "memory" { return .memoryTight }
            if topRule == LocalHealthRuleCode.r12HeadroomUpgradeOpportunity || topCategory == "quality_upgrade" {
                return .qualityUpgrade
            }
            if stabilityRules.contains(topRule) || topCategory == "stability" || topCategory == "reliability" {
                return .stabilityIssue
            }
            return .speedSlow
        }()
        let verdict = overview.activeVerification?.verdict.trimmingCharacters(in: .whitespacesAndNewlines)

        return LocalHealthSimpleSheetProjection(
            summaryKind: summaryKind,
            cardKind: kind,
            actionCards: topCards,
            rollbackSnapshotId: latestRollbackSnapshot(overview)?.snapshotId,
            verificationVerdict: (verdict?.isEmpty == false) ? verdict : nil,
            canMutate: caps.canApplyTuning,
            gateReason: caps.gateReason,
            sampleTurns: max(0, overview.samplingProgress.validTurns),
            minSampleTurns: max(1, overview.samplingProgress.minSampleTurns)
        )
    }

    public static func formatTokPerSec(_ value: Double?) -> String {
        guard let value, value > 0 else { return "--" }
        return String(format: "%.1f tok/s", locale: posix, value)
    }

    public static func formatTtftSeconds(_ ms: Double?) -> String {
        guard let ms, ms >= 0 else { return "--" }
        return String(format: "%.2fs", locale: posix, ms / 1000.0)
    }

    public static func formatDeltaPercent(_ deltaPct: Double) -> String {
        let sign: String = deltaPct > 0.05 ? "+" : (deltaPct < -0.05 ? "-" : "")
        return String(format: "%@%.1f%%", locale: posix, sign, abs(deltaPct))
    }

    private static let singularUnitMap: [String: String] = [
        "slots": "slot",
        "reqs": "req",
        "turns": "turn",
        "tokens": "token",
        "hours": "hour",
        "days": "day",
        "seconds": "second",
        "minutes": "minute",
    ]

    public static func formatDiffValueWithUnit(_ value: String, unit: String?) -> String {
        let trimmedValue = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedUnit = (unit ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedUnit.isEmpty { return trimmedValue }
        let resolvedUnit: String = {
            if let num = Double(trimmedValue), abs(num) == 1.0 {
                return singularUnitMap[trimmedUnit.lowercased()] ?? trimmedUnit
            }
            return trimmedUnit
        }()
        return resolvedUnit == "%" ? "\(trimmedValue)%" : "\(trimmedValue) \(resolvedUnit)"
    }

    public static func formatMetricValue(_ value: Double, unit: String) -> String {
        let trimmedUnit = unit.trimmingCharacters(in: .whitespacesAndNewlines)
        let isWhole = abs(value - Double(Int64(value))) < 1e-6
        let numStr = (trimmedUnit.lowercased() == "count" || isWhole)
            ? "\(Int64(value))"
            : String(format: "%.1f", locale: posix, value)
        switch trimmedUnit.lowercased() {
        case "", "count": return numStr
        case "%": return "\(numStr)%"
        default: return "\(numStr) \(trimmedUnit)"
        }
    }

    public static func interpolateTemplate(_ template: String, params: [String: JSONValue]) -> String {
        guard !params.isEmpty, template.contains("{") else { return template }
        var out = template
        for (key, value) in params {
            out = out.replacingOccurrences(of: "{\(key)}", with: formatHealthParam(value))
        }
        return out
    }

    public static func formatHealthParam(_ value: JSONValue) -> String {
        switch value {
        case .string(let s): return s
        case .integer(let i): return "\(i)"
        case .number(let d):
            let asInt = Int64(d)
            return d == Double(asInt)
                ? "\(asInt)"
                : String(format: "%.1f", locale: posix, d)
        case .bool(let b): return b ? "true" : "false"
        case .null: return ""
        default: return ""
        }
    }
}
