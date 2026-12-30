import Foundation
import LingerCoreBridge

// MARK: - Work Identity Scope Key

/// Strict identity scope tying all in-memory & persisted drafts, approvals, room caches,
/// and recently opened documents to a single `(host, account, tenant, actor, demoMode)` tuple.
public struct WorkIdentityScopeKey: Equatable, Hashable, Sendable {
    public let hostId: String?
    public let accountId: String?
    public let tenantId: String?
    public let actorId: String?
    public let workspaceScope: String?
    public let demoMode: Bool
    public let nativeCoreActive: Bool

    public init(
        hostId: String?,
        accountId: String?,
        tenantId: String?,
        actorId: String?,
        demoMode: Bool,
        nativeCoreActive: Bool,
        workspaceScope: String? = nil
    ) {
        self.hostId = hostId
        self.accountId = accountId
        self.tenantId = tenantId
        self.actorId = actorId
        self.workspaceScope = workspaceScope
        self.demoMode = demoMode
        self.nativeCoreActive = nativeCoreActive
    }

    /// Target boundary identifier that stays stable across transient offline/reconnecting drops
    /// on the same computer & account, while changing whenever host, account, tenant, or demo mode changes.
    public var boundaryKey: String {
        let modeTag = demoMode ? "demo" : "live"
        let legacy = "\(modeTag)|\(hostId ?? "")|\(accountId ?? "")|\(tenantId ?? "")"
        guard let workspaceScope else { return legacy }
        return localKey("workspace", workspaceScope, legacy)
    }
}

public extension CoreScopeDTO {
    func identityScopeKey(nativeCoreActive: Bool) -> WorkIdentityScopeKey {
        let hid = activeHost?.id.trimmingCharacters(in: .whitespacesAndNewlines)
        let liveAcc = identity?.account?.id.trimmingCharacters(in: .whitespacesAndNewlines)
        let hostAcc = activeHost?.accountId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let acc = (liveAcc?.isEmpty == false ? liveAcc : nil) ?? (hostAcc?.isEmpty == false ? hostAcc : nil)
        let liveTid = tenantId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hostTid = activeHost?.tenantId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let tid = (liveTid?.isEmpty == false ? liveTid : nil) ?? (hostTid?.isEmpty == false ? hostTid : nil)
        let actor = currentActorId()
        return WorkIdentityScopeKey(
            hostId: hid?.isEmpty == false ? hid : nil,
            accountId: acc,
            tenantId: tid,
            actorId: actor.isEmpty ? nil : actor,
            demoMode: demoMode,
            nativeCoreActive: nativeCoreActive,
            workspaceScope: demoMode ? nil : workspaceScope
        )
    }
}

// MARK: - Draft Key Helpers (1:1 with Android ScopedDrafts.kt)

public func hostDraftPrefix(hostId: String) -> String {
    "draft.h.\(localKey("host", hostId))."
}

public func draftKey(target: String, roomId: String, hostId: String = "") -> String {
    let trimmedHost = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedHost.isEmpty {
        return "draft.\(localKey(target, roomId))"
    }
    return "\(hostDraftPrefix(hostId: trimmedHost))\(localKey(target, roomId))"
}

/// Strict in-memory isolation key for pending outbound draft review edits inside `ScopedDraftsStore`,
/// scoped by `(device, host, account, tenant, actor, room, decision, version, digest)`.
/// Never written to UserDefaults, SceneStorage, or disk restoration state.
public struct DecisionReviewDraftKey: Hashable, Sendable {
    public let deviceId: String
    public let hostId: String
    public let accountId: String
    public let tenantId: String
    public let actorId: String
    public let roomId: String
    public let decisionId: String
    public let version: Int64
    public let digest: String

    public init(
        deviceId: String,
        hostId: String,
        accountId: String,
        tenantId: String,
        actorId: String,
        roomId: String,
        decisionId: String,
        version: Int64,
        digest: String?
    ) {
        self.deviceId = deviceId
        self.hostId = hostId
        self.accountId = accountId
        self.tenantId = tenantId
        self.actorId = actorId
        self.roomId = roomId
        self.decisionId = decisionId
        self.version = version
        self.digest = digest ?? ""
    }

