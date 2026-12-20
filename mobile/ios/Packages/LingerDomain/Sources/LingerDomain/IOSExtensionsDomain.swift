import CryptoKit
import Foundation
import LingerCoreBridge
import LingerPocketHandoff

// MARK: - APNs Notification Categories & Host-Isolated Deep-Link Resolution (Relay PR #372)

public enum LingerNotificationCategory: String, CaseIterable, Codable, Sendable {
    case decision = "linger.decision"
    case runCompleted = "linger.run_completed"
    case voiceReminder = "linger.voice_alert"
    case liveActivity = "linger.live_activity"
    case general = "linger.general"
}

public struct NotificationRoutePayload: Equatable, Sendable {
    public let category: LingerNotificationCategory
    public let hostId: String?
    public let roomId: String?
    public let messageId: String?
    public let decisionId: String?
    public let eventId: String?
    public let deepLinkURI: String?

    public init(
        category: LingerNotificationCategory = .general,
        hostId: String? = nil,
        roomId: String? = nil,
        messageId: String? = nil,
        decisionId: String? = nil,
        eventId: String? = nil,
        deepLinkURI: String? = nil
    ) {
        self.category = category
        self.hostId = Self.clean(hostId)
        self.roomId = Self.clean(roomId)
        self.messageId = Self.clean(messageId)
        self.decisionId = Self.clean(decisionId)
        self.eventId = Self.clean(eventId)
        self.deepLinkURI = Self.clean(deepLinkURI)
    }

    private static func clean(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        guard !trimmed.contains("\r"), !trimmed.contains("\n"), !trimmed.contains("\0") else {
            return nil
        }
        return trimmed
    }

    /// Parses APNs `userInfo` dictionary (supports top-level keys, nested `data`, and `aps.category` / `aps.thread-id`).
    public static func parse(userInfo: [AnyHashable: Any]) -> NotificationRoutePayload {
        func str(_ dict: [AnyHashable: Any], _ key: String) -> String? {
            if let s = dict[key] as? String { return clean(s) }
            if let num = dict[key] as? NSNumber { return clean(num.stringValue) }
            return nil
        }

        let nestedData = userInfo["data"] as? [AnyHashable: Any] ?? [:]
        let aps = userInfo["aps"] as? [AnyHashable: Any] ?? [:]

        let rawCat = str(userInfo, "category")
            ?? str(aps, "category")
            ?? str(nestedData, "kind")
            ?? str(userInfo, "kind")
            ?? ""
        let category: LingerNotificationCategory
        switch rawCat.lowercased() {
        case "linger.decision", "decision", "approval", "terminal_blocked":
            category = .decision
        case "linger.run_completed", "run_completed", "message", "reply", "verification":
            category = .runCompleted
        case "linger.voice_alert", "voice", "voice_alert", "briefing":
            category = .voiceReminder
        case "linger.live_activity", "liveactivity":
            category = .liveActivity
        default:
            category = .general
        }

        let hostId = str(userInfo, "host_id") ?? str(nestedData, "host_id")
        let roomId = str(userInfo, "room_id") ?? str(nestedData, "room_id") ?? str(aps, "thread-id")
        let messageId = str(userInfo, "message_id") ?? str(nestedData, "message_id")
        let decisionId = str(userInfo, "decision_id") ?? str(nestedData, "decision_id")
        let eventId = str(userInfo, "event_id") ?? str(nestedData, "event_id")
        let deepLink = str(userInfo, "deep_link") ?? str(userInfo, "uri") ?? str(nestedData, "deep_link") ?? str(nestedData, "uri")

        return NotificationRoutePayload(
            category: category,
            hostId: hostId,
            roomId: roomId,
            messageId: messageId,
            decisionId: decisionId,
            eventId: eventId,
            deepLinkURI: deepLink
        )
    }
}

public enum NotificationTargetRoute: Equatable, Sendable {
    case room(roomId: String, focusMessageId: String?)
    case decision(decisionId: String?, roomId: String?, focusMessageId: String?)
    case voice(roomId: String?)
    case deepLink(String)
}

public enum NotificationRouteResolution: Equatable, Sendable {
    case route(NotificationTargetRoute)
    case deferredUntilUnlock(NotificationRoutePayload)
    case deferredUntilReady(NotificationRoutePayload)
    case crossHostBlocked(targetHostId: String, activeHostId: String?)
    case ignored
}

