import Foundation
import LingerCoreBridge

// MARK: - Constants & Canonical 14+1 Decision Kinds (1:1 with Android DecisionCards.kt)

public enum DecisionCardConstants {
    public static let maxCliActionDiffDisplay = 50
    public static let maxCliActionRationaleScalars = 240
    public static let maxCliActionSummaryScalars = 240
    public static let maxCliActionCodeScalars = 96
    public static let maxCliActionDomainScalars = 48
    public static let cliActionWarnWindowSeconds: TimeInterval = 10 * 60
    public static let cliActionUrgentWindowSeconds: TimeInterval = 2 * 60
    public static let maxOutboundEditedBodyChars = 20_000
    public static let answerReceiptCollapseThreshold = 3
}

/// All 14 TeamHub decision card kinds plus fail-closed `unknown`.
public enum DecisionKind: String, CaseIterable, Sendable, Equatable, Hashable {
    case runtimePermission = "runtime_permission"
    case connectorWrite = "connector_write"
    case question = "question"
    case agentChange = "agent_change"
    case roomCreation = "room_creation"
    case connectionAuth = "connection_auth"
    case providerKey = "provider_key"
    case searchKey = "search_key"
    case browserConnection = "browser_connection"
    case computerPermission = "computer_permission"
    case profileSetupApps = "profile_setup_apps"
    case profileSetupSources = "profile_setup_sources"
    case externalAccessRequest = "external_access_request"
    case cliActionConfirmation = "cli_action_confirmation"
    case unknown = "unknown"

    public static var officialKinds: [DecisionKind] {
        allCases.filter { $0 != .unknown }
    }

    public static func fromWire(_ raw: String) -> DecisionKind {
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return officialKinds.first { $0.rawValue == normalized } ?? .unknown
    }

    public var labelKey: String {
        switch self {
        case .runtimePermission: return "decisions_kind_runtime_permission"
        case .connectorWrite: return "decisions_kind_connector_write"
        case .question: return "decisions_kind_question"
        case .agentChange: return "decisions_kind_agent_change"
        case .roomCreation: return "decisions_kind_room_creation"
        case .connectionAuth: return "decisions_kind_connection_auth"
        case .providerKey: return "decisions_kind_provider_key"
        case .searchKey: return "decisions_kind_search_key"
        case .browserConnection: return "decisions_kind_browser_connection"
        case .computerPermission: return "decisions_kind_computer_permission"
        case .profileSetupApps: return "decisions_kind_profile_setup_apps"
        case .profileSetupSources: return "decisions_kind_profile_setup_sources"
        case .externalAccessRequest: return "decisions_kind_external_access_request"
        case .cliActionConfirmation: return "decisions_kind_cli_action_confirmation"
        case .unknown: return "decisions_kind_unknown"
        }
    }
}

/// Decision verbs accepted by TeamHub `POST /v0/decisions/:id`.
public enum DecisionVerb {
    public static let approve = "approve"
    public static let deny = "deny"
    public static let submit = "submit"
    public static let connected = "connected"
    public static let done = "done"
    public static let skipped = "skipped"
}

public enum ExpiryUrgency: Equatable, Sendable {
    case neutral
    case warning
    case danger
}

public struct ExpiryCountdown: Equatable, Sendable {
    public let minutesRemaining: Int
    public let underOneMinute: Bool
    public let urgency: ExpiryUrgency

    public init(minutesRemaining: Int, underOneMinute: Bool, urgency: ExpiryUrgency) {
        self.minutesRemaining = minutesRemaining
        self.underOneMinute = underOneMinute
        self.urgency = urgency
    }
}

// MARK: - Sub-Models for All 14 Decision Card Kinds

public struct RuntimePermissionPageModel: Equatable, Sendable {
    public let url: String
    public let title: String?
    public let targetName: String?
    public let targetRole: String?

    public init(url: String = "", title: String? = nil, targetName: String? = nil, targetRole: String? = nil) {
        self.url = url
        self.title = title
        self.targetName = targetName
        self.targetRole = targetRole
    }
}

public struct RuntimePermissionScreenshotModel: Equatable, Sendable {
    public let url: String
    public let width: Int
    public let height: Int

    public init(url: String = "", width: Int = 0, height: Int = 0) {
        self.url = url
        self.width = width
        self.height = height
    }
}

public struct RuntimePermissionScriptModel: Equatable, Sendable {
    public let path: String
    public let body: String
    public let sha256: String?

    public init(path: String = "", body: String = "", sha256: String? = nil) {
        self.path = path
        self.body = body
        self.sha256 = sha256
    }
}

public struct RuntimePermissionComputerAppModel: Equatable, Sendable {
    public let bundleId: String
    public let appName: String
    public let computerId: String
    public let canRemember: Bool

    public init(bundleId: String = "", appName: String = "", computerId: String = "", canRemember: Bool = false) {
        self.bundleId = bundleId
        self.appName = appName
        self.computerId = computerId
        self.canRemember = canRemember
    }
}

public struct ConnectorConfirmationFieldModel: Equatable, Sendable, Identifiable {
    public var id: String { "\(label):\(value)" }
    public let label: String
    public let value: String

    public init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

public struct ConnectorConfirmationMessageModel: Equatable, Sendable {
    public let format: String
    public let to: [String]
    public let cc: [String]
    public let bcc: [String]
    public let subject: String?
    public let destination: String?
    public let body: String
    public let attachments: [String]

    public init(
        format: String = "",
        to: [String] = [],
        cc: [String] = [],
        bcc: [String] = [],
        subject: String? = nil,
        destination: String? = nil,
        body: String = "",
        attachments: [String] = []
    ) {
        self.format = format
        self.to = to
        self.cc = cc
        self.bcc = bcc
        self.subject = subject
        self.destination = destination
        self.body = body
        self.attachments = attachments
    }
}

public struct DecisionQuestionOptionModel: Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String

    public init(id: String, label: String) {
        self.id = id
        self.label = label
    }
}

public struct DecisionQuestionModel: Equatable, Sendable, Identifiable {
    public let id: String
    public let prompt: String
    public let input: String
    public let options: [DecisionQuestionOptionModel]

    public var isMultiSelect: Bool {
        let lower = input.lowercased()
        return lower.contains("multi") || lower.contains("check")
    }

    public init(id: String, prompt: String, input: String = "", options: [DecisionQuestionOptionModel] = []) {
        self.id = id
        self.prompt = prompt
        self.input = input
        self.options = options
    }
}

public struct AgentChangeDiffModel: Equatable, Sendable, Identifiable {
    public var id: String { "\(field):\(after)" }
    public let field: String
    public let before: String?
    public let after: String

    public init(field: String, before: String?, after: String) {
        self.field = field
        self.before = before
        self.after = after
    }
}

public struct CliActionDiffItemModel: Equatable, Sendable, Identifiable {
    public var id: String { "\(rawField):\(before):\(after)" }
    public let rawField: String
    public let before: String
    public let after: String

    public init(rawField: String, before: String, after: String) {
        self.rawField = rawField
        self.before = before
        self.after = after
    }
}

// MARK: - Tier C CLI Action Catalog (13 Canonical Codes + 2 Aliases)

public struct CliActionCatalogEntry: Equatable, Sendable {
    public let canonicalCode: String
    public let defaultCritical: Bool
    public let securityDowngrade: Bool
    public let irreversible: Bool

    public init(
        canonicalCode: String,
        defaultCritical: Bool = false,
        securityDowngrade: Bool = false,
        irreversible: Bool = false
    ) {
        self.canonicalCode = canonicalCode
        self.defaultCritical = defaultCritical
        self.securityDowngrade = securityDowngrade
        self.irreversible = irreversible
    }
}

public enum CliActionCatalog {
    public static let entries: [String: CliActionCatalogEntry] = [
        "privacy.policy.downgrade": CliActionCatalogEntry(
            canonicalCode: "privacy.policy.downgrade",
            defaultCritical: true,
            securityDowngrade: true
        ),
        "privacy.glossary.remove_or_clear": CliActionCatalogEntry(
            canonicalCode: "privacy.glossary.remove_or_clear",
            defaultCritical: true,
            securityDowngrade: true,
            irreversible: true
        ),
        "privacy.vault.clear": CliActionCatalogEntry(
            canonicalCode: "privacy.vault.clear",
            defaultCritical: true,
            irreversible: true
        ),
        "models.download": CliActionCatalogEntry(canonicalCode: "models.download"),
        "models.remove": CliActionCatalogEntry(
            canonicalCode: "models.remove",
            defaultCritical: true,
            irreversible: true
        ),
        "models.load.force_memory": CliActionCatalogEntry(
            canonicalCode: "models.load.force_memory",
            defaultCritical: true
        ),
        "models.kit.apply": CliActionCatalogEntry(canonicalCode: "models.kit.apply"),
        "models.source.switch": CliActionCatalogEntry(
            canonicalCode: "models.source.switch",
            defaultCritical: true,
            securityDowngrade: true
        ),
        "models.magpie.takeover": CliActionCatalogEntry(
            canonicalCode: "models.magpie.takeover",
            defaultCritical: true
        ),
        "models.magpie.restore": CliActionCatalogEntry(canonicalCode: "models.magpie.restore"),
        "widgets.desktop_pin": CliActionCatalogEntry(
            canonicalCode: "widgets.desktop_pin",
            defaultCritical: true
        ),
        "room.archive": CliActionCatalogEntry(canonicalCode: "room.archive"),
        "prefs.security.change": CliActionCatalogEntry(
            canonicalCode: "prefs.security.change",
            defaultCritical: true,
            securityDowngrade: true
        ),
    ]