    public init(
        deviceId: String,
        scope: WorkIdentityScopeKey,
        roomId: String,
        decisionId: String,
        version: Int64,
        digest: String?
    ) {
        self.init(
            deviceId: deviceId,
            hostId: scope.hostId ?? (scope.demoMode ? "demo_host" : ""),
            accountId: scope.accountId ?? (scope.demoMode ? "demo_account" : ""),
            tenantId: scope.tenantId ?? (scope.demoMode ? "ten_demo" : ""),
            actorId: scope.actorId ?? (scope.demoMode ? "act_alex" : ""),
            roomId: roomId,
            decisionId: decisionId,
            version: version,
            digest: digest
        )
    }
}

/// Strictly in-memory pending outbound draft review state preserved across appearance toggles
/// and page round-trips within the same `(device, user, room, decision, version, digest)` scope.
public struct DecisionReviewDraft: Equatable, Sendable {
    public var isEditing: Bool
    public var isArmedForConfirmation: Bool
    public var revisedBody: String?
    public var revisedTo: [String]?
    public var revisedCc: [String]?
    public var revisedBcc: [String]?

    public init(
        isEditing: Bool = false,
        isArmedForConfirmation: Bool = false,
        revisedBody: String? = nil,
        revisedTo: [String]? = nil,
        revisedCc: [String]? = nil,
        revisedBcc: [String]? = nil
    ) {
        self.isEditing = isEditing
        self.isArmedForConfirmation = isArmedForConfirmation
        self.revisedBody = revisedBody
        self.revisedTo = revisedTo
        self.revisedCc = revisedCc
        self.revisedBcc = revisedBcc
    }

    public var hasRevisions: Bool {
        revisedBody != nil || revisedTo != nil || revisedCc != nil || revisedBcc != nil
    }
}

// MARK: - Keychain-Backed Scoped Drafts Store (Anti-Leak Isolation)

/// Isolates unsent drafts per `(host, account, tenant, room)` in `SecretStore` (iOS Keychain),
/// with debounced persistence, per-draft length cap, bounded LRU memory cache, and atomic cleanup
/// on host switch, unpair, and disconnect.
/// Also keeps pending outbound decision review edits strictly in memory keyed by
/// `(device, host, account, tenant, actor, room, decision, version, digest)` — never serialized
/// into unsafe state restoration or disk.
@MainActor
public final class ScopedDraftsStore {
    public static let defaultDebounceMs: UInt64 = 400
    public static let defaultMaxDraftChars: Int = 32_768
    public static let defaultMaxEditors: Int = 64
    public static let defaultMaxReviewDrafts: Int = 16

    private final class Editor {
        var text: String = ""
        var revision: UInt64 = 0
        var saveTask: Task<Void, Never>?
        var pendingText: String?
        var accessOrder: UInt64 = 0
    }

    private let secretStore: any SecretStore
    private let debounceMs: UInt64
    private let maxDraftChars: Int
    private let maxEditors: Int
    private var editors: [String: Editor] = [:]
    private var attachmentsByKey: [String: [ComposerUploadItem]] = [:]
    private var quoteMetaByKey: [String: PersistedDraftQuoteMeta] = [:]
    private var reviewDrafts: [DecisionReviewDraftKey: DecisionReviewDraft] = [:]
    private var reviewDraftOrder: [DecisionReviewDraftKey] = []
    private var accessCounter: UInt64 = 0

    public init(
        secretStore: any SecretStore = KeychainSecretStore(service: "dev.oldwinter.lingerx.ios.drafts"),
        debounceMs: UInt64 = defaultDebounceMs,
        maxDraftChars: Int = defaultMaxDraftChars,
        maxEditors: Int = defaultMaxEditors
    ) {
        self.secretStore = secretStore
        self.debounceMs = debounceMs
        self.maxDraftChars = maxDraftChars
        self.maxEditors = maxEditors
    }