/// Resolves cold-start and foreground APNs taps with strict active-host isolation and Biometric Lock gating.
public enum NotificationRouteResolver {
    public static func resolve(
        payload: NotificationRoutePayload,
        coreReady: Bool,
        biometricLocked: Bool,
        activeHost: HostProfileDTO?,
        activeRelayHostId: String? = nil,
        isDemoMode: Bool = false
    ) -> NotificationRouteResolution {
        guard coreReady else {
            return .deferredUntilReady(payload)
        }
        guard !biometricLocked else {
            return .deferredUntilUnlock(payload)
        }

        // Strict active-host isolation: never jump into room/decision belonging to a different paired host!
        if let targetHost = payload.hostId, !targetHost.isEmpty {
            let activeId = activeHost?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let relayId = activeRelayHostId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let matchesActive = !activeId.isEmpty && activeId.caseInsensitiveCompare(targetHost) == .orderedSame
            let matchesRelay = !relayId.isEmpty && relayId.caseInsensitiveCompare(targetHost) == .orderedSame
            let matchesDemo = isDemoMode && targetHost.caseInsensitiveCompare("host_studio_mac") == .orderedSame
            if !matchesActive && !matchesRelay && !matchesDemo {
                return .crossHostBlocked(targetHostId: targetHost, activeHostId: activeId.isEmpty ? nil : activeId)
            }
        }

        if let decisionId = payload.decisionId, !decisionId.isEmpty {
            return .route(.decision(decisionId: decisionId, roomId: payload.roomId, focusMessageId: payload.messageId))
        }
        if payload.category == .voiceReminder {
            return .route(.voice(roomId: payload.roomId))
        }
        if let roomId = payload.roomId, !roomId.isEmpty {
            if payload.category == .decision {
                return .route(.decision(decisionId: nil, roomId: roomId, focusMessageId: payload.messageId))
            }
            return .route(.room(roomId: roomId, focusMessageId: payload.messageId))
        }
        if payload.category == .decision {
            return .route(.decision(decisionId: nil, roomId: nil, focusMessageId: nil))
        }
        if let uri = payload.deepLinkURI, PairUriPreviewParser.isAcceptableDeepLink(uri) {
            return .route(.deepLink(uri))
        }
        return .ignored
    }
}

// MARK: - Home Screen WidgetKit Zero-Secret App Group Snapshot Store

public struct WidgetWorkspaceTaskItem: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let title: String
    public let statusLabel: String
    public let deepLinkURI: String

    enum CodingKeys: String, CodingKey {
        case id, title
        case statusLabel = "status_label"
        case deepLinkURI = "deep_link_uri"
    }

    public init(id: String, title: String, statusLabel: String, deepLinkURI: String) {
        self.id = id
        self.title = title
        self.statusLabel = statusLabel
        self.deepLinkURI = deepLinkURI
    }
}

public struct WidgetWorkspaceSnapshot: Codable, Hashable, Sendable {
    public static let defaultFilename = "workspace_widget_summary_v1.json"

    public let schemaVersion: Int
    public let hostId: String?
    public let hostName: String?
    public let pendingCount: Int
    public let activeRunCount: Int
    public let blockedTerminalCount: Int
    public let topPendingTitle: String?
    public let topPendingDeepLink: String
    public let activeTasks: [WidgetWorkspaceTaskItem]
    public let generatedAt: String

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case hostId = "host_id"
        case hostName = "host_name"
        case pendingCount = "pending_count"
        case activeRunCount = "active_run_count"
        case blockedTerminalCount = "blocked_terminal_count"
        case topPendingTitle = "top_pending_title"
        case topPendingDeepLink = "top_pending_deep_link"
        case activeTasks = "active_tasks"
        case generatedAt = "generated_at"
    }

    public init(
        schemaVersion: Int = 1,
        hostId: String? = nil,
        hostName: String? = nil,
        pendingCount: Int = 0,
        activeRunCount: Int = 0,
        blockedTerminalCount: Int = 0,
        topPendingTitle: String? = nil,
        topPendingDeepLink: String = "lingerx://approval",
        activeTasks: [WidgetWorkspaceTaskItem] = [],
        generatedAt: String = ISO8601DateFormatter().string(from: Date())
    ) {
        self.schemaVersion = schemaVersion
        self.hostId = hostId
        self.hostName = hostName
        self.pendingCount = max(0, pendingCount)
        self.activeRunCount = max(0, activeRunCount)
        self.blockedTerminalCount = max(0, blockedTerminalCount)
        self.topPendingTitle = topPendingTitle
        self.topPendingDeepLink = topPendingDeepLink
        self.activeTasks = Array(activeTasks.prefix(3))
        self.generatedAt = generatedAt
    }

    public static func sanitizeLabel(_ raw: String, maxChars: Int = 44) -> String {
        let cleaned = raw.unicodeScalars
            .filter { $0.value >= 0x20 && $0.value != 0x7F }
            .map(Character.init)
        let str = String(cleaned).trimmingCharacters(in: .whitespacesAndNewlines)
        guard str.count > maxChars else { return str }
        return String(str.prefix(maxChars - 1)) + "…"
    }
}

