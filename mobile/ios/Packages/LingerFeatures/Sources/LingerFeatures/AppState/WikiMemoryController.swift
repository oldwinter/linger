import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Feature controller for Library's Personal Wiki (Knowledge Graph + page detail)
/// and Memory (Daily/Weekly/Meeting journals, active Voice Capture live transcript
/// polling, Stop/Retry recovery, recorded audio playback fetch, and Meeting Q&A + Send to Task).
@MainActor
@Observable
public final class WikiMemoryController {
    private static let transcriptPageSize = 100

    // Personal Wiki state
    public var wikiLoaded: Bool = false
    public var wikiLoading: Bool = false
    public var wikiRefreshing: Bool = false
    public var wikiError: String?
    public var wikiInfo: PersonalWikiDTO?
    public var wikiGraph: WikiGraphDataDTO?
    public var wikiDocuments: [DocItemDTO] = []
    public var wikiPreviewCount: Int = 0
    public var selectedWikiCategory: String = ""
    public var wikiViewMode: WikiViewMode = .graph
    public var selectedWikiNodeId: String?
    public var wikiPageSheetOpen: Bool = false
    public var wikiPageLoading: Bool = false
    public var wikiPageError: String?
    public var activeWikiPage: WikiPageResultDTO?

    // Memory Journals state
    public var memoryLoaded: Bool = false
    public var memoryLoading: Bool = false
    public var memoryError: String?
    public var memoryItems: [PersonalMemoryEntryDTO] = []
    public var activeCapture: VoiceCaptureDTO?
    public var activeRoomName: String = ""
    public var memoryFilter: MemoryFilterKind = .all
    public var memoryDetailOpen: Bool = false
    public var memoryDetailLoading: Bool = false
    public var memoryDetailError: String?
    public var memoryDetailEntry: PersonalMemoryEntryDTO?

    // Voice Capture sheet state
    public var captureOpen: Bool = false
    public var captureId: String = ""
    public var captureLoading: Bool = false
    public var captureBusy: Bool = false
    public var capturePolling: Bool = false
    public var captureError: String?
    public var captureDetail: VoiceCaptureDTO?
    public var captureTranscripts: [VoiceTranscriptEventDTO] = []
    public var capturePartialTranscript: String = ""
    public var captureQuestions: [VoiceCaptureQuestionDTO] = []
    public var sendingQuestionIds: Set<String> = []
    public var captureAudioLoading: Bool = false
    public var captureAudioPath: String?
    public var captureAudioMime: String = ""
    public var captureAudioBytes: Int64 = 0
    public var captureAudioError: String?

    private let bridge: any CoreBridgeClient
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private var boundScopeKey: WorkIdentityScopeKey?
    private var pollTask: Task<Void, Never>?
    private var wikiPageSeq: UInt64 = 0
    private var memoryDetailSeq: UInt64 = 0
    private var captureSeq: UInt64 = 0
    private var transcriptTail: VoiceTranscriptEventDTO?
    private var hasMoreTranscripts: Bool = false

    public init(
        bridge: any CoreBridgeClient,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void
    ) {
        self.bridge = bridge
        self.languageProvider = languageProvider
        self.onToast = onToast
    }

