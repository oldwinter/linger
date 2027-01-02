import CryptoKit
import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import Observation
import UIKit
import UserNotifications

enum AttachmentCommand: String, Sendable {
    case download = "attachments.download"
    case resume = "attachments.resume"
    case pause = "attachments.pause"
    case cancel = "attachments.cancel"
}

struct AttachmentProgress: Decodable, Sendable {
    let scope: String
    let generation: UInt64
    let id: UInt64
    let version: String
    let state: String
    let downloaded: Int64
    let total: Int64
    let percent: Int
    let cacheHit: Bool
    let path: String?
    let code: String?

    enum CodingKeys: String, CodingKey {
        case scope = "workspace_scope"
        case generation = "workspace_generation"
        case id = "download_id"
        case version = "document_version_id"
        case downloaded = "downloaded_bytes"
        case total = "total_bytes"
        case cacheHit = "cache_hit"
        case path = "relative_path"
        case state, percent, code
    }
}

enum AttachmentPresentation {
    case inlineImage, legacyFile, download
}

extension MessageAttachmentDTO {
    var presentation: AttachmentPresentation {
        let legacy = sha256.isEmpty && available != true
        if isImage && (legacy || available == true) && (localPreviewPath != nil || contentPath != nil) {
            return .inlineImage
        }
        return legacy ? .legacyFile : .download
    }

    var downloadable: Bool {
        available == true && !documentVersionId.isEmpty && (0 ... 512 * 1024 * 1024).contains(sizeBytes)
            && sha256.utf8.count == 64 && sha256.utf8.allSatisfy { (48 ... 57).contains($0) || (97 ... 102).contains($0) }
    }
}

struct AttachmentTransfer: Sendable {
    enum Phase: Int, Sendable {
        case queued, downloading, verifying, paused, cached, failed, canceled
        var active: Bool { self == .queued || self == .downloading || self == .verifying }
    }

    let file: MessageAttachmentDTO
    let previousID: UInt64
    let attempt = UUID()
    var phase = Phase.queued
    var pendingStop: AttachmentCommand?
    var id: UInt64 = 0
    var downloaded: Int64 = 0
    var total: Int64
    var percent = 0
    var path: String?

    func matches(_ other: MessageAttachmentDTO) -> Bool {
        other.available == true && other.documentVersionId == file.documentVersionId
            && other.sha256 == file.sha256 && other.sizeBytes == file.sizeBytes
    }

    func detail(_ language: AppLanguagePreference) -> String {
        let bytes = formatAttachmentSize(downloaded)
        guard total > 0 else { return bytes }
        return TownL10n.format("attachment_transfer_progress", language: language, bytes, formatAttachmentSize(total), Int64(percent))
    }

    func notificationContent(language: AppLanguagePreference) -> UNNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = TownL10n.string("attachment_transfer_channel", language: language)
        content.body = detail(language)
        content.interruptionLevel = .passive
        return content
    }

    func verifiedURL(cache: String, scope: String) -> URL? {
        guard phase == .cached, !cache.isEmpty, !scope.isEmpty, let path else { return nil }
        func digest(_ text: String) -> String {
            SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
        }
        let key = digest("\(file.documentVersionId)\0\(file.sha256)\0\(file.sizeBytes)")
        guard path == "media/attachments-v1-\(digest(scope))/\(key)" else { return nil }
        let root = URL(fileURLWithPath: cache, isDirectory: true).resolvingSymlinksInPath()
        let url = root.appendingPathComponent(path)
        guard url.resolvingSymlinksInPath().path == url.path,
              let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
              attributes[.type] as? FileAttributeType == .typeRegular,
              (attributes[.size] as? NSNumber)?.int64Value == file.sizeBytes else { return nil }
        return url
    }
}

// UIKit retains the expiration closure independently of the store. The handle
// belongs to one background interval and may be ended only once.
@MainActor
private final class AttachmentBackgroundTask {
    var id: UIBackgroundTaskIdentifier = .invalid
    var pending: Set<UUID>?
    let endTask: @MainActor (UIBackgroundTaskIdentifier) -> Void

    init(end: @escaping @MainActor (UIBackgroundTaskIdentifier) -> Void) {
        endTask = end
    }

    func end() {
        let token = id
        id = .invalid
        if token != .invalid { endTask(token) }
    }
}

@MainActor
@Observable
final class AttachmentDownloads {
    private(set) var transfers: [String: AttachmentTransfer] = [:]
    private(set) var revoked: Set<String> = []
    private var background: AttachmentBackgroundTask?
    private(set) var lastPosted: [UUID: TimeInterval] = [:]
    private let noticePrefix = "linger.attachment.\(UUID())."