    public var cachedEditorCount: Int {
        editors.count
    }

    public var cachedReviewDraftCount: Int {
        reviewDrafts.count
    }

    /// Reads an in-memory outbound review draft bound strictly to `(device, user, room, decision, version, digest)`.
    public func reviewDraft(for key: DecisionReviewDraftKey) -> DecisionReviewDraft? {
        guard !key.roomId.isEmpty, !key.decisionId.isEmpty, !key.actorId.isEmpty else { return nil }
        return reviewDrafts[key]
    }

    /// Stores or updates an in-memory outbound review draft without writing to disk or scene restoration state.
    public func saveReviewDraft(_ draft: DecisionReviewDraft?, for key: DecisionReviewDraftKey) {
        guard !key.roomId.isEmpty, !key.decisionId.isEmpty, !key.actorId.isEmpty else { return }
        guard let draft, draft.isEditing || draft.isArmedForConfirmation || draft.hasRevisions else {
            reviewDrafts.removeValue(forKey: key)
            reviewDraftOrder.removeAll { $0 == key }
            return
        }
        // Evict any stale version/digest entry for the same room + decision so old edits never linger.
        let staleKeys = reviewDrafts.keys.filter {
            $0.roomId == key.roomId && $0.decisionId == key.decisionId && $0 != key
        }
        for stale in staleKeys {
            reviewDrafts.removeValue(forKey: stale)
            reviewDraftOrder.removeAll { $0 == stale }
        }
        if reviewDrafts[key] == nil {
            if reviewDraftOrder.count >= Self.defaultMaxReviewDrafts, let oldest = reviewDraftOrder.first {
                reviewDraftOrder.removeFirst()
                reviewDrafts.removeValue(forKey: oldest)
            }
            reviewDraftOrder.append(key)
        }
        reviewDrafts[key] = draft
    }

    /// Atomically clears all in-memory outbound review drafts (invoked on host/account switch, lock, or disconnect).
    public func clearReviewDrafts() {
        reviewDrafts.removeAll()
        reviewDraftOrder.removeAll()
    }

    /// Removes review drafts belonging to a specific unpaired host.
    public func clearReviewDrafts(forHostId hostId: String) {
        guard !hostId.isEmpty else { return }
        let matching = reviewDrafts.keys.filter { $0.hostId == hostId }
        for k in matching {
            reviewDrafts.removeValue(forKey: k)
            reviewDraftOrder.removeAll { $0 == k }
        }
    }

    private func clampDraft(_ text: String) -> String {
        guard maxDraftChars > 0, text.utf16.count > maxDraftChars else { return text }
        var utf16Count = 0
        var result = ""
        for ch in text {
            let len = ch.utf16.count
            if utf16Count + len > maxDraftChars { break }
            result.append(ch)
            utf16Count += len
        }
        return result
    }