/// Reads and writes zero-secret WidgetKit snapshots to the shared App Group container
/// (falling back cleanly to Application Support on unsigned Simulator builds).
public struct AppGroupWidgetSnapshotStore: Sendable {
    public static let appGroupIdentifier = "group.dev.oldwinter.lingerx.mobile"

    private let baseDirectoryURL: URL

    public init(baseDirectoryURL: URL? = nil) {
        if let baseDirectoryURL {
            self.baseDirectoryURL = baseDirectoryURL
        } else if let groupURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: Self.appGroupIdentifier
        ) {
            self.baseDirectoryURL = groupURL.appendingPathComponent("Widgets", isDirectory: true)
        } else {
            let fallback = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.baseDirectoryURL = fallback.appendingPathComponent("LingerWidgets", isDirectory: true)
        }
    }

    public func writeWorkspaceSnapshot(_ snapshot: WidgetWorkspaceSnapshot) throws {
        try FileManager.default.createDirectory(at: baseDirectoryURL, withIntermediateDirectories: true)
        let url = baseDirectoryURL.appendingPathComponent(WidgetWorkspaceSnapshot.defaultFilename)
        let data = try JSONEncoder().encode(snapshot)
        try data.write(to: url, options: [.atomic])
    }

    public func readWorkspaceSnapshot() -> WidgetWorkspaceSnapshot? {
        let url = baseDirectoryURL.appendingPathComponent(WidgetWorkspaceSnapshot.defaultFilename)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(WidgetWorkspaceSnapshot.self, from: data)
    }

    public func writePinnedCardsSnapshot(_ snapshot: PinnedCardWidgetSnapshot) throws {
        try FileManager.default.createDirectory(at: baseDirectoryURL, withIntermediateDirectories: true)
        let url = baseDirectoryURL.appendingPathComponent(PinnedCardWidgetSnapshot.defaultAppGroupFilename)
        let data = try JSONEncoder().encode(snapshot)
        try data.write(to: url, options: [.atomic])
    }

    public func readPinnedCardsSnapshot() -> PinnedCardWidgetSnapshot? {
        let url = baseDirectoryURL.appendingPathComponent(PinnedCardWidgetSnapshot.defaultAppGroupFilename)
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? PinnedCardWidgetSnapshot.decode(from: data)
    }

    /// Atomically clears all widget snapshots on host switch, unpair, or sign-out (zero leak).
    public func clearAllSnapshots() {
        let fm = FileManager.default
        try? fm.removeItem(at: baseDirectoryURL.appendingPathComponent(WidgetWorkspaceSnapshot.defaultFilename))
        try? fm.removeItem(at: baseDirectoryURL.appendingPathComponent(PinnedCardWidgetSnapshot.defaultAppGroupFilename))
    }
}

// MARK: - Share & App Group Handoff Intake Pipeline

public enum ShareTargetKind: String, Codable, Equatable, Sendable {
    case chat
    case library
}

public struct SharedAttachmentRef: Codable, Equatable, Hashable, Sendable, Identifiable {
    public var id: String { filename }
    public let filename: String
    public let mimeType: String
    public let byteSize: Int64

    enum CodingKeys: String, CodingKey {
        case filename
        case mimeType = "mime_type"
        case byteSize = "byte_size"
    }

    public init(filename: String, mimeType: String = "application/octet-stream", byteSize: Int64 = 0) {
        self.filename = filename
        self.mimeType = mimeType
        self.byteSize = max(0, byteSize)
    }
}

public struct ShareHandoffPayload: Codable, Equatable, Hashable, Sendable, Identifiable {
    public static let maxTextChars = 16_384
    public static let maxFiles = 5
    public static let maxSingleFileBytes: Int64 = 25 * 1024 * 1024

    public let id: String
    public let schemaVersion: Int
    public let title: String?
    public let text: String?
    public let sharedURL: String?
    public let files: [SharedAttachmentRef]
    public let preferredTarget: ShareTargetKind
    public let createdAt: String

    enum CodingKeys: String, CodingKey {
        case id, title, text, files
        case schemaVersion = "schema_version"
        case sharedURL = "shared_url"
        case preferredTarget = "preferred_target"
        case createdAt = "created_at"
    }