    public static func normalizeCode(_ raw: String) -> String {
        let cleaned = sanitizeCodeString(raw)
        switch cleaned {
        case "privacy.mode.downgrade": return "privacy.policy.downgrade"
        case "privacy.vault.purge": return "privacy.vault.clear"
        default: return cleaned
        }
    }

    public static func lookup(_ raw: String) -> CliActionCatalogEntry? {
        entries[normalizeCode(raw)]
    }

    private static func sanitizeCodeString(_ raw: String) -> String {
        var scalars: [UnicodeScalar] = []
        scalars.reserveCapacity(raw.unicodeScalars.count)
        for s in raw.unicodeScalars where !isUnsafeCliActionScalar(s.value) {
            scalars.append(s)
        }
        let cleaned = String(String.UnicodeScalarView(scalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        return truncateScalars(cleaned, maxScalars: DecisionCardConstants.maxCliActionCodeScalars, ellipsis: false)
    }
}

// MARK: - Sealed Per-Kind Decoded Payloads

public struct RuntimePermissionPayload: Equatable, Sendable {
    public let kind: String
    public let tool: String
    public let title: String
    public let rationale: String
    public let input: String
    public let cwd: String?
    public let patch: String?
    public let page: RuntimePermissionPageModel?
    public let screenshot: RuntimePermissionScreenshotModel?
    public let script: RuntimePermissionScriptModel?
    public let computerApp: RuntimePermissionComputerAppModel?

    public init(
        kind: String = "",
        tool: String = "",
        title: String = "",
        rationale: String = "",
        input: String = "",
        cwd: String? = nil,
        patch: String? = nil,
        page: RuntimePermissionPageModel? = nil,
        screenshot: RuntimePermissionScreenshotModel? = nil,
        script: RuntimePermissionScriptModel? = nil,
        computerApp: RuntimePermissionComputerAppModel? = nil
    ) {
        self.kind = kind
        self.tool = tool
        self.title = title
        self.rationale = rationale
        self.input = input
        self.cwd = cwd
        self.patch = patch
        self.page = page
        self.screenshot = screenshot
        self.script = script
        self.computerApp = computerApp
    }

    public var hasExpandableDetails: Bool {
        if let patch, !patch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        if let script, (!script.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !script.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) { return true }
        if !rationale.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        let trimmedInput = input.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmedInput.isEmpty && (trimmedInput.contains("\n") || trimmedInput.count > 48)
    }

    public var everydayDetails: EverydayRuntimePermissionDetails {
        let trimmedTool = tool.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedInput = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedPatch = patch?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let trimmedRationale = rationale.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasScript = script.map {
            !$0.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !$0.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        } ?? false
        return EverydayRuntimePermissionDetails(
            tool: trimmedTool,
            input: trimmedInput,
            cwd: trimmedCwd,
            patch: trimmedPatch,
            rationale: trimmedRationale,
            hasScript: hasScript
        )
    }
}

public struct EverydayRuntimePermissionDetails: Equatable, Sendable {
    public let tool: String
    public let input: String
    public let cwd: String
    public let patch: String
    public let rationale: String
    public let hasScript: Bool

    public var hasTechnicalDetails: Bool {
        !tool.isEmpty || !input.isEmpty || !cwd.isEmpty || !patch.isEmpty || hasScript || !rationale.isEmpty
    }

    public var hasCommandOrCwdBox: Bool {
        !input.isEmpty || !cwd.isEmpty
    }

    public var isFileChangeSummary: Bool {
        !patch.isEmpty
    }
}

public struct ConnectorWritePayload: Equatable, Sendable {
    public let kind: String
    public let app: String
    public let account: String
    public let tool: String
    public let title: String
    public let input: String
    public let canRemember: Bool
    public let fields: [ConnectorConfirmationFieldModel]
    public let message: ConnectorConfirmationMessageModel?
    public let editableBody: Bool
    public let sources: [String]

    public var isOutboundMessage: Bool {
        kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "message"
    }

    public var isEmailChannel: Bool {
        let lowerApp = app.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowerApp.contains("mail") || lowerApp.contains("outlook") || lowerApp.contains("imap") || lowerApp.contains("smtp") {
            return true
        }
        guard let msg = message else { return false }
        let hasDest = !(msg.destination?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        return !hasDest && (!msg.to.isEmpty || !msg.cc.isEmpty || !msg.bcc.isEmpty || !(msg.subject?.isEmpty ?? true))
    }

    public var hasRecipient: Bool {
        guard let msg = message else { return false }
        let nonBlankDest = !(msg.destination?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let hasTo = msg.to.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let hasCc = msg.cc.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        let hasBcc = msg.bcc.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return nonBlankDest || hasTo || hasCc || hasBcc
    }
}

public struct QuestionPayload: Equatable, Sendable {
    public let questions: [DecisionQuestionModel]
}

public struct AgentChangePayload: Equatable, Sendable {
    public let action: String
    public let agentName: String
    public let targetActorId: String?
    public let changes: [AgentChangeDiffModel]
}

public struct RoomCreationPayload: Equatable, Sendable {
    public let name: String
    public let description: String?
    public let memberIds: [String]
    public let originRoomId: String
    public let createdRoomId: String?
    public var requiresDenyReason: Bool { true }
}

public struct ConnectionAuthPayload: Equatable, Sendable {
    public let appKey: String
    public let account: String?
    public let connectionId: String?
}

public struct ProviderKeyPayload: Equatable, Sendable {
    public let appKey: String?
}

public struct SearchKeyPayload: Equatable, Sendable {
    public let backend: String
    public let origin: String
    public let reason: String
}

public struct BrowserConnectionPayload: Equatable, Sendable {
    public let computerId: String
}

public struct ComputerPermissionPayload: Equatable, Sendable {
    public let computerId: String
    public let subject: String
    public let permissions: [String]
    public let reason: String?
    public let legacyCommand: String?
    public let legacyCwd: String?
    public let legacyDiff: String?
}

public struct ProfileSetupAppsPayload: Equatable, Sendable {
    public let apps: [String]
    public let moreApps: [String]
}

public struct ProfileSetupSourcesPayload: Equatable, Sendable {
    public let apps: [String]
    public let moreApps: [String]
}

public struct ExternalAccessRequestPayload: Equatable, Sendable {
    public let prompt: String
    public let agentActorId: String
    public let agentDisplayName: String
    public let provider: String
    public let workspaceId: String
    public let workspaceName: String
    public let externalUserId: String
    public let externalDisplayName: String
    public let channelId: String
    public let threadId: String
    public let externalUrl: String
    public let messagePreview: String

    public var workspaceDisplay: String {
        if !workspaceName.isEmpty && workspaceName != workspaceId && !workspaceId.isEmpty {
            return "\(workspaceName) (\(workspaceId))"
        }
        return workspaceName.isEmpty ? workspaceId : workspaceName
    }

    public var requesterDisplay: String {
        if externalDisplayName.isEmpty { return externalUserId }
        if !externalUserId.isEmpty && externalUserId != externalDisplayName {
            return "\(externalDisplayName) (\(externalUserId))"
        }
        return externalDisplayName
    }

    public var threadDisplay: String {
        [channelId, threadId].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

public struct CliActionConfirmationPayload: Equatable, Sendable {
    public let parseValid: Bool
    public let actionCode: String
    public let canonicalActionCode: String
    public let isKnownAction: Bool
    public let domain: String
    public let actionDigest: String
    public let riskLevel: String
    public let critical: Bool
    public let requiresTwoStep: Bool
    public let securityDowngrade: Bool
    public let irreversible: Bool
    public let targetSummary: String
    public let commandPreview: String
    public let frozenDiff: [CliActionDiffItemModel]
    public let agentRationale: String
    public let canRemember: Bool
}

public struct UnknownDecisionPayload: Equatable, Sendable {
    public let rawKind: String
    public let malformedReason: String?
}

public enum DecisionCardPayload: Equatable, Sendable {
    case runtimePermission(RuntimePermissionPayload)
    case connectorWrite(ConnectorWritePayload)
    case question(QuestionPayload)
    case agentChange(AgentChangePayload)
    case roomCreation(RoomCreationPayload)
    case connectionAuth(ConnectionAuthPayload)
    case providerKey(ProviderKeyPayload)
    case searchKey(SearchKeyPayload)
    case browserConnection(BrowserConnectionPayload)
    case computerPermission(ComputerPermissionPayload)
    case profileSetupApps(ProfileSetupAppsPayload)
    case profileSetupSources(ProfileSetupSourcesPayload)
    case externalAccessRequest(ExternalAccessRequestPayload)
    case cliActionConfirmation(CliActionConfirmationPayload)
    case unknown(UnknownDecisionPayload)
}

// MARK: - Strict Outbound Recipient Validator (PR #1802 Parity + Format Validation)

public enum OutboundRecipientValidationResult: Equatable, Sendable {
    case valid
    case unauthorizedActor
    case staleDigest
    case missingRecipients
    case invalidRecipientFormat([String])

    public var isValid: Bool {
        if case .valid = self { return true }
        return false
    }
}

public enum OutboundRecipientValidator {
    /// Splits a comma/semicolon/newline-delimited recipient string into clean trimmed entries.
    public static func parseRecipientList(_ raw: String) -> [String] {
        raw
            .replacingOccurrences(of: "，", with: ",")
            .replacingOccurrences(of: "；", with: ";")
            .components(separatedBy: CharacterSet(charactersIn: ",;\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    /// Validates a single email recipient address (supports `addr@domain.tld`, `Name <addr@domain.tld>`,
    /// and RFC 2606 `.invalid` test domains; rejects control chars, whitespace inside address, missing domain/local).
    public static func isValidEmailAddress(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 254 else { return false }
        for scalar in trimmed.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F { return false }
        }
        let addr: String
        if let lt = trimmed.lastIndex(of: "<"),
           let gt = trimmed.lastIndex(of: ">"),
           lt < gt,
           trimmed.index(after: gt) == trimmed.endIndex
        {
            addr = String(trimmed[trimmed.index(after: lt) ..< gt]).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            addr = trimmed
        }
        guard !addr.isEmpty, !addr.contains(where: \.isWhitespace) else { return false }
        let parts = addr.split(separator: "@", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return false }
        let local = String(parts[0])
        let domain = String(parts[1])
        guard !local.isEmpty, local.count <= 64,
              !local.hasPrefix("."), !local.hasSuffix("."), !local.contains("..")
        else { return false }
        guard !domain.isEmpty, domain.count <= 253,
              domain.contains("."),
              !domain.hasPrefix("."), !domain.hasSuffix("."), !domain.contains("..")
        else { return false }
        let labels = domain.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2, let tld = labels.last, tld.count >= 2 else { return false }
        for label in labels {
            guard !label.isEmpty, !label.hasPrefix("-"), !label.hasSuffix("-") else { return false }
            for ch in label {
                guard ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-") else { return false }
            }
        }
        return true
    }

    /// Validates an outbound draft against actor ownership, digest integrity, and recipient rules:
    /// - Non-empty valid `To`, **CC-only**, **BCC-only**, or non-empty `destination` are all valid.
    /// - Empty across all recipient fields, malformed email address, wrong actor, or malformed digest are blocked.
    public static func validate(
        card: DecisionCardDTO,
        payload: ConnectorWritePayload,
        actorId: String,
        to: [String]? = nil,
        cc: [String]? = nil,
        bcc: [String]? = nil
    ) -> OutboundRecipientValidationResult {
        let cleanActor = actorId.trimmingCharacters(in: .whitespacesAndNewlines)
        let ownerId = card.decisionOwner.id.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanActor.isEmpty || ownerId.isEmpty || cleanActor != ownerId {
            return .unauthorizedActor
        }
        if card.payloadDigest != nil && !card.hasValidPayloadDigest {
            return .staleDigest
        }
        let msg = payload.message
        let effTo = (to ?? msg?.to ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let effCc = (cc ?? msg?.cc ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let effBcc = (bcc ?? msg?.bcc ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let effDest = msg?.destination?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if effDest.isEmpty && effTo.isEmpty && effCc.isEmpty && effBcc.isEmpty {
            return .missingRecipients
        }

        // Validate email format for all To/CC/BCC entries when this is an email channel or any email list is populated.
        let emailEntries = effTo + effCc + effBcc
        if !emailEntries.isEmpty && (payload.isEmailChannel || effDest.isEmpty) {
            let invalid = emailEntries.filter { !isValidEmailAddress($0) }
            if !invalid.isEmpty {
                return .invalidRecipientFormat(invalid)
            }
        }
        return .valid
    }
}

// MARK: - Decoded Decision Card & Fail-Closed Gates

public struct DecodedDecisionCard: Equatable, Sendable {
    public let raw: DecisionCardDTO
    public let kind: DecisionKind
    public let payload: DecisionCardPayload
    public let renderable: Bool
    public let expiresAtDate: Date?
    public let hasMalformedExpiresAt: Bool

    public init(
        raw: DecisionCardDTO,
        kind: DecisionKind,
        payload: DecisionCardPayload,
        renderable: Bool,
        expiresAtDate: Date?,
        hasMalformedExpiresAt: Bool = false
    ) {
        self.raw = raw
        self.kind = kind
        self.payload = payload
        self.renderable = renderable
        self.expiresAtDate = expiresAtDate
        self.hasMalformedExpiresAt = hasMalformedExpiresAt
    }

    public func effectiveStatus(now: Date = Date()) -> String {
        if isPendingDecisionStatus(raw.status) {
            if kind == .cliActionConfirmation && hasMalformedExpiresAt {
                return "expired"
            }
            if let exp = expiresAtDate, now >= exp {
                return "expired"
            }
        }
        return raw.status
    }

    public func isPending(now: Date = Date()) -> Bool {
        isPendingDecisionStatus(effectiveStatus(now: now))
    }

    public func isExpired(now: Date = Date()) -> Bool {
        effectiveStatus(now: now).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "expired"
    }

    public func isExpiredByClock(now: Date = Date()) -> Bool {
        isPendingDecisionStatus(raw.status) && !isPending(now: now)
    }

    public func canDecideOwner(currentActorId: String) -> Bool {
        if kind == .cliActionConfirmation {
            let cur = currentActorId.trimmingCharacters(in: .whitespacesAndNewlines)
            let owner = raw.decisionOwner.id.trimmingCharacters(in: .whitespacesAndNewlines)
            return !cur.isEmpty && !owner.isEmpty && cur == owner
        }
        if case .connectorWrite(let cw) = payload, cw.isOutboundMessage {
            let cur = currentActorId.trimmingCharacters(in: .whitespacesAndNewlines)
            let owner = raw.decisionOwner.id.trimmingCharacters(in: .whitespacesAndNewlines)
            return !cur.isEmpty && !owner.isEmpty && cur == owner
        }
        return true
    }

    public func canApprove(currentActorId: String, now: Date = Date()) -> Bool {
        renderable && isPending(now: now) && canDecideOwner(currentActorId: currentActorId)
    }

    public func canDeny(currentActorId: String, now: Date = Date()) -> Bool {
        isPending(now: now) && canDecideOwner(currentActorId: currentActorId)
    }

    public var requiresTwoStepApprove: Bool {
        if case .cliActionConfirmation(let cli) = payload {
            return cli.requiresTwoStep
        }
        return false
    }

    public func expiryCountdown(now: Date = Date()) -> ExpiryCountdown? {
        guard let exp = expiresAtDate, now < exp else { return nil }
        let remSec = max(0, exp.timeIntervalSince(now))
        if remSec < 60 {
            return ExpiryCountdown(minutesRemaining: 1, underOneMinute: true, urgency: .danger)
        }
        let mins = max(1, Int(ceil(remSec / 60.0)))
        if remSec <= DecisionCardConstants.cliActionUrgentWindowSeconds {
            return ExpiryCountdown(minutesRemaining: mins, underOneMinute: false, urgency: .danger)
        }
        if remSec <= DecisionCardConstants.cliActionWarnWindowSeconds {
            return ExpiryCountdown(minutesRemaining: mins, underOneMinute: false, urgency: .warning)
        }
        return ExpiryCountdown(minutesRemaining: mins, underOneMinute: false, urgency: .neutral)
    }

    public func nextExpirationTickDelaySeconds(now: Date = Date()) -> TimeInterval? {
        guard isPending(now: now), let exp = expiresAtDate, now < exp else { return nil }
        let rem = exp.timeIntervalSince(now)
        if rem <= 60 { return max(0.05, rem) }
        let warnSec = DecisionCardConstants.cliActionWarnWindowSeconds
        if rem <= warnSec {
            let remMs = Int64(rem * 1000)
            let prevMinMs = ((remMs - 1) / 60_000) * 60_000
            return max(0.05, Double(remMs - prevMinMs) / 1000.0)
        }
        return max(0.05, rem - warnSec)
    }

    public func safeRequesterDisplayName(fallback: String = "") -> String {
        let name = raw.requester?.displayName ?? ""
        if kind == .cliActionConfirmation {
            let primary = sanitizeCliActionSingleLine(name, maxScalars: 80)
            if !primary.isEmpty { return primary }
            return sanitizeCliActionSingleLine(fallback, maxScalars: 80)
        }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? fallback : trimmed
    }

    public func safeNonCliSummary(preferCommand: Bool = false) -> String? {
        if kind == .cliActionConfirmation { return nil }
        if preferCommand, let cmd = raw.extractedCommand(), !cmd.isEmpty {
            return cmd
        }
        if !raw.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return raw.title
        }
        return raw.intent ?? ""
    }
}

// MARK: - Decision Submission & CoreBridge Wire Serialization

public enum DecisionAnswerSubmission: Equatable, Sendable {
    case single(String)
    case multi([String])
}

public struct DecisionSubmission: Equatable, Sendable {
    public let decision: String
    public let expectedVersion: Int64
    public let comment: String?
    public let connectionId: String?
    public let remember: Bool
    public let approvalScope: String?
    public let answers: [String: DecisionAnswerSubmission]
    public let links: [String]
    public let editedBody: String?
    public let editedTo: [String]?
    public let editedCc: [String]?
    public let editedBcc: [String]?
    public let expectedDigest: String?
    public let outbound: Bool

    public init(
        decision: String,
        expectedVersion: Int64,
        comment: String? = nil,
        connectionId: String? = nil,
        remember: Bool = false,
        approvalScope: String? = nil,
        answers: [String: DecisionAnswerSubmission] = [:],
        links: [String] = [],
        editedBody: String? = nil,
        editedTo: [String]? = nil,
        editedCc: [String]? = nil,
        editedBcc: [String]? = nil,
        expectedDigest: String? = nil,
        outbound: Bool = false
    ) {
        self.decision = decision
        self.expectedVersion = expectedVersion
        self.comment = comment
        self.connectionId = connectionId
        self.remember = remember
        self.approvalScope = approvalScope
        self.answers = answers
        self.links = links
        self.editedBody = editedBody
        self.editedTo = editedTo
        self.editedCc = editedCc
        self.editedBcc = editedBcc
        self.expectedDigest = expectedDigest
        self.outbound = outbound
    }

    /// Enforces fail-closed gates before any submission is dispatched to CoreBridge.
    /// Returns `nil` if the action is forbidden (expired, wrong owner, empty/invalid recipients,
    /// malformed digest, edited body invalid, or unrenderable approve).
    public func sanitizedFor(
        decoded: DecodedDecisionCard,
        currentActorId: String,
        now: Date = Date()
    ) -> DecisionSubmission? {
        if decoded.isExpired(now: now) { return nil }
        let verb = decision.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !verb.isEmpty else { return nil }
        let isDenyVerb = verb == DecisionVerb.deny || verb == DecisionVerb.skipped
        if !isDenyVerb && !decoded.canApprove(currentActorId: currentActorId, now: now) {
            return nil
        }
        if isDenyVerb && !decoded.canDeny(currentActorId: currentActorId, now: now) {
            return nil
        }

        if case .connectorWrite(let connector) = decoded.payload, connector.isOutboundMessage {
            let card = decoded.raw
            guard expectedVersion == card.version,
                  card.version > 0,
                  !currentActorId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  currentActorId == card.decisionOwner.id,
                  !card.decisionId.isEmpty
            else { return nil }
            guard verb == DecisionVerb.approve || verb == DecisionVerb.deny else { return nil }
            if let expectedDigest, expectedDigest != card.payloadDigest { return nil }
            if !isDenyVerb {
                let recipientResult = OutboundRecipientValidator.validate(
                    card: card,
                    payload: connector,
                    actorId: currentActorId,
                    to: editedTo,
                    cc: editedCc,
                    bcc: editedBcc
                )
                guard recipientResult.isValid else { return nil }
            }
            if let editedBody {
                let hasNul = editedBody.unicodeScalars.contains { $0.value == 0 }
                if isDenyVerb || remember || !connector.editableBody || !card.hasValidPayloadDigest ||
                    editedBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                    editedBody.count > DecisionCardConstants.maxOutboundEditedBodyChars || hasNul
                {
                    return nil
                }
            }
            if isDenyVerb && (editedTo != nil || editedCc != nil || editedBcc != nil) {
                return nil
            }
            return DecisionSubmission(
                decision: verb,
                expectedVersion: expectedVersion,
                comment: comment,
                connectionId: connectionId,
                remember: isDenyVerb ? false : remember,
                approvalScope: approvalScope,
                answers: answers,
                links: links,
                editedBody: isDenyVerb ? nil : editedBody,
                editedTo: isDenyVerb ? nil : editedTo,
                editedCc: isDenyVerb ? nil : editedCc,
                editedBcc: isDenyVerb ? nil : editedBcc,
                expectedDigest: card.hasValidPayloadDigest ? card.payloadDigest : nil,
                outbound: true
            )
        }

        if outbound || editedBody != nil || expectedDigest != nil || editedTo != nil || editedCc != nil || editedBcc != nil {
            return nil
        }

        if decoded.kind == .cliActionConfirmation {
            guard verb == DecisionVerb.approve || verb == DecisionVerb.deny else { return nil }
            return DecisionSubmission(
                decision: verb,
                expectedVersion: expectedVersion,
                comment: comment,
                connectionId: nil,
                remember: false,
                approvalScope: nil
            )
        }

        if decoded.kind == .connectionAuth && verb == DecisionVerb.approve {
            guard let cid = connectionId?.trimmingCharacters(in: .whitespacesAndNewlines), !cid.isEmpty else {
                return nil
            }
        }

        if decoded.kind == .roomCreation && verb == DecisionVerb.deny {
            guard let c = comment?.trimmingCharacters(in: .whitespacesAndNewlines), !c.isEmpty else {
                return nil
            }
        }

        return DecisionSubmission(
            decision: verb,
            expectedVersion: expectedVersion,
            comment: comment,
            connectionId: connectionId,
            remember: remember,
            approvalScope: approvalScope,
            answers: answers,
            links: links
        )
    }

    public func toCoreBridgePayload(roomId: String, decisionId: String) -> JSONValue {
        var req: [String: JSONValue] = [
            "decision": .string(decision),
            "expected_version": .integer(expectedVersion),
        ]
        if let expectedDigest, !expectedDigest.isEmpty {
            req["expected_payload_digest"] = .string(expectedDigest)
        }
        if let editedBody {
            req["edited_body"] = .string(editedBody)
        }
        if let editedTo {
            req["edited_to"] = .array(editedTo.map { .string($0) })
        }
        if let editedCc {
            req["edited_cc"] = .array(editedCc.map { .string($0) })
        }
        if let editedBcc {
            req["edited_bcc"] = .array(editedBcc.map { .string($0) })
        }
        if let comment {
            let trimmed = comment.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                req["comment"] = .string(trimmed)
            }
        }
        if let connectionId {
            let trimmed = connectionId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                req["connection_id"] = .string(trimmed)
            }
        }
        if remember {
            req["remember"] = .bool(true)
        }
        if let approvalScope {
            let trimmed = approvalScope.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                req["approval_scope"] = .string(trimmed)
            }
        }
        if !answers.isEmpty {
            var ansObj: [String: JSONValue] = [:]
            for (qId, ans) in answers {
                switch ans {
                case .single(let val):
                    ansObj[qId] = .string(val)
                case .multi(let vals):
                    var seen: Set<String> = []
                    let unique = vals.filter { seen.insert($0).inserted }
                    ansObj[qId] = .array(unique.map { .string($0) })
                }
            }
            req["answers"] = .object(ansObj)
        }
        let cleanLinks = links.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        if !cleanLinks.isEmpty {
            req["links"] = .array(cleanLinks.map { .string($0) })
        }
        return .object([
            "room_id": .string(roomId),
            "decision_id": .string(decisionId),
            "decision": .string(decision),
            "request": .object(req),
        ])
    }
}

// MARK: - Outbound Delivery State Machine & No-Auto-Resend Guard (PR #1397 & #1802)

public enum OutboundDeliveryOutcome: String, Equatable, Sendable {
    case delivered
    case failed
    case cancelled
    case outcomeUnknown

    public static func from(status: String?) -> OutboundDeliveryOutcome {
        switch status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "succeeded":
            return .delivered
        case "failed":
            return .failed
        case "denied", "canceled", "cancelled", "expired":
            return .cancelled
        default:
            return .outcomeUnknown
        }
    }

    public var labelKey: String {
        switch self {
        case .delivered: return "graphite_draft_success"
        case .failed: return "graphite_draft_failed"
        case .cancelled: return "graphite_draft_cancelled"
        case .outcomeUnknown: return "graphite_draft_unknown"
        }
    }

    public var badgeKey: String {
        switch self {
        case .delivered: return "ios_draft_delivery_delivered_badge"
        case .failed: return "ios_draft_delivery_failed_badge"
        case .cancelled: return "ios_draft_delivery_cancelled_badge"
        case .outcomeUnknown: return "ios_draft_delivery_unknown_badge"
        }
    }

    public var blocksAutoResend: Bool {
        self == .outcomeUnknown || self == .delivered
    }
}

public extension ActionResponseDTO {
    /// Extracts the authoritative connector_write delivery status ONLY when the response is `ok`
    /// and carries a matching `(room_id, decision_id, kind == connector_write, card_type == decision_requested)` card.
    func connectorDeliveryStatus(roomId: String, decisionId: String) -> String? {
        guard ok, let messageVal = data?.objectValue?["message"],
              let msg = try? messageVal.decode(MessageDTO.self),
              msg.roomId == roomId,
              let card = msg.card,
              card.decisionId == decisionId,
              card.kind == "connector_write",
              card.cardType == "decision_requested"
        else {
            return nil
        }
        return card.status
    }
}

/// Single-flight outbound delivery attempt guard matching Android `OutboundAttempt`.
/// Prevents duplicate auto-resends when disconnected, outcome is unknown, or duplicate card
/// copies appear across Rooms / Chat / Live views.
public struct OutboundAttempt: Hashable, Sendable {
    public let scope: WorkIdentityScopeKey
    public let roomId: String
    public let decisionId: String
    public let version: Int64

    public init(scope: WorkIdentityScopeKey, roomId: String, decisionId: String, version: Int64) {
        self.scope = scope
        self.roomId = roomId
        self.decisionId = decisionId
        self.version = version
    }

    public func isValid(
        currentScope: WorkIdentityScopeKey,
        biometricLocked: Bool,
        online: Bool,
        isConnected: Bool,
        rooms: [RoomListItemDTO],
        activeRoomDetail: RoomDetailScopeDTO?,
        pendingDecisions: [PendingDecisionDTO],
        submission: DecisionSubmission
    ) -> Bool {
        guard scope.nativeCoreActive, !scope.demoMode, scope == currentScope,
              scope.hostId != nil, let tenantId = scope.tenantId,
              let actorId = scope.actorId, scope.accountId != nil,
              !biometricLocked, online, isConnected,
              submission.expectedVersion == version, submission.outbound
        else { return false }

        let matchingRooms = rooms.filter { $0.id == roomId }
        guard matchingRooms.count == 1, let room = matchingRooms.first,
              !room.isLeft, room.tenantId == tenantId
        else { return false }

        let activeCards: [DecisionCardDTO] = (activeRoomDetail?.roomId == roomId ? activeRoomDetail?.messages : nil)?
            .filter { $0.roomId == roomId && ($0.tenantId.isEmpty || $0.tenantId == tenantId) }
            .compactMap(\.card)
            .filter { $0.decisionId == decisionId } ?? []

        let liveCards: [DecisionCardDTO] = pendingDecisions
            .filter { $0.roomId == roomId && $0.card.decisionId == decisionId }
            .map(\.card)

        let allCards = activeCards + liveCards
        guard !allCards.isEmpty else { return false }
        return allCards.allSatisfy { card in
            card.payloadDigest == submission.expectedDigest
                && submission.sanitizedFor(decoded: card.decodeTyped(), currentActorId: actorId) == submission
        }
    }
}

/// Stateful single-flight tracker preventing automatic or duplicate resends once an outbound attempt starts.
public struct OutboundDeliveryTracker: Equatable, Sendable {
    public private(set) var attempted: Set<OutboundAttempt> = []
    public private(set) var outcomesByDecisionId: [String: OutboundDeliveryOutcome] = [:]

    public init() {}

    public mutating func beginAttempt(_ attempt: OutboundAttempt) -> Bool {
        attempted.insert(attempt).inserted
    }

    public mutating func cancelUnlaunchedAttempt(_ attempt: OutboundAttempt) {
        attempted.remove(attempt)
    }

    public mutating func recordOutcome(_ outcome: OutboundDeliveryOutcome, forDecisionId decisionId: String) {
        outcomesByDecisionId[decisionId] = outcome
    }

    public func isAttemptLocked(_ attempt: OutboundAttempt) -> Bool {
        attempted.contains(attempt)
    }

    public mutating func reset() {
        attempted.removeAll()
        outcomesByDecisionId.removeAll()
    }
}

// MARK: - Answered Decision Receipt (PR #1413 & #1802 Parity)

public struct AnswerReceiptOption: Equatable, Sendable, Identifiable {
    public let id: String
    public let label: String
    public let selected: Bool

    public init(id: String, label: String, selected: Bool) {
        self.id = id
        self.label = label
        self.selected = selected
    }
}

public struct AnswerLine: Equatable, Sendable, Identifiable {
    public var id: String { "\(questionId):\(prompt)" }
    public let questionId: String
    public let prompt: String
    public let isMultiSelect: Bool
    public let values: [String]
    public let allOptions: [AnswerReceiptOption]

    public init(
        questionId: String = "",
        prompt: String,
        isMultiSelect: Bool = false,
        values: [String],
        allOptions: [AnswerReceiptOption] = []
    ) {
        self.questionId = questionId
        self.prompt = prompt
        self.isMultiSelect = isMultiSelect
        self.values = values
        self.allOptions = allOptions
    }
}

public struct AnswerReceipt: Equatable, Sendable {
    public let own: Bool
    public let responder: String?
    public let lines: [AnswerLine]
    public let note: String?

    public init(own: Bool, responder: String?, lines: [AnswerLine], note: String?) {
        self.own = own
        self.responder = responder
        self.lines = lines
        self.note = note
    }
}

public extension DecisionCardDTO {
    /// Extracts a structured answered Question receipt strictly using `decidedBy` (never `decisionOwner` or `requester`)
    /// so self-submitted vs peer-submitted answers align and attribute accurately.
    func answerReceipt(viewerId: String) -> AnswerReceipt? {
        guard kind.lowercased() == "question",
              status.lowercased() == "answered",
              case .question(let qPayload) = decodeTyped().payload,
              let answerObj = answer?.objectValue,
              let answersMap = answerObj["answers"]?.objectValue
        else {
            return nil
        }

        let lines: [AnswerLine] = qPayload.questions.map { q in
            let rawAnswer = answersMap[q.id]
            let entries: [JSONValue]
            if let arr = rawAnswer?.arrayValue {
                entries = arr
            } else if let obj = rawAnswer?.objectValue, let selectedArr = obj["selected"]?.arrayValue {
                entries = selectedArr
            } else if let single = rawAnswer {
                entries = [single]
            } else {
                entries = []
            }

            let rawIds: [String] = entries.compactMap { el in
                let str = el.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return str.isEmpty ? nil : str
            }
            let selectedSet = Set(rawIds)
            let labels: [String] = rawIds.map { rawId in
                if let match = q.options.first(where: { $0.id == rawId }),
                   !match.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                {
                    return match.label
                }
                return rawId
            }
            let allOptions = q.options.map { opt in
                AnswerReceiptOption(id: opt.id, label: opt.label, selected: selectedSet.contains(opt.id))
            }
            return AnswerLine(
                questionId: q.id,
                prompt: q.prompt,
                isMultiSelect: q.isMultiSelect || rawIds.count > 1,
                values: labels,
                allOptions: allOptions
            )
        }

        guard lines.contains(where: { !$0.values.isEmpty }) else { return nil }
        let responderName: String? = decidedBy.flatMap { actor in
            let dn = actor.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            if !dn.isEmpty { return dn }
            let id = actor.id.trimmingCharacters(in: .whitespacesAndNewlines)
            return id.isEmpty ? nil : id
        }
        let comment = answerObj["comment"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let own = !viewerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && viewerId == decidedBy?.id

        return AnswerReceipt(
            own: own,
            responder: responderName,
            lines: lines,
            note: comment?.isEmpty == false ? comment : nil
        )
    }
}

// MARK: - Action Receipt Model (PR #1397 & #1838 Parity)

public enum ActionReceiptVisibility: String, CaseIterable, Codable, Sendable {
    case always
    case egressOnly = "egress_only"
    case hidden
}

public struct ActionReceiptSourceRef: Equatable, Hashable, Sendable, Identifiable {
    public var id: String { "\(label):\(roomId ?? ""):\(messageId ?? ""):\(url ?? "")" }
    public let label: String
    public let roomId: String?
    public let messageId: String?
    public let url: String?

    public init(label: String, roomId: String? = nil, messageId: String? = nil, url: String? = nil) {
        self.label = label
        self.roomId = roomId
        self.messageId = messageId
        self.url = url
    }
}

public struct ActionReceiptSummary: Equatable, Sendable, Identifiable {
    public let id: String
    public let deliveryOutcome: OutboundDeliveryOutcome
    public let headline: String
    public let readItems: [String]
    public let wroteItems: [String]
    public let untouchedItems: [String]
    public let sources: [ActionReceiptSourceRef]
    public let hasOffDeviceEgress: Bool

    public init(
        id: String,
        deliveryOutcome: OutboundDeliveryOutcome,
        headline: String,
        readItems: [String] = [],
        wroteItems: [String] = [],
        untouchedItems: [String] = [],
        sources: [ActionReceiptSourceRef] = [],
        hasOffDeviceEgress: Bool = false
    ) {
        self.id = id
        self.deliveryOutcome = deliveryOutcome
        self.headline = headline
        self.readItems = readItems
        self.wroteItems = wroteItems
        self.untouchedItems = untouchedItems
        self.sources = sources
        self.hasOffDeviceEgress = hasOffDeviceEgress
    }

    public func isVisible(under mode: ActionReceiptVisibility) -> Bool {
        switch mode {
        case .always: return true
        case .egressOnly: return hasOffDeviceEgress
        case .hidden: return false
        }
    }

    /// Collapses repeated tool/file labels in first-seen order (e.g. `["a", "b", "a"] -> ["a ×2", "b"]`).
    public static func collapseSamples(_ raw: [String], maxSamples: Int = 3) -> [String] {
        var order: [String] = []
        var counts: [String: Int] = [:]
        for item in raw {
            let norm = item
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .split(whereSeparator: \.isWhitespace)
                .joined(separator: " ")
            guard !norm.isEmpty else { continue }
            if counts[norm] == nil {
                order.append(norm)
            }
            counts[norm, default: 0] += 1
        }
        return order.prefix(maxSamples).map { label in
            let c = counts[label] ?? 1
            return c > 1 ? "\(label) ×\(c)" : label
        }
    }
}

// MARK: - ConnectionAuth & Display Helpers

public func matchConnectedExternalConnections(
    appKey: String,
    connections: [ExternalConnectionDTO]
) -> [ExternalConnectionDTO] {
    let normalized = appKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return connections.filter { conn in
        !conn.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && conn.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "connected"
            && (normalized.isEmpty || conn.provider.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == normalized)
    }
}

public func buildConnectionAuthApproveSubmission(
    selectedConnectionId: String?,
    expectedVersion: Int64
) -> DecisionSubmission? {
    let clean = selectedConnectionId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !clean.isEmpty else { return nil }
    return DecisionSubmission(
        decision: DecisionVerb.approve,
        expectedVersion: expectedVersion,
        connectionId: clean
    )
}

public func formatConnectorDisplayName(_ rawKey: String) -> String {
    let normalized = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch normalized {
    case "gmail": return "Gmail"
    case "google_calendar", "googlecalendar": return "Google Calendar"
    case "google_drive", "googledrive": return "Google Drive"
    case "github": return "GitHub"
    case "gitlab": return "GitLab"
    case "linear": return "Linear"
    case "notion": return "Notion"
    case "slack": return "Slack"
    case "discord": return "Discord"
    case "feishu", "lark": return "Feishu / Lark"
    case "outlook": return "Outlook"
    case "tavily": return "Tavily"
    case "exa": return "Exa"
    case "brave": return "Brave Search"
    default:
        return rawKey
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "-", with: " ")
            .split(separator: " ")
            .map { $0.prefix(1).uppercased() + $0.dropFirst() }
            .joined(separator: " ")
    }
}

public func decisionIntentLabelKey(_ intent: String?) -> String? {
    switch intent?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "decision_requested": return "decisions_intent_decision_requested"
    case "connection_auth": return "decisions_intent_connection_auth"
    case "connector_write": return "decisions_intent_connector_write"
    case "runtime_permission": return "decisions_intent_runtime_permission"
    case "agent_change": return "decisions_intent_agent_change"
    case "room_creation": return "decisions_intent_room_creation"
    default: return nil
    }
}

public func resolveOutcomeLabelKey(_ raw: String?) -> String? {
    switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "approved": return "decisions_status_approved"
    case "denied": return "decisions_status_denied"
    case "skipped": return "decisions_status_skipped"
    case "expired": return "decisions_status_expired"
    case "cancelled", "canceled": return "decisions_outcome_cancelled"
    case "completed": return "decisions_outcome_completed"
    case "done": return "decisions_status_done"
    case "answered": return "decisions_status_answered"
    case "connected": return "decisions_status_connected"
    case "granted": return "decisions_status_granted"
    case "failed": return "decisions_status_failed"
    case "succeeded": return "decisions_status_approved"
    default: return nil
    }
}

public func cliExpiredNoticeKey(for decoded: DecodedDecisionCard) -> String {
    decoded.hasMalformedExpiresAt
        ? "decisions_cli_malformed_expires_notice"
        : "decisions_cli_expired_notice"
}

public func formatShortPayloadDigest(_ digest: String) -> String {
    let cleaned = digest.trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.lowercased().hasPrefix("sha256:") {
        return String(cleaned.dropFirst(7).prefix(8))
    }
    return String(cleaned.prefix(8))
}

// MARK: - Decoder Implementation (All 14+1 Kinds)

public extension DecisionCardDTO {
    var hasValidPayloadDigest: Bool {
        guard let digest = payloadDigest else { return false }
        return isValidSha256PayloadDigest(digest)
    }

    func extractedCommand() -> String? {
        if let rt = runtimePermission?.objectValue {
            let cmd = rt.firstNonBlankString("input", "command", "cmd", "action")
            if !cmd.isEmpty { return cmd }
        }
        if let cp = computerPermission?.objectValue {
            let cmd = cp.firstNonBlankString("input", "command", "cmd")
            if !cmd.isEmpty { return cmd }
        }
        if let cw = connectorWrite?.objectValue {
            let cmd = cw.str("input")
            if !cmd.isEmpty { return cmd }
        }
        return nil
    }

    func decodeTyped() -> DecodedDecisionCard {
        let kind = DecisionKind.fromWire(self.kind)
        let rawExpires = expiresAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let expiresDate = parseDecisionDate(rawExpires)
        let malformedExpires = !rawExpires.isEmpty && expiresDate == nil

        switch kind {
        case .cliActionConfirmation:
            let cli = parseCliActionConfirmation(cliActionConfirmation)
            return DecodedDecisionCard(
                raw: self,
                kind: kind,
                payload: .cliActionConfirmation(cli),
                renderable: cli.parseValid,
                expiresAtDate: expiresDate,
                hasMalformedExpiresAt: malformedExpires
            )

        case .unknown:
            return DecodedDecisionCard(
                raw: self,
                kind: .unknown,
                payload: .unknown(UnknownDecisionPayload(rawKind: self.kind, malformedReason: nil)),
                renderable: false,
                expiresAtDate: expiresDate,
                hasMalformedExpiresAt: malformedExpires
            )

        case .runtimePermission:
            return decodeObjectOrFailClosed(kind: kind, element: runtimePermission, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .runtimePermission(parseRuntimePermission(obj))
            }

        case .connectorWrite:
            return decodeObjectOrFailClosed(kind: kind, element: connectorWrite, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .connectorWrite(parseConnectorWrite(obj))
            }

        case .question:
            return decodeObjectOrFailClosed(kind: kind, element: question, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .question(parseQuestion(obj))
            }

        case .agentChange:
            return decodeObjectOrFailClosed(kind: kind, element: agentChange, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .agentChange(parseAgentChange(obj))
            }

        case .roomCreation:
            return decodeObjectOrFailClosed(kind: kind, element: roomCreation, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .roomCreation(parseRoomCreation(obj))
            }

        case .connectionAuth:
            return decodeObjectOrFailClosed(kind: kind, element: connectionAuth, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .connectionAuth(parseConnectionAuth(obj))
            }

        case .providerKey:
            return decodeObjectOrFailClosed(kind: kind, element: providerKey, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .providerKey(ProviderKeyPayload(appKey: obj.nullableStr("app_key")))
            }

        case .searchKey:
            return decodeObjectOrFailClosed(kind: kind, element: searchKey, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .searchKey(SearchKeyPayload(backend: obj.str("backend"), origin: obj.str("origin"), reason: obj.str("reason")))
            }

        case .browserConnection:
            return decodeObjectOrFailClosed(kind: kind, element: browserConnection, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .browserConnection(BrowserConnectionPayload(computerId: obj.str("computer_id")))
            }

        case .computerPermission:
            return decodeObjectOrFailClosed(kind: kind, element: computerPermission, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .computerPermission(parseComputerPermission(obj))
            }

        case .profileSetupApps:
            return decodeObjectOrFailClosed(kind: kind, element: profileSetup, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .profileSetupApps(ProfileSetupAppsPayload(apps: obj.stringList("apps"), moreApps: obj.stringList("more_apps")))
            }

        case .profileSetupSources:
            return decodeObjectOrFailClosed(kind: kind, element: profileSetup, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .profileSetupSources(ProfileSetupSourcesPayload(apps: obj.stringList("apps"), moreApps: obj.stringList("more_apps")))
            }

        case .externalAccessRequest:
            return decodeObjectOrFailClosed(kind: kind, element: externalAccessRequest, expiresAtDate: expiresDate, malformedExpires: malformedExpires) { obj in
                .externalAccessRequest(parseExternalAccessRequest(obj))
            }
        }
    }

    private func decodeObjectOrFailClosed(
        kind: DecisionKind,
        element: JSONValue?,
        expiresAtDate: Date?,
        malformedExpires: Bool,
        parser: ([String: JSONValue]) -> DecisionCardPayload
    ) -> DecodedDecisionCard {
        if let element, element != .null, element.objectValue == nil {
            return DecodedDecisionCard(
                raw: self,
                kind: kind,
                payload: .unknown(UnknownDecisionPayload(rawKind: self.kind, malformedReason: "expected_json_object")),
                renderable: false,
                expiresAtDate: expiresAtDate,
                hasMalformedExpiresAt: malformedExpires
            )
        }
        let obj = element?.objectValue ?? [:]
        return DecodedDecisionCard(
            raw: self,
            kind: kind,
            payload: parser(obj),
            renderable: true,
            expiresAtDate: expiresAtDate,
            hasMalformedExpiresAt: malformedExpires
        )
    }
}

// MARK: - Private JSON Parsers & Sanitizers

private func parseRuntimePermission(_ obj: [String: JSONValue]) -> RuntimePermissionPayload {
    let pageObj = obj["page"]?.objectValue
    let shotObj = obj["screenshot"]?.objectValue
    let scriptObj = obj["script"]?.objectValue
    let appObj = obj["computer_app"]?.objectValue

    let page = pageObj.map {
        RuntimePermissionPageModel(
            url: $0.str("url"),
            title: $0.nullableStr("title"),
            targetName: $0.nullableStr("target_name"),
            targetRole: $0.nullableStr("target_role")
        )
    }
    let shot: RuntimePermissionScreenshotModel? = shotObj.flatMap {
        let u = $0.str("url")
        guard !u.isEmpty else { return nil }
        return RuntimePermissionScreenshotModel(
            url: u,
            width: Int($0["width"]?.intValue ?? 0),
            height: Int($0["height"]?.intValue ?? 0)
        )
    }
    let script: RuntimePermissionScriptModel? = scriptObj.flatMap {
        let path = $0.str("path")
        let body = $0["body"]?.stringValue ?? ""
        guard !path.isEmpty || !body.isEmpty else { return nil }
        return RuntimePermissionScriptModel(path: path, body: body, sha256: $0.nullableStr("sha256"))
    }
    let compApp = appObj.map {
        RuntimePermissionComputerAppModel(
            bundleId: $0.str("bundle_id"),
            appName: $0.str("app_name"),
            computerId: $0.str("computer_id"),
            canRemember: $0["can_remember"]?.boolValue ?? false
        )
    }

    let rawPatch = obj.firstNonBlankString("patch", "diff", "preview")
    return RuntimePermissionPayload(
        kind: obj.str("kind"),
        tool: obj.str("tool"),
        title: obj.str("title"),
        rationale: obj.str("rationale"),
        input: obj.firstNonBlankString("input", "command", "cmd", "action"),
        cwd: obj.nullableStr("cwd"),
        patch: rawPatch.isEmpty ? nil : rawPatch,
        page: page,
        screenshot: shot,
        script: script,
        computerApp: compApp
    )
}

private func parseConnectorWrite(_ obj: [String: JSONValue]) -> ConnectorWritePayload {
    let fields: [ConnectorConfirmationFieldModel] = (obj["fields"]?.arrayValue ?? []).compactMap { el in
        guard let fObj = el.objectValue else { return nil }
        let label = fObj.str("label")
        let value = fObj.str("value")
        return (label.isEmpty && value.isEmpty) ? nil : ConnectorConfirmationFieldModel(label: label, value: value)
    }
    let msg: ConnectorConfirmationMessageModel? = obj["message"]?.objectValue.map { m in
        ConnectorConfirmationMessageModel(
            format: m.str("format"),
            to: m.stringList("to"),
            cc: m.stringList("cc"),
            bcc: m.stringList("bcc"),
            subject: m.nullableStr("subject"),
            destination: m.nullableStr("destination"),
            // Preserve exact whitespace on outbound message body (PR #1802 invariant).
            body: m["body"]?.stringValue ?? "",
            attachments: m.stringList("attachments")
        )
    }
    let explicitSources = obj.stringList("sources")
    return ConnectorWritePayload(
        kind: obj.str("kind"),
        app: obj.str("app"),
        account: obj.str("account"),
        tool: obj.str("tool"),
        title: obj.str("title"),
        input: obj.str("input"),
        canRemember: obj["can_remember"]?.boolValue ?? false,
        fields: fields,
        message: msg,
        editableBody: obj["editable_body"]?.boolValue == true,
        sources: explicitSources
    )
}

private func parseQuestion(_ obj: [String: JSONValue]) -> QuestionPayload {
    guard let qArr = obj["questions"]?.arrayValue else {
        return QuestionPayload(questions: [])
    }
    let questions: [DecisionQuestionModel] = qArr.enumerated().compactMap { idx, el in
        guard let qObj = el.objectValue else { return nil }
        let id = qObj.str("id").isEmpty ? "q_\(idx)" : qObj.str("id")
        let prompt = qObj.str("prompt")
        let input = qObj.str("input")
        let opts: [DecisionQuestionOptionModel] = (qObj["options"]?.arrayValue ?? []).compactMap { oEl in
            guard let oObj = oEl.objectValue else { return nil }
            let optId = oObj.str("id")
            let label = oObj.str("label").isEmpty ? optId : oObj.str("label")
            guard !optId.isEmpty || !label.isEmpty else { return nil }
            return DecisionQuestionOptionModel(id: optId.isEmpty ? label : optId, label: label)
        }
        return DecisionQuestionModel(id: id, prompt: prompt, input: input, options: opts)
    }
    return QuestionPayload(questions: questions)
}

private func parseAgentChange(_ obj: [String: JSONValue]) -> AgentChangePayload {
    let changes: [AgentChangeDiffModel] = (obj["changes"]?.arrayValue ?? []).compactMap { el in
        guard let cObj = el.objectValue else { return nil }
        let field = cObj.str("field")
        let before = cObj.nullableStr("before")
        let after = cObj.str("after")
        if field.isEmpty && (before?.isEmpty ?? true) && after.isEmpty { return nil }
        return AgentChangeDiffModel(field: field, before: before, after: after)
    }
    return AgentChangePayload(
        action: obj.str("action"),
        agentName: obj.str("agent_name"),
        targetActorId: obj.nullableStr("target_actor_id"),
        changes: changes
    )
}

private func parseRoomCreation(_ obj: [String: JSONValue]) -> RoomCreationPayload {
    RoomCreationPayload(
        name: obj.str("name"),
        description: obj.nullableStr("description"),
        memberIds: obj.stringList("member_ids"),
        originRoomId: obj.str("origin_room_id"),
        createdRoomId: obj.nullableStr("created_room_id")
    )
}

private func parseConnectionAuth(_ obj: [String: JSONValue]) -> ConnectionAuthPayload {
    ConnectionAuthPayload(
        appKey: obj.str("app_key"),
        account: obj.nullableStr("account"),
        connectionId: obj.nullableStr("connection_id")
    )
}

private func parseComputerPermission(_ obj: [String: JSONValue]) -> ComputerPermissionPayload {
    let cmd = obj.firstNonBlankString("input", "command", "cmd")
    let diff = obj.firstNonBlankString("patch", "diff")
    return ComputerPermissionPayload(
        computerId: obj.str("computer_id"),
        subject: obj.str("subject"),
        permissions: obj.stringList("permissions"),
        reason: obj.nullableStr("reason"),
        legacyCommand: cmd.isEmpty ? nil : cmd,
        legacyCwd: obj.nullableStr("cwd"),
        legacyDiff: diff.isEmpty ? nil : diff
    )
}

private func parseExternalAccessRequest(_ obj: [String: JSONValue]) -> ExternalAccessRequestPayload {
    ExternalAccessRequestPayload(
        prompt: sanitizeSingleLineText(obj.str("prompt"), maxScalars: 160),
        agentActorId: sanitizeSingleLineText(obj.str("agent_actor_id"), maxScalars: 80),
        agentDisplayName: sanitizeSingleLineText(obj.str("agent_display_name"), maxScalars: 80),
        provider: sanitizeSingleLineText(obj.str("provider"), maxScalars: 40),
        workspaceId: sanitizeSingleLineText(obj.str("workspace_id"), maxScalars: 80),
        workspaceName: sanitizeSingleLineText(obj.str("workspace_name"), maxScalars: 80),
        externalUserId: sanitizeSingleLineText(obj.str("external_user_id"), maxScalars: 80),
        externalDisplayName: sanitizeSingleLineText(obj.str("external_display_name"), maxScalars: 80),
        channelId: sanitizeSingleLineText(obj.str("channel_id"), maxScalars: 60),
        threadId: sanitizeSingleLineText(obj.str("thread_id"), maxScalars: 80),
        externalUrl: safeHttpExternalUrl(obj.str("external_url")),
        messagePreview: sanitizeExternalPreview(obj.str("message_preview"), maxScalars: 220)
    )
}

private func parseCliActionConfirmation(_ element: JSONValue?) -> CliActionConfirmationPayload {
    let obj = element?.objectValue
    let parseObjOk = obj != nil
    let actionCode = sanitizeCliActionSingleLine(obj?.str("action_code") ?? "", maxScalars: DecisionCardConstants.maxCliActionCodeScalars)
    let domain = sanitizeCliActionSingleLine(obj?.str("domain") ?? "", maxScalars: DecisionCardConstants.maxCliActionDomainScalars)
    let actionDigest = obj?.str("action_digest") ?? ""
    let riskLevel = obj?.str("risk_level") ?? ""

    let valid = parseObjOk && !actionCode.isEmpty && !domain.isEmpty && !actionDigest.isEmpty
    let canonicalCode = CliActionCatalog.normalizeCode(actionCode)
    let catalogEntry = CliActionCatalog.entries[canonicalCode]
    let isKnown = catalogEntry != nil

    let (flagSecDowngrade, flagIrreversible) = parseCliActionRiskFlags(obj?["risk_flags"])
    let secDowngrade = flagSecDowngrade || (catalogEntry?.securityDowngrade == true)
    let irreversible = flagIrreversible || (catalogEntry?.irreversible == true)
    let critical = !valid
        || !isKnown
        || riskLevel.lowercased() == "critical"
        || secDowngrade
        || irreversible
        || (catalogEntry?.defaultCritical == true)

    let rawDiffs = obj?["frozen_diff"]?.arrayValue ?? []
    let diffs: [CliActionDiffItemModel] = rawDiffs.prefix(DecisionCardConstants.maxCliActionDiffDisplay).compactMap { el in
        guard let dObj = el.objectValue else { return nil }
        let field = sanitizeCliActionSingleLine(dObj.str("field"), maxScalars: 120)
        let before = sanitizeCliActionSingleLine(dObj.str("before"), maxScalars: 240)
        let after = sanitizeCliActionSingleLine(dObj.str("after"), maxScalars: 240)
        if field.isEmpty && before.isEmpty && after.isEmpty { return nil }
        return CliActionDiffItemModel(rawField: field, before: before, after: after)
    }

    return CliActionConfirmationPayload(
        parseValid: valid,
        actionCode: actionCode,
        canonicalActionCode: canonicalCode,
        isKnownAction: isKnown,
        domain: domain,
        actionDigest: actionDigest,
        riskLevel: riskLevel,
        critical: critical,
        requiresTwoStep: critical,
        securityDowngrade: secDowngrade,
        irreversible: irreversible,
        targetSummary: sanitizeCliActionSingleLine(obj?.str("target_summary") ?? "", maxScalars: DecisionCardConstants.maxCliActionSummaryScalars),
        commandPreview: sanitizeCliActionSingleLine(obj?.str("command_preview") ?? "", maxScalars: DecisionCardConstants.maxCliActionSummaryScalars),
        frozenDiff: diffs,
        agentRationale: sanitizeCliActionRationale(obj?.str("agent_rationale") ?? "", maxScalars: DecisionCardConstants.maxCliActionRationaleScalars),
        canRemember: false
    )
}

private func parseCliActionRiskFlags(_ element: JSONValue?) -> (Bool, Bool) {
    var secDowngrade = false
    var irreversible = false
    func applyFlag(_ raw: String) {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "security_downgrade": secDowngrade = true
        case "irreversible": irreversible = true
        default: break
        }
    }
    if let arr = element?.arrayValue {
        for el in arr {
            if let s = el.stringValue { applyFlag(s) }
        }
    } else if let obj = element?.objectValue {
        for (k, v) in obj where v.boolValue == true {
            applyFlag(k)
        }
    }
    return (secDowngrade, irreversible)
}

// MARK: - Public Utility Helpers

public func isPendingDecisionStatus(_ status: String) -> Bool {
    let lower = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return lower == "pending" || lower == "open" || lower == "waiting" || lower == "requested"
}

public func isValidSha256PayloadDigest(_ raw: String) -> Bool {
    guard raw.hasPrefix("sha256:") else { return false }
    let hex = raw.dropFirst(7)
    guard hex.count == 64 else { return false }
    return hex.allSatisfy { ch in
        (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f")
    }
}

public func parseDecisionDate(_ raw: String?) -> Date? {
    let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !trimmed.isEmpty, trimmed.contains("T") else { return nil }
    let frac = ISO8601DateFormatter()
    frac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = frac.date(from: trimmed) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: trimmed)
}

private func isBidiControlScalar(_ value: UInt32) -> Bool {
    value == 0x061C || value == 0x200E || value == 0x200F
        || (value >= 0x202A && value <= 0x202E)
        || (value >= 0x2066 && value <= 0x2069)
}

private func isUnsafeCliActionScalar(_ value: UInt32) -> Bool {
    value < 0x20 || (value >= 0x7F && value <= 0x9F)
        || isBidiControlScalar(value)
        || value == 0x2028 || value == 0x2029
}

public func sanitizeCliActionSingleLine(_ raw: String, maxScalars: Int) -> String {
    var out = ""
    out.reserveCapacity(raw.count)
    for scalar in raw.unicodeScalars {
        if isUnsafeCliActionScalar(scalar.value) {
            out.append(" ")
        } else {
            out.unicodeScalars.append(scalar)
        }
    }
    let collapsed = out.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return truncateScalars(collapsed, maxScalars: maxScalars, ellipsis: true)
}

public func sanitizeCliActionRationale(_ raw: String, maxScalars: Int) -> String {
    var out = ""
    out.reserveCapacity(raw.count)
    for scalar in raw.unicodeScalars {
        if scalar == "\n" || scalar == "\r" || scalar == "\t" {
            out.append(" ")
        } else if !isUnsafeCliActionScalar(scalar.value) {
            out.unicodeScalars.append(scalar)
        }
    }
    let collapsed = out.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return truncateScalars(collapsed, maxScalars: maxScalars, ellipsis: true)
}

public func sanitizeSingleLineText(_ raw: String, maxScalars: Int) -> String {
    var out = ""
    out.reserveCapacity(raw.count)
    for scalar in raw.unicodeScalars {
        if scalar.value < 0x20 || scalar.value == 0x7F || isBidiControlScalar(scalar.value) {
            out.append(" ")
        } else {
            out.unicodeScalars.append(scalar)
        }
    }
    let collapsed = out.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return truncateScalars(collapsed, maxScalars: maxScalars, ellipsis: true)
}

public func sanitizeExternalPreview(_ raw: String, maxScalars: Int) -> String {
    let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    var out = ""
    out.reserveCapacity(normalized.count)
    for scalar in normalized.unicodeScalars {
        if scalar == "\n" {
            out.append("\n")
        } else if scalar == "\t" {
            out.append(" ")
        } else if scalar.value < 0x20 || scalar.value == 0x7F || isBidiControlScalar(scalar.value) {
            continue
        } else {
            out.unicodeScalars.append(scalar)
        }
    }
    let compact = out
        .split(separator: "\n", omittingEmptySubsequences: false)
        .map { $0.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
        .filter { !$0.isEmpty }
        .joined(separator: "\n")
    return truncateScalars(compact, maxScalars: maxScalars, ellipsis: true)
}

/// Accepts only `http://` or `https://` URLs with a non-empty host and no whitespace/control chars.
public func safeHttpExternalUrl(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    for scalar in trimmed.unicodeScalars {
        if scalar.value <= 0x20 || scalar.value == 0x7F { return "" }
    }
    guard let comps = URLComponents(string: trimmed),
          let scheme = comps.scheme?.lowercased(),
          (scheme == "http" || scheme == "https"),
          let host = comps.host,
          !host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
        return ""
    }
    return trimmed
}

public func truncateScalars(_ raw: String, maxScalars: Int, ellipsis: Bool = true) -> String {
    guard maxScalars > 0 else { return raw }
    let scalars = Array(raw.unicodeScalars)
    guard scalars.count > maxScalars else { return raw }
    if !ellipsis || maxScalars <= 1 {
        return String(String.UnicodeScalarView(scalars.prefix(maxScalars)))
    }
    let prefix = String(String.UnicodeScalarView(scalars.prefix(maxScalars - 1)))
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return prefix + "\u{2026}"
}

private extension Dictionary where Key == String, Value == JSONValue {
    func str(_ key: String) -> String {
        self[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    func nullableStr(_ key: String) -> String? {
        let s = str(key)
        return s.isEmpty ? nil : s
    }

    func firstNonBlankString(_ keys: String...) -> String {
        for key in keys {
            let s = str(key)
            if !s.isEmpty { return s }
        }
        return ""
    }

    func stringList(_ key: String) -> [String] {
        (self[key]?.arrayValue ?? []).compactMap { el in
            let s = el.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return s.isEmpty ? nil : s
        }
    }
}