    private func readFromStore(key: String) -> String? {
        guard let data = try? secretStore.get(key: key) else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func writeToStore(key: String, text: String) {
        if text.isEmpty {
            try? secretStore.delete(key: key)
        } else {
            try? secretStore.set(key: key, value: Data(text.utf8))
        }
    }

    private func evictIfNeeded() {
        guard maxEditors > 0 else { return }
        while editors.count >= maxEditors {
            guard let oldest = editors.min(by: { $0.value.accessOrder < $1.value.accessOrder }) else {
                break
            }
            oldest.value.saveTask?.cancel()
            oldest.value.saveTask = nil
            if let pending = oldest.value.pendingText {
                writeToStore(key: oldest.key, text: pending)
                oldest.value.pendingText = nil
            }
            editors.removeValue(forKey: oldest.key)
        }
    }

    private func ensureEditor(for key: String) -> Editor {
        accessCounter &+= 1
        if let existing = editors[key] {
            existing.accessOrder = accessCounter
            return existing
        }
        evictIfNeeded()
        let ed = Editor()
        ed.accessOrder = accessCounter
        if let restored = readFromStore(key: key) {
            ed.text = clampDraft(restored)
        }
        editors[key] = ed
        return ed
    }

    public func open(key: String) -> String {
        ensureEditor(for: key).text
    }

    public func openAttachments(key: String) -> [ComposerUploadItem] {
        if let cached = attachmentsByKey[key] {
            return cached
        }
        let attKey = "\(key).attachments"
        guard let data = try? secretStore.get(key: attKey),
              let decoded = try? CoreBridgeCodec.decoder.decode([ComposerUploadItem].self, from: data)
        else {
            return []
        }
        attachmentsByKey[key] = decoded
        return decoded
    }

    public func setAttachments(key: String, attachments: [ComposerUploadItem]) {
        let attKey = "\(key).attachments"
        if attachments.isEmpty {
            attachmentsByKey.removeValue(forKey: key)
            try? secretStore.delete(key: attKey)
        } else {
            attachmentsByKey[key] = attachments
            if let data = try? CoreBridgeCodec.encoder.encode(attachments) {
                try? secretStore.set(key: attKey, value: data)
            }
        }
    }

    public func openQuoteMeta(key: String) -> PersistedDraftQuoteMeta? {
        if let cached = quoteMetaByKey[key] {
            return cached
        }
        let metaKey = "\(key).qmeta"
        guard let data = try? secretStore.get(key: metaKey),
              let decoded = try? CoreBridgeCodec.decoder.decode(PersistedDraftQuoteMeta.self, from: data),
              !decoded.isEmpty
        else {
            return nil
        }
        quoteMetaByKey[key] = decoded
        return decoded
    }

    public func setQuoteMeta(key: String, meta: PersistedDraftQuoteMeta?) {
        let metaKey = "\(key).qmeta"
        guard let meta, !meta.isEmpty else {
            quoteMetaByKey.removeValue(forKey: key)
            try? secretStore.delete(key: metaKey)
            return
        }
        quoteMetaByKey[key] = meta
        if let data = try? CoreBridgeCodec.encoder.encode(meta) {
            try? secretStore.set(key: metaKey, value: data)
        }
    }

    public func edit(key: String, text: String) {
        let bounded = clampDraft(text)
        let editor = ensureEditor(for: key)
        editor.text = bounded
        editor.revision &+= 1
        let targetRev = editor.revision
        editor.pendingText = bounded
        editor.saveTask?.cancel()

        if debounceMs == 0 {
            writeToStore(key: key, text: bounded)
            editor.pendingText = nil
            editor.saveTask = nil
            return
        }

        let delayNs = debounceMs * 1_000_000
        editor.saveTask = Task { [weak self, weak editor] in
            try? await Task.sleep(nanoseconds: delayNs)
            guard !Task.isCancelled, let self, let editor, editor.revision == targetRev else { return }
            self.writeToStore(key: key, text: bounded)
            if editor.revision == targetRev {
                editor.pendingText = nil
                editor.saveTask = nil
            }
        }
    }

    /// Optimistically clears the editor on send; returns a completion closure that restores
    /// the original draft on failure while never letting a late success clobber newer user input.
    public func beginSending(key: String) -> @MainActor (Bool) -> Void {
        let editor = ensureEditor(for: key)
        let original = editor.text
        editor.revision &+= 1
        let sentRev = editor.revision
        editor.saveTask?.cancel()
        editor.saveTask = nil
        // A switch or eviction can retire the editor before the receipt.
        // Keep its debounced text available to flush until delivery succeeds.
        editor.text = ""

        return { [weak self, weak editor] succeeded in
            guard let self, let editor, editor.revision == sentRev else { return }
            if succeeded {
                editor.revision &+= 1
                editor.saveTask?.cancel()
                editor.saveTask = nil
                editor.pendingText = nil
                self.writeToStore(key: key, text: "")
                self.setQuoteMeta(key: key, meta: nil)
            } else {
                editor.text = original
                if !original.isEmpty {
                    editor.pendingText = nil
                    self.writeToStore(key: key, text: original)
                }
            }
        }
    }

    /// Persists all pending debounced drafts immediately without clearing memory.
    public func flush() {
        for (key, editor) in editors {
            guard let pending = editor.pendingText else { continue }
            editor.saveTask?.cancel()
            editor.saveTask = nil
            editor.pendingText = nil
            writeToStore(key: key, text: pending)
        }
    }

    /// Flushes dirty drafts to secure storage and atomically drops all in-memory editor caches
    /// (invoked on host/account switch so zero in-memory text or attachments carry across targets).
    public func clearMemory() {
        for (key, editor) in editors {
            editor.revision &+= 1
            editor.saveTask?.cancel()
            editor.saveTask = nil
            if let pending = editor.pendingText {
                writeToStore(key: key, text: pending)
                editor.pendingText = nil
            }
        }
        editors.removeAll()
        attachmentsByKey.removeAll()
        quoteMetaByKey.removeAll()
        clearReviewDrafts()
    }

    /// Cancels pending debounced saves and deletes both in-memory & persisted drafts for a host prefix (unpair).
    public func clearPrefix(_ prefix: String) {
        guard !prefix.isEmpty else { return }
        for (key, editor) in editors where key.hasPrefix(prefix) {
            editor.revision &+= 1
            editor.saveTask?.cancel()
            editor.saveTask = nil
            editor.pendingText = nil
            editors.removeValue(forKey: key)
        }
        for key in attachmentsByKey.keys where key.hasPrefix(prefix) {
            attachmentsByKey.removeValue(forKey: key)
        }
        for key in quoteMetaByKey.keys where key.hasPrefix(prefix) {
            quoteMetaByKey.removeValue(forKey: key)
        }
        clearReviewDrafts()
        try? secretStore.deleteByPrefix(prefix)
    }

    /// Cancels pending saves and wipes all in-memory & persisted drafts (disconnect / sign-out).
    public func clearAll() {
        for editor in editors.values {
            editor.revision &+= 1
            editor.saveTask?.cancel()
            editor.saveTask = nil
            editor.pendingText = nil
        }
        editors.removeAll()
        attachmentsByKey.removeAll()
        quoteMetaByKey.removeAll()
        clearReviewDrafts()
        try? secretStore.clearAll()
    }
}

// MARK: - In-Memory Pending Approval / Review Edits Store

/// Keeps pending outbound draft review edits strictly in memory across Light/Dark appearance
/// changes, wiping atomically on scope change, lock, or version/digest mutation.
@MainActor
public final class ReviewEditsStore {
    public struct Key: Hashable, Sendable {
        public let roomId: String
        public let decisionId: String
        public init(roomId: String, decisionId: String) {
            self.roomId = roomId
            self.decisionId = decisionId
        }
    }