    public var wikiPageCount: Int {
        if !wikiDocuments.isEmpty { return wikiDocuments.count }
        return wikiGraph?.nodes.count ?? 0
    }

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            reset()
        }
        boundScopeKey = scope
    }

    public func reset() {
        stopTranscriptPolling()
        wikiPageSeq &+= 1
        memoryDetailSeq &+= 1
        captureSeq &+= 1
        wikiLoaded = false
        wikiLoading = false
        wikiRefreshing = false
        wikiError = nil
        wikiInfo = nil
        wikiGraph = nil
        wikiDocuments = []
        wikiPreviewCount = 0
        selectedWikiCategory = ""
        wikiViewMode = .graph
        selectedWikiNodeId = nil
        wikiPageSheetOpen = false
        wikiPageLoading = false
        wikiPageError = nil
        activeWikiPage = nil

        memoryLoaded = false
        memoryLoading = false
        memoryError = nil
        memoryItems = []
        activeCapture = nil
        activeRoomName = ""
        memoryFilter = .all
        memoryDetailOpen = false
        memoryDetailLoading = false
        memoryDetailError = nil
        memoryDetailEntry = nil

        resetCaptureSheet()
    }

    private func resetCaptureSheet() {
        captureOpen = false
        captureId = ""
        captureLoading = false
        captureBusy = false
        capturePolling = false
        captureError = nil
        captureDetail = nil
        captureTranscripts = []
        transcriptTail = nil
        hasMoreTranscripts = false
        capturePartialTranscript = ""
        captureQuestions = []
        sendingQuestionIds.removeAll()
        captureAudioLoading = false
        captureAudioPath = nil
        captureAudioMime = ""
        captureAudioBytes = 0
        captureAudioError = nil
    }

    // MARK: - Personal Wiki

    public func loadWiki(force: Bool = false) async {
        if wikiLoading || (wikiLoaded && !force) { return }
        wikiLoading = true
        wikiError = nil
        defer { wikiLoading = false }

        let resp = await bridge.dispatch(type: "wiki.load", payload: nil)
        if resp.ok, let decoded = try? resp.data?.decode(WikiLoadResultDTO.self) {
            wikiLoaded = true
            wikiInfo = decoded.wiki
            wikiGraph = decoded.graph
            wikiDocuments = decoded.documents
            wikiPreviewCount = decoded.previewCount
            wikiError = nil
            return
        }
        wikiLoaded = true
        wikiError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("wiki_error_load", language: languageProvider())
    }

    public func refreshWiki() async {
        guard !wikiRefreshing else { return }
        wikiRefreshing = true
        wikiError = nil
        defer { wikiRefreshing = false }

        let resp = await bridge.dispatch(type: "wiki.refresh", payload: nil)
        if resp.ok, let decoded = try? resp.data?.decode(WikiLoadResultDTO.self) {
            wikiLoaded = true
            if let w = decoded.wiki { wikiInfo = w }
            if let g = decoded.graph { wikiGraph = g }
            if !decoded.documents.isEmpty { wikiDocuments = decoded.documents }
            wikiPreviewCount = decoded.previewCount
            onToast(TownL10n.string("wiki_toast_refreshed", language: languageProvider()), false)
            return
        }
        let err = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("wiki_error_refresh", language: languageProvider())
        wikiError = err
        onToast(err, true)
    }

    public func openWikiNode(_ node: WikiGraphNodeDTO) async {
        let allNodes = wikiGraph?.nodes ?? []
        let initial = WikiPageResultDTO(
            id: node.id,
            title: node.title.isEmpty ? node.id : node.title,
            category: node.category,
            description: node.description,
            path: node.id,
            body: node.body,
            tags: node.tags,
            links: node.links,
            backlinks: node.backlinks,
            neighbors: buildLocalNeighbors(allNodes: allNodes, node: node)
        )
        await openWikiPageInternal(nodeId: node.id, documentId: nil, path: node.id, initial: initial)
    }

    public func openWikiNodeById(_ nodeId: String) async {
        let clean = nodeId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        if let existing = wikiGraph?.nodes.first(where: { $0.id == clean }) {
            await openWikiNode(existing)
        } else {
            await openWikiPageInternal(
                nodeId: clean,
                documentId: nil,
                path: clean,
                initial: WikiPageResultDTO(id: clean, title: clean, path: clean)
            )
        }
    }

    public func openWikiDocument(_ doc: DocItemDTO) async {
        let matching = wikiGraph?.nodes.first {
            $0.id.caseInsensitiveCompare(doc.title) == .orderedSame
                || $0.id.caseInsensitiveCompare(doc.title.replacingOccurrences(of: ".md", with: "")) == .orderedSame
                || $0.title.caseInsensitiveCompare(doc.title) == .orderedSame
        }
        let initial: WikiPageResultDTO
        if let matching {
            initial = WikiPageResultDTO(
                id: matching.id,
                title: matching.title.isEmpty ? doc.title : matching.title,
                category: matching.category,
                description: matching.description,
                path: doc.title,
                body: matching.body,
                tags: matching.tags,
                links: matching.links,
                backlinks: matching.backlinks,
                neighbors: buildLocalNeighbors(allNodes: wikiGraph?.nodes ?? [], node: matching)
            )
        } else {
            initial = WikiPageResultDTO(id: doc.id, title: doc.title.isEmpty ? doc.id : doc.title, path: doc.title)
        }
        await openWikiPageInternal(nodeId: matching?.id, documentId: doc.id, path: doc.title, initial: initial)
    }

    private func openWikiPageInternal(
        nodeId: String?,
        documentId: String?,
        path: String?,
        initial: WikiPageResultDTO
    ) async {
        wikiPageSeq &+= 1
        let reqSeq = wikiPageSeq
        selectedWikiNodeId = nodeId ?? initial.id
        wikiPageSheetOpen = true
        wikiPageLoading = true
        wikiPageError = nil
        activeWikiPage = initial

        var payload: [String: JSONValue] = [:]
        if let nodeId, !nodeId.isEmpty { payload["node_id"] = .string(nodeId) }
        if let documentId, !documentId.isEmpty { payload["document_id"] = .string(documentId) }
        if let path, !path.isEmpty { payload["path"] = .string(path) }
        if let refreshId = wikiInfo?.latestRefreshId, !refreshId.isEmpty { payload["refresh_id"] = .string(refreshId) }

        let resp = await bridge.dispatch(type: "wiki.page", payload: .object(payload))
        guard reqSeq == wikiPageSeq, wikiPageSheetOpen else { return }

        wikiPageLoading = false
        if resp.ok, let decoded = try? resp.data?.decode(WikiPageResultDTO.self) {
            if !decoded.id.isEmpty { selectedWikiNodeId = decoded.id }
            activeWikiPage = decoded
            wikiPageError = nil
        } else if activeWikiPage?.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true {
            wikiPageError = CoreErrorSanitizer.sanitize(resp.message)
        }
    }

    public func dismissWikiPage() {
        wikiPageSeq &+= 1
        wikiPageSheetOpen = false
        wikiPageLoading = false
        wikiPageError = nil
    }

    private func buildLocalNeighbors(allNodes: [WikiGraphNodeDTO], node: WikiGraphNodeDTO) -> [WikiPageNeighborDTO] {
        let byId = Dictionary(allNodes.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var seen: Set<String> = []
        var out: [WikiPageNeighborDTO] = []
        func add(_ id: String, relation: String) {
            let clean = id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty, clean != node.id, seen.insert(clean).inserted else { return }
            let target = byId[clean]
            out.append(WikiPageNeighborDTO(
                id: clean,
                title: (target?.title.isEmpty == false) ? target!.title : clean,
                category: target?.category ?? "",
                relation: relation
            ))
        }
        for l in node.links { add(l, relation: "link") }
        for b in node.backlinks { add(b, relation: "backlink") }
        return out
    }

    // MARK: - Memory Journals

    public func loadMemory(force: Bool = false) async {
        if memoryLoading || (memoryLoaded && !force) { return }
        memoryLoading = true
        memoryError = nil
        defer { memoryLoading = false }

        let resp = await bridge.dispatch(type: "memory.list", payload: .object(["limit": .integer(50)]))
        if resp.ok, let decoded = try? resp.data?.decode(MemoryListResultDTO.self) {
            memoryLoaded = true
            memoryItems = decoded.items
            activeCapture = decoded.activeCapture
            activeRoomName = decoded.activeRoomName
            memoryError = nil
            return
        }
        memoryLoaded = true
        memoryError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("memory_error_load", language: languageProvider())
    }

    public func openMemoryEntry(_ entry: PersonalMemoryEntryDTO) async {
        memoryDetailSeq &+= 1
        let reqSeq = memoryDetailSeq
        memoryDetailOpen = true
        memoryDetailLoading = true
        memoryDetailError = nil
        memoryDetailEntry = entry

        let resp = await bridge.dispatch(type: "memory.entry", payload: .object(["entry_id": .string(entry.id)]))
        guard reqSeq == memoryDetailSeq, memoryDetailOpen else { return }
        memoryDetailLoading = false
        if resp.ok, let decoded = try? resp.data?.decode(MemoryEntryResultDTO.self) {
            memoryDetailEntry = decoded.entry
            memoryDetailError = nil
        } else if (memoryDetailEntry?.content.isEmpty ?? true) && (memoryDetailEntry?.summary.isEmpty ?? true) {
            memoryDetailError = CoreErrorSanitizer.sanitize(resp.message)
        }
    }

    public func dismissMemoryEntry() {
        memoryDetailSeq &+= 1
        memoryDetailOpen = false
        memoryDetailLoading = false
        memoryDetailError = nil
    }

    // MARK: - Voice Capture Sheet, Polling, Audio & Meeting Q&A

    public func openVoiceCapture(captureId: String, initialCapture: VoiceCaptureDTO? = nil) async {
        let cleanId = captureId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return }

        stopTranscriptPolling()
        captureSeq &+= 1
        let reqSeq = captureSeq

        memoryDetailOpen = false
        resetCaptureSheet()
        captureOpen = true
        self.captureId = cleanId
        captureLoading = true
        captureDetail = initialCapture ?? VoiceCaptureDTO(id: cleanId, status: "loading")

        var payload: [String: JSONValue] = ["capture_id": .string(cleanId)]
        if let vsid = initialCapture?.voiceSessionId, !vsid.isEmpty {
            payload["voice_session_id"] = .string(vsid)
        }
        let resp = await bridge.dispatch(type: "memory.capture.get", payload: .object(payload))
        guard reqSeq == captureSeq, captureOpen, self.captureId == cleanId else { return }

        captureLoading = false
        if resp.ok, let decoded = try? resp.data?.decode(VoiceCaptureDetailDTO.self) {
            captureDetail = decoded.capture
            captureTranscripts = MemoryHelpers.mergeTranscriptEvents(existing: [], incoming: decoded.transcripts, reset: true)
            transcriptTail = decoded.transcripts.last
            hasMoreTranscripts = decoded.transcripts.count == Self.transcriptPageSize
            capturePartialTranscript = decoded.partialTranscript
            captureQuestions = decoded.questions
            captureError = nil
            startTranscriptPolling(reqSeq: reqSeq)
        } else {
            captureError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("memory_error_capture", language: languageProvider())
        }
    }

    public func dismissVoiceCapture() {
        captureSeq &+= 1
        stopTranscriptPolling()
        resetCaptureSheet()
    }

    private func startTranscriptPolling(reqSeq: UInt64) {
        guard let capture = captureDetail,
              !capture.voiceSessionId.isEmpty,
              captureOpen,
              capture.isActive || hasMoreTranscripts
        else { return }

        stopTranscriptPolling()
        capturePolling = true
        let sessionId = capture.voiceSessionId
        let capId = captureId

        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(2500))
                guard !Task.isCancelled, let self, self.captureSeq == reqSeq, self.captureOpen else { break }
                guard let cur = self.captureDetail, cur.voiceSessionId == sessionId, cur.isActive || self.hasMoreTranscripts else { break }

                var payload: [String: JSONValue] = [
                    "voice_session_id": .string(sessionId),
                    "capture_id": .string(capId),
                ]
                if let tail = self.transcriptTail {
                    if !tail.id.isEmpty && !tail.updatedAt.isEmpty {
                        payload["after_updated_at"] = .string(tail.updatedAt)
                        payload["after_id"] = .string(tail.id)
                    }
                    let evKey = tail.eventId.isEmpty ? tail.id : tail.eventId
                    if !evKey.isEmpty { payload["after_event_id"] = .string(evKey) }
                }

                let resp = await self.bridge.dispatch(type: "memory.capture.transcript", payload: .object(payload))
                guard !Task.isCancelled, self.captureSeq == reqSeq, self.captureId == capId else { break }
                if resp.ok, let decoded = try? resp.data?.decode(VoiceCaptureTranscriptPollDTO.self) {
                    if let updated = decoded.capture {
                        self.captureDetail = updated
                        if self.activeCapture?.id == updated.id { self.activeCapture = updated }
                    }
                    self.captureTranscripts = MemoryHelpers.mergeTranscriptEvents(
                        existing: self.captureTranscripts,
                        incoming: decoded.items,
                        reset: decoded.reset
                    )
                    if let last = decoded.items.last {
                        self.transcriptTail = last
                    }
                    self.hasMoreTranscripts = decoded.items.count == Self.transcriptPageSize
                    self.capturePartialTranscript = decoded.partialTranscript
                }
            }
            if let self, self.captureSeq == reqSeq {
                self.capturePolling = false
            }
        }
    }

    public func stopTranscriptPolling() {
        pollTask?.cancel()
        pollTask = nil
        capturePolling = false
    }

    public func stopVoiceCapture(_ capId: String) async {
        let clean = capId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !captureBusy else { return }
        captureBusy = true
        captureError = nil
        defer { captureBusy = false }

        let resp = await bridge.dispatch(type: "memory.capture.stop", payload: .object(["capture_id": .string(clean)]))
        if resp.ok, let decoded = try? resp.data?.decode(VoiceCaptureMutationDTO.self) {
            stopTranscriptPolling()
            captureDetail = decoded.capture
            capturePartialTranscript = ""
            if activeCapture?.id == clean { activeCapture = decoded.capture }
            onToast(TownL10n.string("memory_toast_capture_stopped", language: languageProvider()), false)
        } else {
            captureError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("memory_error_capture", language: languageProvider())
        }
    }

    public func retryVoiceCaptureTranscript(_ capId: String) async {
        let clean = capId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !captureBusy else { return }
        captureBusy = true
        captureError = nil
        defer { captureBusy = false }

        let resp = await bridge.dispatch(type: "memory.capture.retry", payload: .object(["capture_id": .string(clean)]))
        if resp.ok, let decoded = try? resp.data?.decode(VoiceCaptureMutationDTO.self) {
            captureDetail = decoded.capture
            onToast(TownL10n.string("memory_toast_recovery_queued", language: languageProvider()), false)
        } else {
            captureError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("memory_error_capture", language: languageProvider())
        }
    }

    @discardableResult
    public func askVoiceCaptureQuestion(captureId capId: String, question: String) async -> Bool {
        let cleanId = capId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanQ = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !cleanQ.isEmpty, !captureBusy else { return false }

        captureBusy = true
        captureError = nil
        defer { captureBusy = false }

        let resp = await bridge.dispatch(
            type: "memory.capture.ask",
            payload: .object(["capture_id": .string(cleanId), "question": .string(cleanQ)])
        )
        if resp.ok, let decoded = try? resp.data?.decode(VoiceCaptureQuestionResultDTO.self) {
            captureQuestions = [decoded.question] + captureQuestions.filter { $0.id != decoded.question.id }
            return true
        }
        captureError = CoreErrorSanitizer.sanitize(resp.message)
            ?? TownL10n.string("memory_error_capture", language: languageProvider())
        return false
    }

    public func sendVoiceCaptureQuestionTask(captureId capId: String, questionId: String) async {
        let cleanCap = capId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanQ = questionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanCap.isEmpty, !cleanQ.isEmpty, !sendingQuestionIds.contains(cleanQ) else { return }

        sendingQuestionIds.insert(cleanQ)
        defer { sendingQuestionIds.remove(cleanQ) }

        let resp = await bridge.dispatch(
            type: "memory.capture.sendQuestionTask",
            payload: .object(["capture_id": .string(cleanCap), "question_id": .string(cleanQ)])
        )
        if resp.ok, let decoded = try? resp.data?.decode(VoiceCaptureQuestionResultDTO.self) {
            captureQuestions = captureQuestions.map { $0.id == decoded.question.id ? decoded.question : $0 }
            onToast(TownL10n.string("memory_toast_sent_task", language: languageProvider()), false)
        } else {
            onToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("memory_error_capture", language: languageProvider()), true)
        }
    }

    public func loadCaptureAudio(versionId: String) async {
        let cleanVer = versionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanVer.isEmpty, !captureAudioLoading else { return }

        captureAudioLoading = true
        captureAudioError = nil
        defer { captureAudioLoading = false }

        let resp = await bridge.dispatch(
            type: "memory.capture.audio",
            payload: .object(["version_id": .string(cleanVer)])
        )
        if resp.ok, let decoded = try? resp.data?.decode(MemoryCaptureAudioResultDTO.self), !decoded.path.isEmpty {
            captureAudioPath = decoded.path
            captureAudioMime = decoded.mime
            captureAudioBytes = decoded.bytes
        } else {
            captureAudioError = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("memory_error_capture", language: languageProvider())
        }
    }
}