    public init(
        id: String = UUID().uuidString,
        schemaVersion: Int = 1,
        title: String? = nil,
        text: String? = nil,
        sharedURL: String? = nil,
        files: [SharedAttachmentRef] = [],
        preferredTarget: ShareTargetKind = .chat,
        createdAt: String = ISO8601DateFormatter().string(from: Date())
    ) {
        self.id = id
        self.schemaVersion = schemaVersion
        self.title = title
        self.text = text
        self.sharedURL = sharedURL
        self.files = files
        self.preferredTarget = preferredTarget
        self.createdAt = createdAt
    }

    /// Formats the validated shared content as clean Markdown ready for Room Chat or a Library Note.
    public var formattedMarkdown: String {
        var parts: [String] = []
        if let title, !title.isEmpty {
            parts.append("**\(title)**")
        }
        if let text, !text.isEmpty {
            parts.append(text)
        }
        if let sharedURL, !sharedURL.isEmpty {
            parts.append(sharedURL)
        }
        if !files.isEmpty {
            let list = files.map { "- `\($0.filename)` (\(formatDiskByteSize($0.byteSize)))" }.joined(separator: "\n")
            parts.append(list)
        }
        return parts.joined(separator: "\n\n")
    }
}

public enum ShareHandoffValidationError: Error, Equatable, Sendable {
    case unsupportedSchemaVersion(Int)
    case emptyPayload
    case unsafeURL(String)
    case unsafeFilename(String)
    case fileTooLarge(Int64)
}

public enum ShareHandoffValidator {
    /// Sanitizes and strictly validates an external Share / Handoff payload, failing closed on
    /// `javascript:` / `file:` / non-HTTP URLs, path traversal filenames (`..`, `/`, `\`), or oversized files.
    public static func validate(_ raw: ShareHandoffPayload) throws -> ShareHandoffPayload {
        guard raw.schemaVersion == 1 else {
            throw ShareHandoffValidationError.unsupportedSchemaVersion(raw.schemaVersion)
        }

        let cleanTitle = sanitizeText(raw.title, maxChars: 200)
        let cleanText = sanitizeText(raw.text, maxChars: ShareHandoffPayload.maxTextChars)

        var cleanURL: String?
        if let rawURL = raw.sharedURL?.trimmingCharacters(in: .whitespacesAndNewlines), !rawURL.isEmpty {
            guard let parsed = URL(string: rawURL),
                  let scheme = parsed.scheme?.lowercased(),
                  (scheme == "https" || scheme == "http"),
                  let host = parsed.host, !host.isEmpty,
                  !rawURL.contains("\r"), !rawURL.contains("\n"), !rawURL.contains("\0")
            else {
                throw ShareHandoffValidationError.unsafeURL(rawURL)
            }
            cleanURL = parsed.absoluteString
        }

        var cleanFiles: [SharedAttachmentRef] = []
        for file in raw.files.prefix(ShareHandoffPayload.maxFiles) {
            let name = file.filename.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty,
                  name.count <= 255,
                  !name.contains("/"),
                  !name.contains("\\"),
                  !name.contains(".."),
                  !name.contains("\0"),
                  !name.hasPrefix(".")
            else {
                throw ShareHandoffValidationError.unsafeFilename(file.filename)
            }
            if file.byteSize > ShareHandoffPayload.maxSingleFileBytes {
                throw ShareHandoffValidationError.fileTooLarge(file.byteSize)
            }
            cleanFiles.append(SharedAttachmentRef(filename: name, mimeType: file.mimeType, byteSize: file.byteSize))
        }

        if cleanTitle == nil && cleanText == nil && cleanURL == nil && cleanFiles.isEmpty {
            throw ShareHandoffValidationError.emptyPayload
        }

        return ShareHandoffPayload(
            id: raw.id.isEmpty ? UUID().uuidString : raw.id,
            schemaVersion: 1,
            title: cleanTitle,
            text: cleanText,
            sharedURL: cleanURL,
            files: cleanFiles,
            preferredTarget: raw.preferredTarget,
            createdAt: raw.createdAt
        )
    }

    /// Parses a `lingerx://share?title=...&text=...&url=...&target=chat|library` handoff URL.
    public static func parseShareURL(_ rawURI: String) throws -> ShareHandoffPayload {
        guard let comps = URLComponents(string: rawURI),
              let scheme = comps.scheme?.lowercased(),
              scheme == "lingerx" || scheme == "linger",
              comps.host?.lowercased() == "share"
        else {
            throw ShareHandoffValidationError.emptyPayload
        }
        let items = comps.queryItems ?? []
        func val(_ name: String) -> String? {
            items.first(where: { $0.name.lowercased() == name })?.value
        }
        let target: ShareTargetKind = val("target")?.lowercased() == "library" ? .library : .chat
        let raw = ShareHandoffPayload(
            title: val("title"),
            text: val("text"),
            sharedURL: val("url"),
            files: [],
            preferredTarget: target
        )
        return try validate(raw)
    }