    public struct Entry: Equatable, Sendable {
        public let version: Int64
        public let digest: String?
        public var isEditing: Bool
        public var revisedBody: String?
    }

    private var activeScope: WorkIdentityScopeKey?
    private var entries: [Key: Entry] = [:]
    private var insertionOrder: [Key] = []
    private let maxEntries = 16

    public init() {}

    public var count: Int { entries.count }

    public func syncScope(_ scope: WorkIdentityScopeKey, allowed: Bool) {
        if !allowed || activeScope != scope {
            clearAll()
            activeScope = allowed ? scope : nil
        }
    }

    public func setRevisedBody(
        roomId: String,
        decisionId: String,
        version: Int64,
        digest: String?,
        body: String?
    ) {
        guard activeScope != nil, !roomId.isEmpty, !decisionId.isEmpty else { return }
        let key = Key(roomId: roomId, decisionId: decisionId)
        if entries[key] == nil {
            if insertionOrder.count >= maxEntries, let oldest = insertionOrder.first {
                insertionOrder.removeFirst()
                entries.removeValue(forKey: oldest)
            }
            insertionOrder.append(key)
        }
        entries[key] = Entry(version: version, digest: digest, isEditing: body != nil, revisedBody: body)
    }

    public func entry(roomId: String, decisionId: String, version: Int64, digest: String?) -> Entry? {
        let key = Key(roomId: roomId, decisionId: decisionId)
        guard let existing = entries[key], existing.version == version, existing.digest == digest else {
            return nil
        }
        return existing
    }

