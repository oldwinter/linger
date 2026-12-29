import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Observable Swift 6 strict-concurrency controller for Mobile Personal Vocabulary,
/// Read-Only Wiki Import, and Decoupled Voice Languages (1:1 parity with Android
/// `VoiceVocabularyController.kt`):
/// - Captures `WorkspaceLease` + `hostEpoch` before every async dispatch; ignores stale
///   or `WORKSPACE_CHANGED` / `STALE_SCOPE` responses without clobbering a new workspace
///   or flashing false error banners.
/// - Blocks all mutations until initial load succeeds (`loaded == true`).
/// - Serializes vocabulary, spoken languages, and summary output language independently
///   with per-section sequence counters so concurrent cross-section edits and late GETs
///   never overwrite each other.
/// - Verifies Clear All against both local state and a fresh server `voice.vocabulary.get`
///   snapshot (`haveSameVocabularyTerms`) before committing an empty PATCH.
@MainActor
@Observable
public final class VoiceVocabularyController {
    public var loading: Bool = false
    public var loaded: Bool = false
    public var demo: Bool = false
    public var offline: Bool = false
    public var settings: VoiceVocabularySettingsDTO = VoiceVocabularySettingsDTO()
    public var loadError: String?
    public var vocabularyError: String?
    public var spokenError: String?
    public var summaryError: String?
    public var savingVocabulary: Bool = false
    public var savingSpokenLanguages: Bool = false
    public var savingSummaryLanguage: Bool = false
    public var clearConfirmSnapshot: [String]?
    public var wikiSheetOpen: Bool = false
    public var wikiLoadState: WikiSuggestionsLoadState = .idle
    public var wikiSuggestions: [NormalizedWikiSuggestion] = []
    public var wikiSearchQuery: String = ""
    public var wikiSourceFilter: String = "all"
    public var wikiSelectedKeys: Set<String> = []
    public var wikiImportError: String?

    private let bridge: any CoreBridgeClient
    private let workspaceProvider: () -> WorkspaceLease?
    private let onWorkspaceChanged: () -> Void
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void

    private var boundScopeKey: WorkIdentityScopeKey?
    private var hostEpoch: UInt64 = 0
    private var loadSeq: UInt64 = 0
    private var vocabSeq: UInt64 = 0
    private var spokenSeq: UInt64 = 0
    private var summarySeq: UInt64 = 0
    private var wikiSeq: UInt64 = 0