    private static func sanitizeText(_ raw: String?, maxChars: Int) -> String? {
        guard let raw else { return nil }
        let scalars = raw.unicodeScalars.filter { s in
            s.value == 0x09 || s.value == 0x0A || (s.value >= 0x20 && s.value != 0x7F)
        }
        let cleaned = String(String.UnicodeScalarView(scalars)).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return nil }
        if cleaned.count <= maxChars { return cleaned }
        return String(cleaned.prefix(maxChars))
    }
}

/// App Group file-backed Share Handoff intake queue with atomic dequeue & secure cleanup.
public struct ShareHandoffStore: Sendable {
    public static let queueFilename = "shared_intake_queue_v1.json"

    private let baseDirectoryURL: URL

    public init(baseDirectoryURL: URL? = nil) {
        if let baseDirectoryURL {
            self.baseDirectoryURL = baseDirectoryURL
        } else if let groupURL = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: AppGroupWidgetSnapshotStore.appGroupIdentifier
        ) {
            self.baseDirectoryURL = groupURL.appendingPathComponent("ShareIntake", isDirectory: true)
        } else {
            let fallback = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? FileManager.default.temporaryDirectory
            self.baseDirectoryURL = fallback.appendingPathComponent("LingerShareIntake", isDirectory: true)
        }
    }

    private var queueURL: URL {
        baseDirectoryURL.appendingPathComponent(Self.queueFilename)
    }

    public func enqueue(_ payload: ShareHandoffPayload) throws -> ShareHandoffPayload {
        let validated = try ShareHandoffValidator.validate(payload)
        try FileManager.default.createDirectory(at: baseDirectoryURL, withIntermediateDirectories: true)
        var queue = loadRawQueue()
        queue.append(validated)
        if queue.count > 16 {
            queue = Array(queue.suffix(16))
        }
        let data = try JSONEncoder().encode(queue)
        try data.write(to: queueURL, options: [.atomic])
        return validated
    }

    public func pendingPayloads() -> [ShareHandoffPayload] {
        loadRawQueue().compactMap { try? ShareHandoffValidator.validate($0) }
    }

    @discardableResult
    public func consume(id: String) -> ShareHandoffPayload? {
        var queue = loadRawQueue()
        guard let idx = queue.firstIndex(where: { $0.id == id }) else { return nil }
        let item = queue.remove(at: idx)
        if queue.isEmpty {
            try? FileManager.default.removeItem(at: queueURL)
        } else if let data = try? JSONEncoder().encode(queue) {
            try? data.write(to: queueURL, options: [.atomic])
        }
        // Clean up any staged files associated with this entry.
        for file in item.files {
            try? FileManager.default.removeItem(at: baseDirectoryURL.appendingPathComponent(file.filename))
        }
        return item
    }

    public func purgeAll() {
        let fm = FileManager.default
        if let items = try? fm.contentsOfDirectory(at: baseDirectoryURL, includingPropertiesForKeys: nil) {
            for url in items {
                try? fm.removeItem(at: url)
            }
        }
    }

    private func loadRawQueue() -> [ShareHandoffPayload] {
        guard let data = try? Data(contentsOf: queueURL),
              let decoded = try? JSONDecoder().decode([ShareHandoffPayload].self, from: data)
        else {
            return []
        }
        return decoded
    }
}

// MARK: - Instant Replay Diagnostic Digest & Validation (Closing Parity Audit)

public enum InstantReplayHelper {
    public static func digest(_ parts: String...) -> String {
        let joined = parts.joined(separator: "\n")
        let hash = SHA256.hash(data: Data(joined.utf8))
        return hash.map { String(format: "%02x", $0) }.joined()
    }

    /// Standard sanitized reconnect-window sample input matching `mobile/corebridge/chat_actions.go` (`replay.project`).
    public static func sampleReconnectReplayInput() -> ReplayInputDTO {
        ReplayInputDTO(
            events: [
                ReplayEventDTO(ms: 0, kind: "offline", ref: 0),
                ReplayEventDTO(ms: 140, kind: "queue_requested", ref: 0),
                ReplayEventDTO(ms: 1200, kind: "online", ref: 0),
                ReplayEventDTO(ms: 1550, kind: "seen", ref: 1),
            ],
            expected: 1
        )
    }
}