    public func clearAll() {
        entries.removeAll()
        insertionOrder.removeAll()
        activeScope = nil
    }
}

// MARK: - Atomic Multi-Host / Multi-Account Isolation Coordinator

public enum IsolationResetReason: Equatable, Sendable {
    case hostSwitched
    case accountChanged
    case hostUnpaired(String)
    case disconnected
    case demoModeToggled
}

/// Central anti-leak isolation barrier guaranteeing zero residual session caches, unsent drafts,
/// pending approval edits, or recently opened document records across computer/account switches.
@MainActor
public final class AccountIsolationCoordinator {
    public private(set) var activeScope: WorkIdentityScopeKey?
    public private(set) var roomMessagesCache: [String: [String]] = [:]
    public private(set) var pendingApprovalStates: [String: String] = [:]
    public private(set) var recentOpenedDocumentIDs: [String] = []
    public private(set) var recentDocumentImages: [String: RecentDocumentImage] = [:]
    public private(set) var recentSearchQueries: [String] = []
    public private(set) var terminalStreamAddresses: Set<String> = []
    public private(set) var workspaceCachedIDs: Set<String> = []
    public private(set) var liveOpsFilterState: LiveOpsFilterState = LiveOpsFilterState()
    public private(set) var liveOpsCachedRunIDs: Set<String> = []
    public private(set) var liveOpsSelectedComputerId: String?
    public private(set) var workActiveSegment: WorkSegmentKey = .issues
    public private(set) var workIssueFilter: WorkIssueFilter = .active
    public private(set) var workRoutineRoomFilter: String = ""
    public private(set) var workCachedIssueIDs: Set<String> = []
    public private(set) var workCachedRoutineIDs: Set<String> = []
    public private(set) var workPocketDraftDirty: Bool = false
    public private(set) var helpersCachedIDs: Set<String> = []
    public private(set) var quickTalkUnsentDraft: String = ""
    public private(set) var pinnedWidgetCachedIDs: Set<String> = []
    public private(set) var briefingCachedSessionID: String?
    public private(set) var activeVoiceSessionID: String?
    public private(set) var settingsDepthCachedScope: String?
    public let profilePortraitCache: ScopedProfilePortraitCache
    public var onPurgeExtensionSnapshots: (() -> Void)?
    public let scopedDrafts: ScopedDraftsStore
    public let reviewEdits: ReviewEditsStore

    public init(
        scopedDrafts: ScopedDraftsStore = ScopedDraftsStore(),
        reviewEdits: ReviewEditsStore = ReviewEditsStore(),
        profilePortraitCache: ScopedProfilePortraitCache = ScopedProfilePortraitCache()
    ) {
        self.scopedDrafts = scopedDrafts
        self.reviewEdits = reviewEdits
        self.profilePortraitCache = profilePortraitCache
    }

    /// Records cached room messages for the active scope (used by Wave 3+ chat and verified by isolation tests).
    public func cacheRoomMessages(_ messages: [String], roomId: String) {
        roomMessagesCache[roomId] = messages
    }

    /// Records a pending approval UI state (e.g. expanded/armed decision ID).
    public func recordPendingApprovalState(decisionId: String, state: String) {
        pendingApprovalStates[decisionId] = state
    }