    // The OS can retain local notifications after terminating a background transfer.
    func removePreviousSessionNotices() {
        let center = UNUserNotificationCenter.current()
        let previous: @Sendable (String) -> Bool = { [noticePrefix] id in
            id.hasPrefix("linger.attachment.") && !id.hasPrefix(noticePrefix)
        }
        center.getPendingNotificationRequests { requests in
            let ids = requests.map(\.identifier).filter(previous)
            if !ids.isEmpty { UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ids) }
        }
        center.getDeliveredNotifications { notices in
            let ids = notices.map(\.request.identifier).filter(previous)
            if !ids.isEmpty { UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids) }
        }
    }

    func reset() {
        for row in transfers.values { dismiss(row) }
        transfers.removeAll()
        revoked.removeAll()
        endBackgroundTask()
    }

    @discardableResult
    func send(
        _ command: AttachmentCommand, file: MessageAttachmentDTO, workspace: WorkspaceLease, store: LingerAppStore
    ) -> Task<Void, Never>? {
        let key = file.documentVersionId
        guard workspace === store.attachmentWorkspace, workspace.scope != nil,
              store.core.workspaceVerified == true, file.downloadable, !revoked.contains(key) else { return nil }
        let old = transfers[key]
        guard old?.matches(file) != false else { return nil }
        var payload: [String: JSONValue] = ["document_version_id": .string(key)]
        switch command {
        case .download, .resume:
            if command == .resume {
                guard old?.phase == .paused else { return nil }
            } else if let old, old.phase != .failed && old.phase != .canceled {
                return nil
            }
            payload["sha256"] = .string(file.sha256)
            payload["available"] = .bool(true)
            payload["size_bytes"] = .integer(file.sizeBytes)
            transfers[key] = AttachmentTransfer(
                file: file, previousID: max(old?.previousID ?? 0, old?.id ?? 0), total: file.sizeBytes
            )
        case .pause, .cancel:
            guard let old, old.phase.active || (command == .cancel && old.phase == .paused) else { return nil }
            if old.id == 0 {
                if old.pendingStop != .cancel { transfers[key]?.pendingStop = command }
                return nil
            }
        }
        guard let attempt = transfers[key]?.attempt else { return nil }
        let isStop = command == .pause || command == .cancel
        let expiration = isStop && background?.pending != nil ? background : nil
        return Task { [weak store] in
            defer {
                if let expiration, expiration === background,
                   expiration.pending?.remove(attempt) != nil, expiration.pending?.isEmpty == true {
                    endBackgroundTask()
                }
            }
            guard let store, workspace === store.attachmentWorkspace, transfers[key]?.attempt == attempt else { return }
            let response = await store.dispatchWorkspace(type: command.rawValue, payload: .object(payload), workspace: workspace)
            guard workspace === store.attachmentWorkspace, let current = transfers[key], current.attempt == attempt else { return }
            if response.ok, let progress = try? response.data?.decode(AttachmentProgress.self) {
                accept(progress, store: store)
            } else if !response.ok, response.code == "DOWNLOAD_NOT_FOUND", isStop {
                if current.phase.active {
                    // Go removed the writer before the terminal progress event reached the UI.
                    return
                }
                if command == .cancel && current.phase == .paused {
                    cancel(current)
                }
            } else if command == .pause, current.phase.active, !Self.isRevocationCode(response.code) {
                // Transient pause failure leaves the Go writer running; keep active tracking alive.
                return
            } else if current.phase.active || current.phase == .paused && command == .cancel {
                fail(current, code: response.code)
            }
        }
    }

    func accept(_ progress: AttachmentProgress, store: LingerAppStore) {
        guard let workspace = store.attachmentWorkspace,
              progress.scope == workspace.scope, progress.generation == workspace.generation,
              var row = transfers[progress.version], progress.id > row.previousID,
              row.id == 0 || row.id == progress.id,
              row.phase.active || (row.phase == .paused && progress.state == "canceled") else { return }
        row.id = progress.id
        let next: AttachmentTransfer.Phase
        switch progress.cacheHit ? "cache_hit" : progress.state {
        case "queued": next = .queued
        case "downloading": next = .downloading
        case "verifying": next = .verifying
        case "paused": next = .paused
        case "canceled": next = .canceled
        case "completed", "cached", "cache_hit":
            next = .cached
            row.path = progress.path
        case "failed":
            fail(row, code: progress.code)
            return
        default: return
        }
        // The original action reply may arrive after newer or terminal events.
        if next.active && (next.rawValue < row.phase.rawValue || progress.downloaded < row.downloaded) { return }
        row.phase = next
        row.downloaded = max(0, progress.downloaded)
        row.total = progress.total
        row.percent = min(100, max(0, progress.percent))
        if next == .cached && row.verifiedURL(cache: store.coreCacheDirPath, scope: progress.scope) == nil {
            fail(row, code: nil)
            return
        }
        let pending = row.pendingStop
        row.pendingStop = nil
        transfers[progress.version] = row
        if next.active {
            if let pending { send(pending, file: row.file, workspace: workspace, store: store) }
            if let background, background.pending == nil { post(row, language: store.languagePreference) }
        } else {
            finish(row)
        }
    }

    private static func isRevocationCode(_ code: String?) -> Bool {
        switch code {
        case "UNAUTHORIZED", "WORKSPACE_CHANGED", "BIOMETRIC_LOCKED", "401", "4403", "FORBIDDEN", "NOT_FOUND", "403", "404":
            return true
        default:
            return false
        }
    }

    private func cancel(_ row: AttachmentTransfer) {
        let key = row.file.documentVersionId
        guard transfers[key]?.attempt == row.attempt else { return }
        var canceled = row
        canceled.phase = .canceled
        canceled.path = nil
        canceled.pendingStop = nil
        transfers[key] = canceled
        finish(canceled)
    }

    func fail(_ row: AttachmentTransfer, code: String?) {
        let key = row.file.documentVersionId
        guard transfers[key]?.attempt == row.attempt else { return }
        switch code {
        case "UNAUTHORIZED", "WORKSPACE_CHANGED", "BIOMETRIC_LOCKED", "401", "4403":
            reset()
        case "FORBIDDEN", "NOT_FOUND", "403", "404":
            let blocked = revoked.union([key])
            reset()
            revoked = blocked
        default:
            var failed = row
            failed.phase = .failed
            failed.path = nil
            transfers[key] = failed
            finish(failed)
        }
    }

    private func finish(_ row: AttachmentTransfer) {
        dismiss(row)
        if background?.pending == nil, !transfers.values.contains(where: { $0.phase.active }) { endBackgroundTask() }
    }

    func enterBackground(
        store: LingerAppStore,
        begin: (@escaping @MainActor @Sendable () -> Void) -> UIBackgroundTaskIdentifier = {
            UIApplication.shared.beginBackgroundTask(withName: "attachments", expirationHandler: $0)
        },
        end: @escaping @MainActor (UIBackgroundTaskIdentifier) -> Void = { UIApplication.shared.endBackgroundTask($0) }
    ) {
        let active = transfers.values.filter { $0.phase.active }
        guard !active.isEmpty, background == nil, let workspace = store.attachmentWorkspace else { return }
        let task = AttachmentBackgroundTask(end: end)
        background = task
        let expire: @MainActor @Sendable () -> Void = { [weak self, weak store] in
            guard let self, self.background === task else { task.end(); return }
            guard let store, workspace === store.attachmentWorkspace else { self.enterForeground(); return }
            self.expire(task, workspace: workspace, store: store)
        }
        task.id = begin(expire)
        guard task.id != .invalid else { expire(); return }
        for row in active { post(row, language: store.languagePreference) }
    }

    private func expire(_ task: AttachmentBackgroundTask, workspace: WorkspaceLease, store: LingerAppStore) {
        guard task.pending == nil else { return }
        for row in transfers.values { dismiss(row) }
        let active = transfers.values.filter { $0.phase.active }
        guard !active.isEmpty else { endBackgroundTask(); return }
        // Each stop removes its attempt only after the awaited RPC returns, including
        // queued writers that receive their ID during expiration. Bound even a stuck bridge.
        task.pending = Set(active.map(\.attempt))
        for row in active {
            send(.pause, file: row.file, workspace: workspace, store: store)
        }
        Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(1500))
            if self?.background === task { self?.endBackgroundTask() }
            else { task.end() }
        }
    }

    func enterForeground() {
        for row in transfers.values { dismiss(row) }
        endBackgroundTask()
    }

    private func endBackgroundTask() {
        let task = background
        background = nil
        task?.end()
    }

    private func post(_ row: AttachmentTransfer, language: AppLanguagePreference) {
        let now = ProcessInfo.processInfo.systemUptime
        if let last = lastPosted[row.attempt], now - last < 5 { return }
        lastPosted[row.attempt] = now
        let identifier = noticePrefix + row.attempt.uuidString
        Task { [weak self] in
            let center = UNUserNotificationCenter.current()
            let settings = await center.notificationSettings()
            guard let self, lastPosted[row.attempt] == now,
                  settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { return }
            let request = UNNotificationRequest(
                identifier: identifier, content: row.notificationContent(language: language), trigger: nil
            )
            try? await center.add(request)
            if lastPosted[row.attempt] == nil { removeNotice(identifier) }
        }
    }

    private func dismiss(_ row: AttachmentTransfer) {
        if lastPosted.removeValue(forKey: row.attempt) != nil {
            removeNotice(noticePrefix + row.attempt.uuidString)
        }
    }

    private func removeNotice(_ identifier: String) {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [identifier])
        center.removeDeliveredNotifications(withIdentifiers: [identifier])
    }
}