    public init(
        bridge: any CoreBridgeClient,
        workspaceProvider: @escaping () -> WorkspaceLease?,
        onWorkspaceChanged: @escaping () -> Void = {},
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void = { _, _ in }
    ) {
        self.bridge = bridge
        self.workspaceProvider = workspaceProvider
        self.onWorkspaceChanged = onWorkspaceChanged
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.onToast = onToast
    }

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            reset()
        }
        boundScopeKey = scope
    }

    public func reset() {
        hostEpoch &+= 1
        loadSeq &+= 1
        vocabSeq &+= 1
        spokenSeq &+= 1
        summarySeq &+= 1
        wikiSeq &+= 1
        loading = false
        loaded = false
        demo = false
        offline = false
        settings = VoiceVocabularySettingsDTO()
        loadError = nil
        vocabularyError = nil
        spokenError = nil
        summaryError = nil
        savingVocabulary = false
        savingSpokenLanguages = false
        savingSummaryLanguage = false
        clearConfirmSnapshot = nil
        wikiSheetOpen = false
        wikiLoadState = .idle
        wikiSuggestions = []
        wikiSearchQuery = ""
        wikiSourceFilter = "all"
        wikiSelectedKeys = []
        wikiImportError = nil
    }

    private func isStaleWorkspaceCode(_ code: String?) -> Bool {
        let upper = code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
        return upper == "WORKSPACE_CHANGED" || upper == "STALE_SCOPE"
    }

    private func validateWorkspaceLease(_ explicitWorkspace: WorkspaceLease?) -> WorkspaceLease? {
        guard let activeWorkspace = workspaceProvider(), activeWorkspace.isCurrent else {
            return nil
        }
        if let explicitWorkspace, explicitWorkspace !== activeWorkspace {
            return nil
        }
        let lease = explicitWorkspace ?? activeWorkspace
        guard lease.isCurrent else { return nil }
        return lease
    }

    private func isLeaseCurrent(_ lease: WorkspaceLease, epoch: UInt64) -> Bool {
        epoch == hostEpoch && lease.isCurrent && workspaceProvider() === lease
    }

    private func handleStaleCodeIfNeeded(_ code: String?, lease: WorkspaceLease, epoch: UInt64) -> Bool {
        guard isStaleWorkspaceCode(code) else { return false }
        if code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() == "WORKSPACE_CHANGED",
           isLeaseCurrent(lease, epoch: epoch)
        {
            onWorkspaceChanged()
        }
        return true
    }

    private func s(_ key: String) -> String {
        TownL10n.string(key, language: languageProvider())
    }

    private func fmt(_ key: String, _ args: CVarArg...) -> String {
        let template = TownL10n.string(key, language: languageProvider())
        return String(format: template, locale: languageProvider().locale, arguments: args)
    }

    // MARK: - Initial / Refresh Load

    public func loadSettings(refresh: Bool = false, workspace: WorkspaceLease? = nil) async {
        let demoMode = isDemoMode()
        if !demoMode && isOffline() {
            loading = false
            offline = true
            if !loaded {
                loadError = s("voice_vocab_offline_hint")
            }
            return
        }
        if !refresh && loading { return }
        guard let lease = validateWorkspaceLease(workspace) else { return }

        let epoch = hostEpoch
        loadSeq &+= 1
        let mySeq = loadSeq
        let startVocabSeq = vocabSeq
        let startSpokenSeq = spokenSeq
        let startSummarySeq = summarySeq

        loading = true
        offline = false
        loadError = nil

        let resp = await bridge.dispatch(
            type: "voice.vocabulary.get",
            payload: .object([:]),
            workspace: lease
        )
        guard isLeaseCurrent(lease, epoch: epoch), mySeq == loadSeq else { return }
        if handleStaleCodeIfNeeded(resp.code, lease: lease, epoch: epoch) {
            if isLeaseCurrent(lease, epoch: epoch) {
                loading = false
            }
            return
        }

        guard resp.ok,
              let dto = try? resp.data?.decode(VoiceVocabularyStateDTO.self)
        else {
            loading = false
            loadError = s("voice_vocab_load_failed")
            return
        }

        let fetched = VoiceVocabularyModel.normalizeSettings(dto.settings)
        let merged = VoiceVocabularySettingsDTO(
            customVocabulary: (vocabSeq == startVocabSeq && !savingVocabulary) ? fetched.customVocabulary : settings.customVocabulary,
            spokenLanguages: (spokenSeq == startSpokenSeq && !savingSpokenLanguages) ? fetched.spokenLanguages : settings.spokenLanguages,
            summaryOutputLanguage: (summarySeq == startSummarySeq && !savingSummaryLanguage) ? fetched.summaryOutputLanguage : settings.summaryOutputLanguage,
            summaryOutputLanguageExplicit: (summarySeq == startSummarySeq && !savingSummaryLanguage) ? fetched.summaryOutputLanguageExplicit : settings.summaryOutputLanguageExplicit,
            legacyLanguage: fetched.legacyLanguage,
            updatedAt: fetched.updatedAt.isEmpty ? settings.updatedAt : fetched.updatedAt
        )

        loading = false
        loaded = true
        demo = dto.demo
        offline = false
        settings = merged
        loadError = nil
        wikiSelectedKeys = pruneWikiSelection(
            wikiSelectedKeys,
            suggestions: wikiSuggestions,
            currentVocabulary: merged.customVocabulary
        )
    }

    // MARK: - Personal Vocabulary Mutations

    @discardableResult
    public func addVocabularyDraft(_ rawInput: String, workspace: WorkspaceLease? = nil) async -> Bool {
        guard loaded, !savingVocabulary else { return false }
        if !isDemoMode() && isOffline() {
            offline = true
            vocabularyError = s("voice_vocab_offline_hint")
            return false
        }
        switch VoiceVocabularyModel.planVocabularyAddition(existing: settings.customVocabulary, rawInput: rawInput) {
        case .invalid(let reason, let remaining):
            vocabularyError = describeVocabularyError(reason, remaining: remaining)
            return false
        case .valid(let next, let addedTerms):
            return await commitVocabularyTerms(
                nextTerms: next,
                successToast: fmt("voice_vocab_saved_added", Int64(addedTerms.count)),
                closeClearConfirm: false,
                closeWikiSheet: false,
                workspace: workspace
            )
        }
    }

    @discardableResult
    public func removeVocabularyTerm(_ term: String, workspace: WorkspaceLease? = nil) async -> Bool {
        guard loaded, !savingVocabulary else { return false }
        if !isDemoMode() && isOffline() {
            offline = true
            vocabularyError = s("voice_vocab_offline_hint")
            return false
        }
        let next = VoiceVocabularyModel.removeVocabularyTermExact(existing: settings.customVocabulary, termToRemove: term)
        guard next.count != settings.customVocabulary.count else { return false }
        return await commitVocabularyTerms(
            nextTerms: next,
            successToast: s("voice_vocab_saved_removed"),
            closeClearConfirm: false,
            closeWikiSheet: false,
            workspace: workspace
        )
    }

    public func requestClearAllVocabulary() {
        guard loaded, !savingVocabulary, !settings.customVocabulary.isEmpty else { return }
        clearConfirmSnapshot = settings.customVocabulary
        vocabularyError = nil
    }

    public func dismissClearAllVocabulary() {
        clearConfirmSnapshot = nil
    }

    @discardableResult
    public func confirmClearAllVocabulary(workspace: WorkspaceLease? = nil) async -> Bool {
        guard let snapshot = clearConfirmSnapshot, loaded, !savingVocabulary else { return false }
        if !isDemoMode() && isOffline() {
            offline = true
            clearConfirmSnapshot = nil
            vocabularyError = s("voice_vocab_offline_hint")
            return false
        }
        if settings.customVocabulary.isEmpty {
            clearConfirmSnapshot = nil
            return true
        }
        if !VoiceVocabularyModel.haveSameVocabularyTerms(settings.customVocabulary, snapshot) {
            let notice = fmt("voice_vocab_clear_changed_notice", Int64(settings.customVocabulary.count))
            clearConfirmSnapshot = nil
            vocabularyError = notice
            onToast(notice, true)
            return false
        }
        guard let lease = validateWorkspaceLease(workspace) else { return false }

        let epoch = hostEpoch
        vocabSeq &+= 1
        let mySeq = vocabSeq
        let capturedSpokenSeq = spokenSeq
        let capturedSummarySeq = summarySeq

        savingVocabulary = true
        vocabularyError = nil

        // Refresh from server before committing destructive Clear All.
        let freshResp = await bridge.dispatch(
            type: "voice.vocabulary.get",
            payload: .object([:]),
            workspace: lease
        )
        guard isLeaseCurrent(lease, epoch: epoch), mySeq == vocabSeq else { return false }
        if handleStaleCodeIfNeeded(freshResp.code, lease: lease, epoch: epoch) {
            if isLeaseCurrent(lease, epoch: epoch) { savingVocabulary = false }
            return false
        }
        guard freshResp.ok,
              let freshDto = try? freshResp.data?.decode(VoiceVocabularyStateDTO.self)
        else {
            savingVocabulary = false
            let msg = s("voice_vocab_save_failed")
            vocabularyError = msg
            onToast(msg, true)
            return false
        }
        let fresh = VoiceVocabularyModel.normalizeSettings(freshDto.settings)
        if fresh.customVocabulary.isEmpty {
            applyVocabularySuccess(fresh, demo: freshDto.demo, capturedSpokenSeq: capturedSpokenSeq, capturedSummarySeq: capturedSummarySeq, closeClearConfirm: true, closeWikiSheet: false)
            onToast(s("voice_vocab_saved_cleared"), false)
            return true
        }
        if !VoiceVocabularyModel.haveSameVocabularyTerms(fresh.customVocabulary, snapshot) {
            let notice = fmt("voice_vocab_clear_changed_notice", Int64(fresh.customVocabulary.count))
            applyVocabularySuccess(fresh, demo: freshDto.demo, capturedSpokenSeq: capturedSpokenSeq, capturedSummarySeq: capturedSummarySeq, closeClearConfirm: true, closeWikiSheet: false)
            vocabularyError = notice
            onToast(notice, true)
            return false
        }

        let resp = await bridge.dispatch(
            type: "voice.vocabulary.updateTerms",
            payload: .object(["terms": .array([])]),
            workspace: lease
        )
        guard isLeaseCurrent(lease, epoch: epoch), mySeq == vocabSeq else { return false }
        if handleStaleCodeIfNeeded(resp.code, lease: lease, epoch: epoch) {
            if isLeaseCurrent(lease, epoch: epoch) { savingVocabulary = false }
            return false
        }
        guard resp.ok,
              let dto = try? resp.data?.decode(VoiceVocabularyStateDTO.self)
        else {
            savingVocabulary = false
            let msg = s("voice_vocab_save_failed")
            vocabularyError = msg
            onToast(msg, true)
            return false
        }
        applyVocabularySuccess(
            VoiceVocabularyModel.normalizeSettings(dto.settings),
            demo: dto.demo,
            capturedSpokenSeq: capturedSpokenSeq,
            capturedSummarySeq: capturedSummarySeq,
            closeClearConfirm: true,
            closeWikiSheet: false
        )
        onToast(s("voice_vocab_saved_cleared"), false)
        return true
    }

    private func commitVocabularyTerms(
        nextTerms: [String],
        successToast: String,
        closeClearConfirm: Bool,
        closeWikiSheet: Bool,
        workspace: WorkspaceLease?
    ) async -> Bool {
        guard let lease = validateWorkspaceLease(workspace) else { return false }

        let epoch = hostEpoch
        vocabSeq &+= 1
        let mySeq = vocabSeq
        let capturedSpokenSeq = spokenSeq
        let capturedSummarySeq = summarySeq

        savingVocabulary = true
        vocabularyError = nil
        if closeWikiSheet {
            wikiImportError = nil
        }

        let resp = await bridge.dispatch(
            type: "voice.vocabulary.updateTerms",
            payload: .object(["terms": .array(nextTerms.map { .string($0) })]),
            workspace: lease
        )
        guard isLeaseCurrent(lease, epoch: epoch), mySeq == vocabSeq else { return false }
        if handleStaleCodeIfNeeded(resp.code, lease: lease, epoch: epoch) {
            if isLeaseCurrent(lease, epoch: epoch) { savingVocabulary = false }
            return false
        }

        guard resp.ok,
              let dto = try? resp.data?.decode(VoiceVocabularyStateDTO.self)
        else {
            savingVocabulary = false
            let msg = s("voice_vocab_save_failed")
            if closeWikiSheet {
                wikiImportError = msg
            } else {
                vocabularyError = msg
            }
            onToast(msg, true)
            return false
        }

        applyVocabularySuccess(
            VoiceVocabularyModel.normalizeSettings(dto.settings),
            demo: dto.demo,
            capturedSpokenSeq: capturedSpokenSeq,
            capturedSummarySeq: capturedSummarySeq,
            closeClearConfirm: closeClearConfirm,
            closeWikiSheet: closeWikiSheet
        )
        onToast(successToast, false)
        return true
    }

    private func applyVocabularySuccess(
        _ updated: VoiceVocabularySettingsDTO,
        demo: Bool,
        capturedSpokenSeq: UInt64,
        capturedSummarySeq: UInt64,
        closeClearConfirm: Bool,
        closeWikiSheet: Bool
    ) {
        let merged = VoiceVocabularySettingsDTO(
            customVocabulary: updated.customVocabulary,
            spokenLanguages: (!savingSpokenLanguages && spokenSeq == capturedSpokenSeq) ? updated.spokenLanguages : settings.spokenLanguages,
            summaryOutputLanguage: (!savingSummaryLanguage && summarySeq == capturedSummarySeq) ? updated.summaryOutputLanguage : settings.summaryOutputLanguage,
            summaryOutputLanguageExplicit: (!savingSummaryLanguage && summarySeq == capturedSummarySeq) ? updated.summaryOutputLanguageExplicit : settings.summaryOutputLanguageExplicit,
            legacyLanguage: updated.legacyLanguage.isEmpty ? settings.legacyLanguage : updated.legacyLanguage,
            updatedAt: updated.updatedAt.isEmpty ? settings.updatedAt : updated.updatedAt
        )
        let existingKeys = Set(merged.customVocabulary.map { VoiceVocabularyModel.normalizeVocabularyKey($0) })
        let updatedWiki = wikiSuggestions.map { item in
            NormalizedWikiSuggestion(
                term: item.term,
                key: item.key,
                sourceKind: item.sourceKind,
                pageId: item.pageId,
                pageTitle: item.pageTitle,
                alreadyInVocabulary: existingKeys.contains(item.key)
            )
        }
        savingVocabulary = false
        self.demo = demo
        settings = merged
        vocabularyError = nil
        if closeClearConfirm {
            clearConfirmSnapshot = nil
        }
        if closeWikiSheet {
            wikiSheetOpen = false
            wikiSelectedKeys = []
        } else {
            wikiSelectedKeys = pruneWikiSelection(wikiSelectedKeys, suggestions: updatedWiki, currentVocabulary: merged.customVocabulary)
        }
        wikiImportError = nil
        wikiSuggestions = updatedWiki
    }

    // MARK: - Read-Only Wiki Import Sheet

    public func openWikiImportSheet(workspace: WorkspaceLease? = nil) async {
        guard loaded else { return }
        wikiSheetOpen = true
        wikiSearchQuery = ""
        wikiSourceFilter = "all"
        wikiSelectedKeys = []
        wikiImportError = nil
        await loadWikiSuggestions(workspace: workspace)
    }

    public func closeWikiImportSheet() {
        guard !savingVocabulary else { return }
        wikiSeq &+= 1
        wikiSheetOpen = false
        wikiImportError = nil
        wikiSelectedKeys = []
    }

    public func loadWikiSuggestions(workspace: WorkspaceLease? = nil) async {
        if !isDemoMode() && isOffline() {
            wikiLoadState = .failed
            offline = true
            return
        }
        guard let lease = validateWorkspaceLease(workspace) else { return }

        let epoch = hostEpoch
        wikiSeq &+= 1
        let mySeq = wikiSeq
        wikiLoadState = .loading
        wikiImportError = nil

        let resp = await bridge.dispatch(
            type: "voice.vocabulary.wikiSuggestions",
            payload: .object([:]),
            workspace: lease
        )
        guard isLeaseCurrent(lease, epoch: epoch), mySeq == wikiSeq else { return }
        if handleStaleCodeIfNeeded(resp.code, lease: lease, epoch: epoch) {
            if isLeaseCurrent(lease, epoch: epoch) { wikiLoadState = .idle }
            return
        }

        if !resp.ok {
            switch resp.code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
            case "WIKI_SUGGESTIONS_UNSUPPORTED", "NOT_FOUND", "NOT_IMPLEMENTED":
                wikiLoadState = .unsupported
            case "UNAUTHORIZED", "SESSION_EXPIRED":
                wikiLoadState = .unauthorized
            default:
                wikiLoadState = .failed
            }
            wikiSuggestions = []
            wikiSelectedKeys = []
            return
        }

        guard let dto = try? resp.data?.decode(VoiceVocabularyWikiSuggestionsDTO.self) else {
            wikiLoadState = .failed
            return
        }

        let normalized = VoiceVocabularyModel.normalizeWireWikiSuggestions(dto.suggestions)
        let existingKeys = Set(settings.customVocabulary.map { VoiceVocabularyModel.normalizeVocabularyKey($0) })
        let reconciled = normalized.map { item in
            NormalizedWikiSuggestion(
                term: item.term,
                key: item.key,
                sourceKind: item.sourceKind,
                pageId: item.pageId,
                pageTitle: item.pageTitle,
                alreadyInVocabulary: item.alreadyInVocabulary || existingKeys.contains(item.key)
            )
        }
        wikiLoadState = .ready
        wikiSuggestions = reconciled
        wikiSelectedKeys = pruneWikiSelection(wikiSelectedKeys, suggestions: reconciled, currentVocabulary: settings.customVocabulary)
    }

    public func toggleWikiSuggestionSelection(_ key: String) {
        guard !savingVocabulary else { return }
        let existingKeys = Set(settings.customVocabulary.map { VoiceVocabularyModel.normalizeVocabularyKey($0) })
        guard let target = wikiSuggestions.first(where: { $0.key == key }),
              !target.alreadyInVocabulary,
              !existingKeys.contains(target.key)
        else {
            return
        }
        let remaining = VoiceVocabularyModel.remainingVocabularySlots(existingCount: settings.customVocabulary.count)
        if wikiSelectedKeys.contains(key) {
            wikiSelectedKeys.remove(key)
        } else if wikiSelectedKeys.count < remaining {
            wikiSelectedKeys.insert(key)
        }
        wikiImportError = nil
    }

    public func selectAllVisibleWikiSuggestions() {
        guard !savingVocabulary else { return }
        let existingKeys = Set(settings.customVocabulary.map { VoiceVocabularyModel.normalizeVocabularyKey($0) })
        let remaining = VoiceVocabularyModel.remainingVocabularySlots(existingCount: settings.customVocabulary.count)
        let filtered = VoiceVocabularyModel.filterWikiSuggestions(wikiSuggestions, query: wikiSearchQuery, sourceKind: wikiSourceFilter)
        var next = wikiSelectedKeys
        for item in filtered {
            if next.count >= remaining { break }
            if !item.alreadyInVocabulary && !existingKeys.contains(item.key) {
                next.insert(item.key)
            }
        }
        wikiSelectedKeys = next
        wikiImportError = nil
    }

    public func clearWikiSelection() {
        guard !savingVocabulary else { return }
        wikiSelectedKeys = []
        wikiImportError = nil
    }

    @discardableResult
    public func confirmWikiImport(workspace: WorkspaceLease? = nil) async -> Bool {
        guard loaded, !savingVocabulary, !wikiSelectedKeys.isEmpty else { return false }
        if !isDemoMode() && isOffline() {
            offline = true
            wikiImportError = s("voice_vocab_offline_hint")
            return false
        }
        let chosen = wikiSuggestions
            .filter { wikiSelectedKeys.contains($0.key) }
            .map(\.term)
        guard !chosen.isEmpty else { return false }

        switch VoiceVocabularyModel.planVocabularyMerge(existing: settings.customVocabulary, candidates: chosen) {
        case .invalid(let reason, let remaining):
            wikiImportError = describeVocabularyError(reason, remaining: remaining)
            return false
        case .valid(let next, let addedTerms):
            return await commitVocabularyTerms(
                nextTerms: next,
                successToast: fmt("voice_vocab_saved_added", Int64(addedTerms.count)),
                closeClearConfirm: false,
                closeWikiSheet: true,
                workspace: workspace
            )
        }
    }

    // MARK: - Decoupled Spoken Languages (Isolated PATCH)

    @discardableResult
    public func toggleSpokenLanguage(_ code: String, workspace: WorkspaceLease? = nil) async -> Bool {
        guard loaded, !savingSpokenLanguages else { return false }
        if !isDemoMode() && isOffline() {
            offline = true
            spokenError = s("voice_vocab_offline_hint")
            return false
        }
        let lower = code.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let currentlySelected = settings.spokenLanguages.contains { $0.lowercased() == lower }
        switch VoiceVocabularyModel.planSpokenLanguageChange(
            current: settings.spokenLanguages,
            code: code,
            desiredSelected: !currentlySelected
        ) {
        case .invalid(let limitReached):
            if limitReached {
                spokenError = fmt("voice_vocab_spoken_limit_hint", Int64(VoiceVocabularyLimits.maxSpokenLanguages))
            }
            return false
        case .valid(let next, let changed):
            guard changed else { return false }
            return await commitSpokenLanguages(next, workspace: workspace)
        }
    }

    @discardableResult
    public func clearSpokenLanguages(workspace: WorkspaceLease? = nil) async -> Bool {
        guard loaded, !savingSpokenLanguages, !settings.spokenLanguages.isEmpty else { return false }
        if !isDemoMode() && isOffline() {
            offline = true
            spokenError = s("voice_vocab_offline_hint")
            return false
        }
        return await commitSpokenLanguages([], workspace: workspace)
    }

    private func commitSpokenLanguages(_ nextCodes: [String], workspace: WorkspaceLease?) async -> Bool {
        guard let lease = validateWorkspaceLease(workspace) else { return false }

        let epoch = hostEpoch
        spokenSeq &+= 1
        let mySeq = spokenSeq
        let capturedVocabSeq = vocabSeq
        let capturedSummarySeq = summarySeq

        savingSpokenLanguages = true
        spokenError = nil

        let resp = await bridge.dispatch(
            type: "voice.vocabulary.updateSpokenLanguages",
            payload: .object(["spoken_languages": .array(nextCodes.map { .string($0) })]),
            workspace: lease
        )
        guard isLeaseCurrent(lease, epoch: epoch), mySeq == spokenSeq else { return false }
        if handleStaleCodeIfNeeded(resp.code, lease: lease, epoch: epoch) {
            if isLeaseCurrent(lease, epoch: epoch) { savingSpokenLanguages = false }
            return false
        }

        guard resp.ok,
              let dto = try? resp.data?.decode(VoiceVocabularyStateDTO.self)
        else {
            savingSpokenLanguages = false
            let msg = s("voice_vocab_spoken_save_failed")
            spokenError = msg
            onToast(msg, true)
            return false
        }

        let updated = VoiceVocabularyModel.normalizeSettings(dto.settings)
        settings = VoiceVocabularySettingsDTO(
            customVocabulary: (!savingVocabulary && vocabSeq == capturedVocabSeq) ? updated.customVocabulary : settings.customVocabulary,
            spokenLanguages: updated.spokenLanguages,
            summaryOutputLanguage: (!savingSummaryLanguage && summarySeq == capturedSummarySeq) ? updated.summaryOutputLanguage : settings.summaryOutputLanguage,
            summaryOutputLanguageExplicit: (!savingSummaryLanguage && summarySeq == capturedSummarySeq) ? updated.summaryOutputLanguageExplicit : settings.summaryOutputLanguageExplicit,
            legacyLanguage: updated.legacyLanguage.isEmpty ? settings.legacyLanguage : updated.legacyLanguage,
            updatedAt: updated.updatedAt.isEmpty ? settings.updatedAt : updated.updatedAt
        )
        savingSpokenLanguages = false
        demo = dto.demo
        spokenError = nil
        onToast(s("voice_vocab_spoken_saved"), false)
        return true
    }

    // MARK: - Decoupled Summary Output Language (Isolated PATCH)

    @discardableResult
    public func selectSummaryOutputLanguage(_ code: String, workspace: WorkspaceLease? = nil) async -> Bool {
        guard loaded, !savingSummaryLanguage else { return false }
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard VoiceVocabularyModel.isValidSummaryOutputLanguage(trimmed) else { return false }
        if VoiceVocabularyModel.canonicalizeSummaryLanguage(trimmed).lowercased()
            == VoiceVocabularyModel.canonicalizeSummaryLanguage(settings.summaryOutputLanguage).lowercased()
            && settings.summaryOutputLanguageExplicit
        {
            return false
        }
        if !isDemoMode() && isOffline() {
            offline = true
            summaryError = s("voice_vocab_offline_hint")
            return false
        }
        guard let lease = validateWorkspaceLease(workspace) else { return false }

        let epoch = hostEpoch
        summarySeq &+= 1
        let mySeq = summarySeq
        let capturedVocabSeq = vocabSeq
        let capturedSpokenSeq = spokenSeq

        savingSummaryLanguage = true
        summaryError = nil

        let resp = await bridge.dispatch(
            type: "voice.vocabulary.updateSummaryLanguage",
            payload: .object(["summary_output_language": .string(trimmed)]),
            workspace: lease
        )
        guard isLeaseCurrent(lease, epoch: epoch), mySeq == summarySeq else { return false }
        if handleStaleCodeIfNeeded(resp.code, lease: lease, epoch: epoch) {
            if isLeaseCurrent(lease, epoch: epoch) { savingSummaryLanguage = false }
            return false
        }

        guard resp.ok,
              let dto = try? resp.data?.decode(VoiceVocabularyStateDTO.self)
        else {
            savingSummaryLanguage = false
            let msg = s("voice_vocab_summary_save_failed")
            summaryError = msg
            onToast(msg, true)
            return false
        }

        let updated = VoiceVocabularyModel.normalizeSettings(dto.settings)
        settings = VoiceVocabularySettingsDTO(
            customVocabulary: (!savingVocabulary && vocabSeq == capturedVocabSeq) ? updated.customVocabulary : settings.customVocabulary,
            spokenLanguages: (!savingSpokenLanguages && spokenSeq == capturedSpokenSeq) ? updated.spokenLanguages : settings.spokenLanguages,
            summaryOutputLanguage: updated.summaryOutputLanguage,
            summaryOutputLanguageExplicit: updated.summaryOutputLanguageExplicit,
            legacyLanguage: updated.legacyLanguage.isEmpty ? settings.legacyLanguage : updated.legacyLanguage,
            updatedAt: updated.updatedAt.isEmpty ? settings.updatedAt : updated.updatedAt
        )
        savingSummaryLanguage = false
        demo = dto.demo
        summaryError = nil
        onToast(s("voice_vocab_summary_saved"), false)
        return true
    }

    // MARK: - Helpers

    private func describeVocabularyError(_ reason: VocabularyValidationError, remaining: Int) -> String {
        switch reason {
        case .empty:
            return s("voice_vocab_err_empty")
        case .invalidChars:
            return s("voice_vocab_err_invalid_chars")
        case .tooLong:
            return fmt("voice_vocab_err_too_long", Int64(VoiceVocabularyLimits.maxCustomVocabularyTermRunes))
        case .duplicateOnly:
            return s("voice_vocab_err_duplicate_only")
        case .limitReached:
            return fmt(
                "voice_vocab_err_limit_reached",
                Int64(VoiceVocabularyLimits.maxCustomVocabularyTerms),
                Int64(VoiceVocabularyLimits.maxCustomVocabularyTerms)
            )
        case .exceedsLimit:
            return fmt(
                "voice_vocab_err_exceeds_limit",
                Int64(remaining),
                Int64(VoiceVocabularyLimits.maxCustomVocabularyTerms)
            )
        }
    }

    private func pruneWikiSelection(
        _ selected: Set<String>,
        suggestions: [NormalizedWikiSuggestion],
        currentVocabulary: [String]
    ) -> Set<String> {
        guard !selected.isEmpty else { return [] }
        let existingKeys = Set(currentVocabulary.map { VoiceVocabularyModel.normalizeVocabularyKey($0) })
        let allowed = Set(
            suggestions
                .filter { !$0.alreadyInVocabulary && !existingKeys.contains($0.key) }
                .map(\.key)
        )
        let limit = VoiceVocabularyModel.remainingVocabularySlots(existingCount: currentVocabulary.count)
        var out = Set<String>()
        for key in selected {
            if out.count >= limit { break }
            if allowed.contains(key) {
                out.insert(key)
            }
        }
        return out
    }
}