    /// Records a recently opened document ID and optional strictly scoped image thumbnail metadata.
    public func recordRecentDocument(_ docId: String, image: RecentDocumentImage? = nil) {
        let cleanId = docId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return }
        recentOpenedDocumentIDs.removeAll { $0 == cleanId }
        recentOpenedDocumentIDs.insert(cleanId, at: 0)
        if recentOpenedDocumentIDs.count > RecentDocumentsPolicy.maxRecentCount {
            recentOpenedDocumentIDs = Array(recentOpenedDocumentIDs.prefix(RecentDocumentsPolicy.maxRecentCount))
        }
        let keep = Set(recentOpenedDocumentIDs)
        recentDocumentImages = recentDocumentImages.filter { $0.key != cleanId && keep.contains($0.key) }
        if let image {
            recentDocumentImages[cleanId] = image
        }
    }

    /// Removes a deleted or revoked document immediately from Recent Documents & thumbnail cache.
    public func removeRecentDocument(_ docId: String) {
        recentOpenedDocumentIDs.removeAll { $0 == docId }
        recentDocumentImages.removeValue(forKey: docId)
    }

    /// Records a recent global search query scoped strictly to the active host/account session.
    public func recordRecentSearchQuery(_ query: String) {
        recentSearchQueries = GlobalSearchEngine.insertRecentQuery(query, into: recentSearchQueries)
    }

    /// Removes a single query from recent search history.
    public func removeRecentSearchQuery(_ query: String) {
        recentSearchQueries.removeAll { $0 == query }
    }

    /// Clears recent search history for the active session.
    public func clearRecentSearchQueries() {
        recentSearchQueries.removeAll()
    }

    /// Records active terminal session addresses and workspace IDs for atomic cleanup on switch.
    public func recordDevToolsState(
        terminalAddress: String? = nil,
        workspaceIDs: [String]? = nil
    ) {
        if let addr = terminalAddress?.trimmingCharacters(in: .whitespacesAndNewlines), !addr.isEmpty {
            terminalStreamAddresses.insert(addr)
        }
        if let ids = workspaceIDs {
            workspaceCachedIDs.formUnion(ids.filter { !$0.isEmpty })
        }
    }

    /// Records Live Ops filter state, cached run watch IDs, and selected compute target for the active scope
    /// so cross-host or cross-account transitions wipe them atomically.
    public func recordLiveOpsState(
        filterState: LiveOpsFilterState? = nil,
        cachedRunId: String? = nil,
        selectedComputerId: String? = nil
    ) {
        if let filterState {
            liveOpsFilterState = filterState
        }
        if let cachedRunId, !cachedRunId.isEmpty {
            liveOpsCachedRunIDs.insert(cachedRunId)
        }
        if let selectedComputerId {
            liveOpsSelectedComputerId = selectedComputerId.isEmpty ? nil : selectedComputerId
        }
    }

    /// Records Work Center filter state, cached issue/routine IDs, and pocket dirty flag so
    /// cross-host or cross-account transitions wipe them atomically.
    public func recordWorkState(
        segment: WorkSegmentKey? = nil,
        issueFilter: WorkIssueFilter? = nil,
        routineRoomFilter: String? = nil,
        cachedIssueIDs: [String]? = nil,
        cachedRoutineIDs: [String]? = nil,
        pocketDraftDirty: Bool? = nil
    ) {
        if let segment { workActiveSegment = segment }
        if let issueFilter { workIssueFilter = issueFilter }
        if let routineRoomFilter { workRoutineRoomFilter = routineRoomFilter }
        if let cachedIssueIDs { workCachedIssueIDs.formUnion(cachedIssueIDs.filter { !$0.isEmpty }) }
        if let cachedRoutineIDs { workCachedRoutineIDs.formUnion(cachedRoutineIDs.filter { !$0.isEmpty }) }
        if let pocketDraftDirty { workPocketDraftDirty = pocketDraftDirty }
    }

    /// Records cached Helpers IDs for the active scope so host switches never leak helpers across targets.
    public func recordHelpersState(cachedHelperIDs: [String]) {
        helpersCachedIDs.formUnion(cachedHelperIDs.filter { !$0.isEmpty })
    }

    /// Records Wave 8 QuickTalk unsent draft, Pinned Cards IDs, Briefing session ID, and Voice session ID
    /// so cross-host or cross-account switches atomically clear all companion surfaces.
    public func recordVoiceAndCompanionState(
        quickTalkDraft: String? = nil,
        pinnedWidgetIDs: [String]? = nil,
        briefingSessionID: String?? = nil,
        activeVoiceSessionID: String?? = nil
    ) {
        if let quickTalkDraft {
            self.quickTalkUnsentDraft = quickTalkDraft
        }
        if let pinnedWidgetIDs {
            self.pinnedWidgetCachedIDs = Set(pinnedWidgetIDs.filter { !$0.isEmpty })
        }
        if let briefingSessionID {
            self.briefingCachedSessionID = briefingSessionID
        }
        if let activeVoiceSessionID {
            self.activeVoiceSessionID = activeVoiceSessionID
        }
    }

    /// Records the active scope key that last populated Settings Depth screens so host/account
    /// switches can detect and wipe stale profile/rules/integrations/privacy caches atomically.
    public func recordSettingsDepthScope(_ scopeKey: String?) {
        settingsDepthCachedScope = scopeKey
    }

    /// Synchronizes isolation state with a new `CoreScopeDTO`.
    /// - Returns `true` if a boundary transition occurred and caches were atomically purged.
    /// - Offline / reconnecting transitions on the **same** `(host, account, tenant)` preserve
    ///   unsent drafts and in-progress context so users never lose unsubmitted work.
    @discardableResult
    public func reconcile(
        with nextScope: WorkIdentityScopeKey,
        biometricLocked: Bool
    ) -> Bool {
        guard let previous = activeScope else {
            activeScope = nextScope
            reviewEdits.syncScope(nextScope, allowed: !biometricLocked)
            return false
        }

        if previous.boundaryKey != nextScope.boundaryKey {
            purgeInMemoryCaches(clearPersistedDrafts: false)
            activeScope = nextScope
            reviewEdits.syncScope(nextScope, allowed: !biometricLocked)
            return true
        }

        activeScope = nextScope
        if biometricLocked {
            scopedDrafts.clearReviewDrafts()
        }
        reviewEdits.syncScope(nextScope, allowed: !biometricLocked)
        return false
    }

    /// Explicit atomic reset invoked during host switch, unpair, disconnect, or account change.
    public func reset(reason: IsolationResetReason) {
        switch reason {
        case .hostSwitched, .accountChanged, .demoModeToggled:
            purgeInMemoryCaches(clearPersistedDrafts: false)
        case .hostUnpaired(let hostId):
            purgeInMemoryCaches(clearPersistedDrafts: false)
            scopedDrafts.clearPrefix(hostDraftPrefix(hostId: hostId))
        case .disconnected:
            purgeInMemoryCaches(clearPersistedDrafts: true)
            activeScope = nil
        }
    }

    private func purgeInMemoryCaches(clearPersistedDrafts: Bool) {
        roomMessagesCache.removeAll()
        pendingApprovalStates.removeAll()
        recentOpenedDocumentIDs.removeAll()
        recentDocumentImages.removeAll()
        recentSearchQueries.removeAll()
        terminalStreamAddresses.removeAll()
        workspaceCachedIDs.removeAll()
        liveOpsFilterState = LiveOpsFilterState()
        liveOpsCachedRunIDs.removeAll()
        liveOpsSelectedComputerId = nil
        workActiveSegment = .issues
        workIssueFilter = .active
        workRoutineRoomFilter = ""
        workCachedIssueIDs.removeAll()
        workCachedRoutineIDs.removeAll()
        workPocketDraftDirty = false
        helpersCachedIDs.removeAll()
        quickTalkUnsentDraft = ""
        pinnedWidgetCachedIDs.removeAll()
        briefingCachedSessionID = nil
        activeVoiceSessionID = nil
        settingsDepthCachedScope = nil
        profilePortraitCache.clear()
        onPurgeExtensionSnapshots?()
        reviewEdits.clearAll()
        if clearPersistedDrafts {
            scopedDrafts.clearAll()
        } else {
            scopedDrafts.clearMemory()
        }
    }
}
