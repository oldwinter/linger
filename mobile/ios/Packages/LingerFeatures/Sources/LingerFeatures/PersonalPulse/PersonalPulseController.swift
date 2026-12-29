import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Observable controller for Personal Pulse v2 "Today's Brief" on iOS (1:1 parity with Android
/// `PersonalPulseController.kt`):
/// - Dispatches EVERY `pulse.*` action strictly through a captured `WorkspaceLease`
/// - Tracks `curationLoaded` explicitly and never overwrites unloaded preferences or server timezone
/// - Surfaces committed Undo for Snooze 8h and honest non-undoable 30-day notice for `stay_silent`
/// - Serializes per-moment mutations and reconciles failed rollbacks per item
/// - Validates Unicode scalar bounds visibly without silent truncation
/// - Runs bounded, cancellable `refresh=false` polling while `generating == true` on a visible screen
@MainActor
@Observable
public final class PersonalPulseController {
    public static let defaultGeneratingPollIntervalNs: UInt64 = 2_500_000_000
    public static let defaultMaxGeneratingPolls: Int = 6

    public var loading: Bool = false
    public var isRefreshing: Bool = false
    public var generatingPollingActive: Bool = false
    public var generatingPollExhausted: Bool = false
    public var loaded: Bool = false
    public var demo: Bool = false
    public var offline: Bool = false
    public var category: PersonalPulseCategoryFilter = .all
    public var edition: PersonalMomentsEditionResponseDTO?
    public var curation: PersonalPulseCurationDTO?
    public var curationLoaded: Bool = false
    public var curationLoading: Bool = false
    public var curationLoadErrorMessage: String?
    public var pendingFeedbackKeys: Set<String> = []
    public var acknowledgedKeys: Set<String> = []
    public var savedPocketKeys: Set<String> = []
    public var undoBanner: PersonalPulseUndoBanner?
    public var undoing: Bool = false
    public var savingPreferences: Bool = false
    public var savingIdea: Bool = false
    public var overflowExpanded: Bool = false
    public var errorMessage: String?
    public var prefsErrorMessage: String?
    public var ideaErrorMessage: String?

    private let bridge: any CoreBridgeClient
    private let workspaceProvider: () -> WorkspaceLease?
    private let onWorkspaceChanged: () -> Void
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private let generatingPollIntervalNs: UInt64
    private let maxGeneratingPolls: Int

    private var boundScopeKey: WorkIdentityScopeKey?
    private var hostEpoch: UInt64 = 0
    private var briefGen: UInt64 = 0
    private var briefRequestSeq: UInt64 = 0
    private var activeManualRefreshToken: UUID?
    private var prefsGen: UInt64 = 0
    private var ideaGen: UInt64 = 0
    private var screenVisible: Bool = false
    private var inFlightMomentKeys: Set<String> = []
    private var pendingHiddenMomentKeys: Set<String> = []
    private var committedHiddenAfterSeq: [String: UInt64] = [:]
    private var latestServerEdition: PersonalMomentsEditionResponseDTO?
    private var latestServerEditionSeq: UInt64 = 0
    private var markSeenTask: Task<Void, Never>?
    private var generatingPollTask: Task<Void, Never>?
    private var generatingPollToken: UUID?

    private func isStaleWorkspaceCode(_ code: String?) -> Bool {
        let upper = code?.uppercased() ?? ""
        return upper == "WORKSPACE_CHANGED" || upper == "STALE_SCOPE"
    }

    private func isDifferentEditionDate(_ lhs: String, _ rhs: String) -> Bool {
        !lhs.isEmpty && !rhs.isEmpty && lhs != rhs
    }

    public init(
        bridge: any CoreBridgeClient,
        workspaceProvider: @escaping () -> WorkspaceLease?,
        onWorkspaceChanged: @escaping () -> Void = {},
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void = { _, _ in },
        generatingPollIntervalNs: UInt64 = PersonalPulseController.defaultGeneratingPollIntervalNs,
        maxGeneratingPolls: Int = PersonalPulseController.defaultMaxGeneratingPolls
    ) {
        self.bridge = bridge
        self.workspaceProvider = workspaceProvider
        self.onWorkspaceChanged = onWorkspaceChanged
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.onToast = onToast
        self.generatingPollIntervalNs = generatingPollIntervalNs
        self.maxGeneratingPolls = maxGeneratingPolls
    }

    public func syncScope(_ scope: WorkIdentityScopeKey) {
        if let prev = boundScopeKey, prev.boundaryKey != scope.boundaryKey {
            reset()
        }
        boundScopeKey = scope
    }

    public func reset() {
        hostEpoch &+= 1
        briefGen &+= 1
        briefRequestSeq &+= 1
        activeManualRefreshToken = nil
        prefsGen &+= 1
        ideaGen &+= 1
        cancelBackgroundTasks()
        inFlightMomentKeys.removeAll()
        pendingHiddenMomentKeys.removeAll()
        committedHiddenAfterSeq.removeAll()
        latestServerEdition = nil
        latestServerEditionSeq = 0
        loading = false
        isRefreshing = false
        generatingPollingActive = false
        generatingPollExhausted = false
        loaded = false
        demo = false
        offline = false
        category = .all
        edition = nil
        curation = nil
        curationLoaded = false
        curationLoading = false
        curationLoadErrorMessage = nil
        pendingFeedbackKeys = []
        acknowledgedKeys = []
        savedPocketKeys = []
        undoBanner = nil
        undoing = false
        savingPreferences = false
        savingIdea = false
        overflowExpanded = false
        errorMessage = nil
        prefsErrorMessage = nil
        ideaErrorMessage = nil
    }

    public func setScreenVisible(_ visible: Bool) {
        let changed = (screenVisible != visible)
        screenVisible = visible
        if !visible {
            cancelGeneratingPoll()
        } else if (changed || !generatingPollExhausted), edition?.generating == true {
            startGeneratingPollIfNeeded(epoch: hostEpoch, workspace: workspaceProvider())
        }
    }

    public func selectCategory(_ next: PersonalPulseCategoryFilter, workspace: WorkspaceLease? = nil) async {
        if category == next && loaded { return }
        cancelGeneratingPoll()
        briefGen &+= 1
        generatingPollExhausted = false
        category = next
        if let raw = latestServerEdition {
            edition = projectVisibleEdition(raw, seq: latestServerEditionSeq, filter: next)
        }
        errorMessage = nil
        await loadBrief(category: next, refresh: false, workspace: workspace)
    }

    private func validateWorkspaceLease(_ explicitWorkspace: WorkspaceLease?) -> WorkspaceLease? {
        guard let activeWorkspace = workspaceProvider(), activeWorkspace.isCurrent else {
            return nil
        }
        if let explicitWorkspace, explicitWorkspace !== activeWorkspace {
            return nil
        }
        let lease = explicitWorkspace ?? activeWorkspace
        guard lease.isCurrent else {
            return nil
        }
        return lease
    }

    /// Always dispatches via a validated, workspace-stamped `WorkspaceLease`. Never falls back to unstamped calls.
    private func dispatch(
        type: String,
        payload: JSONValue? = nil,
        workspace explicitWorkspace: WorkspaceLease? = nil
    ) async -> ActionResponseDTO {
        guard let lease = validateWorkspaceLease(explicitWorkspace) else {
            return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED")
        }
        let resp = await bridge.dispatch(type: type, payload: payload, workspace: lease)
        if isStaleWorkspaceCode(resp.code) {
            if workspaceProvider() === lease {
                onWorkspaceChanged()
            }
            lease.invalidate()
        }
        return resp
    }

    public func loadBrief(
        category targetCategory: PersonalPulseCategoryFilter? = nil,
        refresh: Bool = false,
        workspace: WorkspaceLease? = nil
    ) async {
        let activeCategory = targetCategory ?? category
        if isOffline() && !isDemoMode() {
            cancelGeneratingPoll()
            // R6 P3: Preserve activeManualRefreshToken / isRefreshing across offline category
            // switches until the in-flight manual refresh completes or reset() runs.
            loading = false
            generatingPollingActive = false
            generatingPollExhausted = false
            loaded = true
            offline = true
            category = activeCategory
            errorMessage = nil
            return
        }

        // P2-4 & P2-5: Keep manual refresh ownership independent of category loads,
        // coalesce rapid manual taps synchronously before any suspension, block only
        // while bounded generating polling is actively running, and downgrade retries
        // while edition.generating == true to non-forcing refresh=false status checks.
        let wireRefresh: Bool
        let manualToken: UUID?
        if refresh {
            if isRefreshing || generatingPollingActive {
                return
            }
            let token = UUID()
            activeManualRefreshToken = token
            manualToken = token
            isRefreshing = true
            generatingPollExhausted = false
            wireRefresh = edition?.generating != true
        } else {
            manualToken = nil
            wireRefresh = false
        }

        let epoch = hostEpoch
        briefGen &+= 1
        let gen = briefGen
        briefRequestSeq &+= 1
        let requestSeq = briefRequestSeq

        loading = true
        offline = false
        category = activeCategory
        errorMessage = nil

        let capturedLease = workspace ?? workspaceProvider()
        let payload = buildBriefPayload(category: activeCategory, refresh: wireRefresh)
        let resp = await dispatch(type: "pulse.brief.get", payload: payload, workspace: capturedLease)
        if let manualToken, hostEpoch == epoch, activeManualRefreshToken == manualToken {
            activeManualRefreshToken = nil
            isRefreshing = false
        }
        guard hostEpoch == epoch, briefGen == gen else { return }

        applyBriefResponse(
            resp,
            epoch: epoch,
            requestSeq: requestSeq,
            workspace: capturedLease,
            silent: false,
            allowStartGeneratingPoll: true
        )
    }

    public func reloadPreferences(workspace: WorkspaceLease? = nil) async {
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            curationLoading = false
            curationLoadErrorMessage = TownL10n.string("pulse_offline_title", language: lang)
            return
        }
        if curationLoading { return }

        let epoch = hostEpoch
        prefsGen &+= 1
        let gen = prefsGen
        curationLoading = true
        curationLoadErrorMessage = nil
        prefsErrorMessage = nil

        let resp = await dispatch(type: "pulse.preferences.get", payload: nil, workspace: workspace)
        guard hostEpoch == epoch, prefsGen == gen else { return }
        curationLoading = false

        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulsePreferencesDTO.self) {
            curation = decoded.curation
            curationLoaded = true
            curationLoadErrorMessage = nil
            prefsErrorMessage = nil
            return
        }
        if isStaleWorkspaceCode(resp.code) { return }
        curationLoadErrorMessage = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            fallbackKey: "pulse_prefs_load_failed",
            language: lang
        )
    }

    private func buildBriefPayload(category: PersonalPulseCategoryFilter, refresh: Bool) -> JSONValue {
        let tzOffsetMinutes = Int64(TimeZone.current.secondsFromGMT() / 60)
        let locale = languageProvider().resolvedCode
        return .object([
            "category": .string(category.rawValue),
            "refresh": .bool(refresh),
            "tz_offset_minutes": .integer(tzOffsetMinutes),
            "locale": .string(locale),
        ])
    }

    private func applyBriefResponse(
        _ resp: ActionResponseDTO,
        epoch: UInt64,
        requestSeq: UInt64,
        workspace: WorkspaceLease?,
        silent: Bool,
        allowStartGeneratingPoll: Bool = true
    ) {
        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulseBriefDTO.self) {
            guard requestSeq >= latestServerEditionSeq else { return }
            let prevEditionDate = latestServerEdition?.referenceDay ?? ""
            if isDifferentEditionDate(prevEditionDate, decoded.edition.referenceDay) {
                // R7 P2: Day rollover clears all stale previous-day committed hides immediately.
                committedHiddenAfterSeq.removeAll()
            } else {
                // P2-3: Prune sequence-bound committed hides from earlier brief requests;
                // requests initiated AFTER a hide committed are authoritative (expired 8h snoozes reappear).
                committedHiddenAfterSeq = committedHiddenAfterSeq.filter { $0.value >= requestSeq }
            }
            latestServerEdition = decoded.edition
            latestServerEditionSeq = requestSeq
            let reconciledEdition = projectVisibleEdition(decoded.edition, seq: requestSeq, filter: category)

            // R6 P2-4 + R7 P2: Retire any cross-day Undo banner immediately on day rollover
            // (regardless of requestSeq), or on an authoritative same-day post-commit GET
            // that returns the moment in curated/overflow.
            if let banner = undoBanner {
                let editionDateChanged = isDifferentEditionDate(banner.editionDate, decoded.edition.referenceDay)
                let momentReturned = decoded.edition.moments.contains(where: { $0.key == banner.moment.key })
                    || decoded.edition.overflowMoments.contains(where: { $0.key == banner.moment.key })
                if editionDateChanged || (requestSeq > banner.committedAfterSeq && momentReturned) {
                    undoBanner = nil
                }
            }

            loading = false
            loaded = true
            demo = decoded.demo
            offline = false
            edition = reconciledEdition
            if !reconciledEdition.generating {
                generatingPollExhausted = false
            }
            let incomingCurationLoaded = decoded.curation != nil && (decoded.curationLoaded || decoded.demo)
            if incomingCurationLoaded, let cur = decoded.curation {
                curation = cur
                curationLoaded = true
                curationLoadErrorMessage = nil
            } else if !curationLoaded {
                curationLoadErrorMessage = TownL10n.string("pulse_prefs_load_failed", language: languageProvider())
            }
            errorMessage = nil

            if reconciledEdition.moments.contains(where: \.isNew) {
                markSeenTask?.cancel()
                markSeenTask = Task { [weak self] in
                    guard let self, !Task.isCancelled, self.hostEpoch == epoch else { return }
                    _ = await self.dispatch(type: "pulse.brief.markSeen", payload: nil, workspace: workspace)
                }
            }
            if reconciledEdition.generating {
                if allowStartGeneratingPoll {
                    startGeneratingPollIfNeeded(epoch: epoch, workspace: workspace)
                }
            } else {
                cancelGeneratingPoll()
            }
            return
        }

        if silent || isStaleWorkspaceCode(resp.code) {
            if !silent {
                loading = false
            }
            return
        }

        loading = false
        loaded = true
        let code = resp.code?.uppercased() ?? ""
        let isOfflineErr = code == "NOT_CONNECTED" || code == "HOST_OFFLINE" || isOffline()
        offline = isOfflineErr && !isDemoMode()
        if !(isOfflineErr && edition == nil) {
            errorMessage = PersonalPulseValidation.safeErrorMessage(
                code: resp.code,
                fallbackKey: "pulse_err_load",
                language: languageProvider()
            )
        }
    }

    /// Pure projection bound strictly to `filter`, sequence-bound hidden keys, and
    /// canonical cross-list key deduplication (`curated` then `overflow`).
    private func projectVisibleEdition(
        _ raw: PersonalMomentsEditionResponseDTO,
        seq: UInt64,
        filter: PersonalPulseCategoryFilter? = nil
    ) -> PersonalMomentsEditionResponseDTO {
        let activeFilter = filter ?? category
        var hiddenKeys = pendingHiddenMomentKeys
        for (key, committedSeq) in committedHiddenAfterSeq where seq <= committedSeq {
            hiddenKeys.insert(key)
        }
        var seenKeys = Set<String>()
        var filteredCurated: [PersonalMomentItemDTO] = []
        filteredCurated.reserveCapacity(raw.moments.count)
        var hiddenAdded = 0
        for item in raw.moments {
            guard PersonalPulseValidation.matchesCategory(item, filter: activeFilter) else { continue }
            if hiddenKeys.contains(item.key) {
                if seenKeys.insert(item.key).inserted { hiddenAdded += 1 }
                continue
            }
            if seenKeys.insert(item.key).inserted {
                filteredCurated.append(item)
            }
        }
        var filteredOverflow: [PersonalMomentItemDTO] = []
        filteredOverflow.reserveCapacity(raw.overflowMoments.count)
        for item in raw.overflowMoments {
            guard PersonalPulseValidation.matchesCategory(item, filter: activeFilter) else { continue }
            if hiddenKeys.contains(item.key) {
                if seenKeys.insert(item.key).inserted { hiddenAdded += 1 }
                continue
            }
            if seenKeys.insert(item.key).inserted {
                filteredOverflow.append(item)
            }
        }
        let unchanged = hiddenAdded == 0
            && filteredCurated.count == raw.moments.count
            && filteredOverflow.count == raw.overflowMoments.count
        guard !unchanged else { return raw }
        return copyEdition(
            raw,
            moments: filteredCurated,
            overflowMoments: filteredOverflow,
            hiddenCount: raw.hiddenCount + hiddenAdded
        )
    }

    private func startGeneratingPollIfNeeded(epoch: UInt64, workspace: WorkspaceLease?) {
        guard screenVisible, maxGeneratingPolls > 0 else { return }
        guard !(isOffline() && !isDemoMode()) else { return }
        guard !generatingPollingActive, generatingPollTask == nil else { return }
        let pollCategory = category
        let capturedLease = workspace ?? workspaceProvider()
        let maxPolls = maxGeneratingPolls
        let pollToken = UUID()
        generatingPollToken = pollToken
        generatingPollingActive = true
        generatingPollExhausted = false

        generatingPollTask = Task { [weak self] in
            var attempts = 0
            defer {
                if let self, self.generatingPollToken == pollToken {
                    self.generatingPollTask = nil
                    self.generatingPollToken = nil
                    self.generatingPollingActive = false
                    self.generatingPollExhausted = (
                        self.hostEpoch == epoch
                            && self.edition?.generating == true
                            && attempts >= maxPolls
                    )
                }
            }
            while !Task.isCancelled && attempts < maxPolls {
                guard let self else { return }
                if self.generatingPollIntervalNs > 0 {
                    try? await Task.sleep(nanoseconds: self.generatingPollIntervalNs)
                }
                guard !Task.isCancelled,
                      self.hostEpoch == epoch,
                      self.screenVisible,
                      !(self.isOffline() && !self.isDemoMode()),
                      self.category == pollCategory,
                      self.edition?.generating == true else { return }
                if let lease = capturedLease, !lease.isCurrent { return }
                attempts += 1

                self.briefRequestSeq &+= 1
                let requestSeq = self.briefRequestSeq
                let payload = self.buildBriefPayload(category: pollCategory, refresh: false)
                let resp = await self.dispatch(type: "pulse.brief.get", payload: payload, workspace: capturedLease)
                guard !Task.isCancelled,
                      self.hostEpoch == epoch,
                      self.screenVisible,
                      self.category == pollCategory else { return }
                guard resp.ok, let decoded = try? resp.data?.decode(PersonalPulseBriefDTO.self) else { return }
                self.applyBriefResponse(
                    resp,
                    epoch: epoch,
                    requestSeq: requestSeq,
                    workspace: capturedLease,
                    silent: true,
                    allowStartGeneratingPoll: false
                )
                if !decoded.edition.generating {
                    return
                }
            }
        }
    }

    private func cancelGeneratingPoll() {
        generatingPollTask?.cancel()
        generatingPollTask = nil
        generatingPollToken = nil
        generatingPollingActive = false
    }

    private func cancelBackgroundTasks() {
        markSeenTask?.cancel()
        markSeenTask = nil
        cancelGeneratingPoll()
    }

    public func submitFeedback(
        item: PersonalMomentItemDTO,
        action: PersonalPulseFeedbackKind,
        fromOverflow: Bool = false,
        workspace: WorkspaceLease? = nil
    ) async {
        // P1-1: Validate captured WorkspaceLease & active edition membership BEFORE
        // performing any optimistic mutation or dispatching a feedback POST.
        guard let lease = validateWorkspaceLease(workspace) else { return }
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            offline = true
            onToast(TownL10n.string("pulse_offline_title", language: lang), true)
            return
        }
        let key = item.key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty, !inFlightMomentKeys.contains(key), !pendingFeedbackKeys.contains(key) else { return }
        guard let currentEdition = edition else { return }
        let initiatingEditionDate = currentEdition.referenceDay
        let targetList = fromOverflow ? currentEdition.overflowMoments : currentEdition.moments
        guard targetList.contains(where: { $0.key == key }) else { return }

        let epoch = hostEpoch
        let removesFromStream = action == .snooze8h || action == .lessLikeThis

        inFlightMomentKeys.insert(key)
        pendingFeedbackKeys.insert(key)
        if removesFromStream {
            pendingHiddenMomentKeys.insert(key)
            if let raw = latestServerEdition {
                edition = projectVisibleEdition(raw, seq: latestServerEditionSeq, filter: category)
            }
        }
        errorMessage = nil

        var obj: [String: JSONValue] = [
            "moment_key": .string(key),
            "action": .string(action.rawValue),
            "locale": .string(lang.resolvedCode),
        ]
        if !item.title.isEmpty { obj["subject_title"] = .string(item.title) }
        if !item.kind.isEmpty { obj["moment_kind"] = .string(item.kind) }
        if action == .snooze8h {
            obj["snooze_hours"] = .integer(Int64(PersonalPulseValidation.snoozeHoursDefault))
        }
        if !item.topicSignature.isEmpty {
            obj["topic_signature"] = .string(item.topicSignature)
        }

        let resp = await dispatch(type: "pulse.moment.feedback", payload: .object(obj), workspace: lease)
        let epochMatches = (hostEpoch == epoch)
        let decodedFeedback = resp.ok ? (try? resp.data?.decode(PersonalPulseFeedbackResultDTO.self)) : nil
        let staleRejection = !resp.ok && (isStaleWorkspaceCode(resp.code) || !lease.isCurrent)
        let currentEditionDate: String = {
            if let rawDay = latestServerEdition?.referenceDay, !rawDay.isEmpty { return rawDay }
            return edition?.referenceDay ?? ""
        }()
        let rolledOverToNewDay = isDifferentEditionDate(initiatingEditionDate, currentEditionDate)
        var committedSeqForBanner: UInt64 = 0
        if epochMatches {
            inFlightMomentKeys.remove(key)
            if !rolledOverToNewDay && removesFromStream && (decodedFeedback != nil || staleRejection) {
                // R5 P2-3 + R6 P2-1 + R7 P2: Sequence-bind committed hides AND stale-scope
                // suppressions only when still on the initiating edition date.
                let prevSeq = committedHiddenAfterSeq[key] ?? 0
                let boundSeq = max(prevSeq, briefRequestSeq)
                committedHiddenAfterSeq[key] = boundSeq
                committedSeqForBanner = boundSeq
            }
            pendingHiddenMomentKeys.remove(key)
            pendingFeedbackKeys.remove(key)
        }
        guard epochMatches else { return }

        if let decoded = decodedFeedback {
            if removesFromStream, let raw = latestServerEdition {
                edition = projectVisibleEdition(raw, seq: latestServerEditionSeq, filter: category)
            }
            let savedPocketConfirmed = decoded.result.savedToPocketNote
            if let existingBanner = undoBanner,
               isDifferentEditionDate(existingBanner.editionDate, currentEditionDate)
            {
                undoBanner = nil
            }
            if action == .gotIt {
                acknowledgedKeys.insert(key)
                onToast(TownL10n.string("pulse_toast_got_it", language: lang), false)
            } else if action == .saveToPocket {
                if savedPocketConfirmed {
                    savedPocketKeys.insert(key)
                    onToast(TownL10n.string("pulse_toast_saved_pocket", language: lang), false)
                } else {
                    onToast(TownL10n.string("pulse_err_save_pocket", language: lang), true)
                }
            } else if action == .snooze8h {
                // R7 P2: Never arm a cross-day Undo banner if the active edition already rolled over.
                if !rolledOverToNewDay {
                    undoBanner = PersonalPulseUndoBanner(
                        moment: item,
                        action: action,
                        fromOverflow: fromOverflow,
                        messageKey: "pulse_toast_snoozed",
                        canUndo: true,
                        committedAfterSeq: committedSeqForBanner,
                        editionDate: initiatingEditionDate
                    )
                }
            } else if action == .lessLikeThis {
                // TeamHub stay_silent writes a 30-day topic suppression with no acknowledge
                // reversal; surface an honest non-undoable notice instead (same day only).
                if !rolledOverToNewDay {
                    undoBanner = PersonalPulseUndoBanner(
                        moment: item,
                        action: action,
                        fromOverflow: fromOverflow,
                        messageKey: "pulse_muted_notice_30d",
                        canUndo: false,
                        committedAfterSeq: committedSeqForBanner,
                        editionDate: initiatingEditionDate
                    )
                }
            }
            return
        }

        // R6 P2-1: Never roll back into a new workspace when rejected with WORKSPACE_CHANGED / STALE_SCOPE or stale lease.
        if staleRejection {
            return
        }

        // R6 P2-2: Re-project from latestServerEdition strictly under active category.
        if removesFromStream, let raw = latestServerEdition {
            edition = projectVisibleEdition(raw, seq: latestServerEditionSeq, filter: category)
        }
        if undoBanner?.moment.key == key {
            undoBanner = nil
        }
        let msg = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            fallbackKey: "pulse_err_feedback",
            language: lang
        )
        errorMessage = msg
        onToast(msg, true)
    }

    public func undoLastFeedback(workspace: WorkspaceLease? = nil) async {
        guard let lease = validateWorkspaceLease(workspace) else { return }
        guard let banner = undoBanner, !undoing else { return }
        // Only genuinely reversible actions (e.g. Snooze 8h) support Undo.
        guard banner.canUndo, banner.action != .lessLikeThis else { return }
        // R7 P2: Block cross-day Undo execution before dispatching acknowledge.
        let currentEditionDate: String = {
            if let rawDay = latestServerEdition?.referenceDay, !rawDay.isEmpty { return rawDay }
            return edition?.referenceDay ?? ""
        }()
        if isDifferentEditionDate(banner.editionDate, currentEditionDate) {
            if undoBanner?.token == banner.token {
                undoBanner = nil
            }
            return
        }
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            onToast(TownL10n.string("pulse_offline_title", language: lang), true)
            return
        }
        let key = banner.moment.key
        guard !inFlightMomentKeys.contains(key), !pendingFeedbackKeys.contains(key) else { return }

        let epoch = hostEpoch
        let bannerToken = banner.token
        inFlightMomentKeys.insert(key)
        pendingFeedbackKeys.insert(key)
        undoing = true
        errorMessage = nil

        var obj: [String: JSONValue] = [
            "moment_key": .string(key),
            "action": .string(PersonalPulseFeedbackKind.gotIt.rawValue),
        ]
        if !banner.moment.title.isEmpty { obj["subject_title"] = .string(banner.moment.title) }
        if !banner.moment.topicSignature.isEmpty { obj["topic_signature"] = .string(banner.moment.topicSignature) }

        let resp = await dispatch(type: "pulse.moment.feedback", payload: .object(obj), workspace: lease)
        let epochMatches = (hostEpoch == epoch)
        if epochMatches {
            inFlightMomentKeys.remove(key)
            pendingFeedbackKeys.remove(key)
            undoing = false
        }
        guard epochMatches else { return }

        if resp.ok {
            pendingHiddenMomentKeys.remove(key)
            committedHiddenAfterSeq.removeValue(forKey: key)
            let restored = PersonalMomentItemDTO(
                key: banner.moment.key,
                category: banner.moment.category,
                kind: banner.moment.kind,
                title: banner.moment.title,
                summary: banner.moment.summary,
                timestamp: banner.moment.timestamp,
                sourceLabel: banner.moment.sourceLabel,
                sourceRef: banner.moment.sourceRef,
                routePath: banner.moment.routePath,
                proof: banner.moment.proof,
                feedbackAction: PersonalPulseFeedbackKind.gotIt.rawValue,
                feedbackRuleId: banner.moment.feedbackRuleId,
                isNew: banner.moment.isNew,
                snoozedUntil: "",
                muted: false,
                priorityScore: banner.moment.priorityScore,
                goalId: banner.moment.goalId,
                evidenceRefs: banner.moment.evidenceRefs,
                recommendedAction: banner.moment.recommendedAction,
                topicSignature: banner.moment.topicSignature
            )
            if let curRaw = latestServerEdition {
                let updatedRaw = reconcileUndoneMoment(
                    curRaw,
                    snapshot: restored,
                    fromOverflow: banner.fromOverflow,
                    bannerEditionDate: banner.editionDate
                )
                latestServerEdition = updatedRaw
                edition = projectVisibleEdition(updatedRaw, seq: latestServerEditionSeq, filter: category)
            }
            if undoBanner?.token == bannerToken {
                undoBanner = nil
            }
            onToast(TownL10n.string("pulse_toast_undone", language: lang), false)
            return
        }

        if isStaleWorkspaceCode(resp.code) || !lease.isCurrent { return }
        let msg = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            fallbackKey: "pulse_err_feedback",
            language: lang
        )
        errorMessage = msg
        onToast(msg, true)
    }

    @discardableResult
    public func savePreferences(
        patch: PersonalPulsePreferencesPatch,
        workspace: WorkspaceLease? = nil
    ) async -> Bool {
        await savePreferences(
            focusPrompt: patch.focusPrompt,
            mutedTopics: patch.mutedTopics,
            autoNightlyEnabled: patch.autoNightlyEnabled,
            localMorningHour: patch.localMorningHour,
            timezone: patch.timezone,
            workspace: workspace
        )
    }

    @discardableResult
    public func savePreferences(
        focusPrompt: String? = nil,
        mutedTopics: [String]? = nil,
        autoNightlyEnabled: Bool? = nil,
        localMorningHour: Int? = nil,
        timezone: String? = nil,
        workspace: WorkspaceLease? = nil
    ) async -> Bool {
        if savingPreferences { return false }
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            prefsErrorMessage = TownL10n.string("pulse_offline_title", language: lang)
            return false
        }
        guard curationLoaded, let baseCuration = curation else {
            prefsErrorMessage = TownL10n.string("pulse_prefs_load_failed", language: lang)
            return false
        }
        let trimmedFocus = focusPrompt?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmedFocus,
           PersonalPulseValidation.countCodePoints(trimmedFocus) > PersonalPulseValidation.focusPromptMaxCodePoints
        {
            prefsErrorMessage = TownL10n.string("pulse_prefs_focus_too_long", language: lang)
            return false
        }
        let cleanMuted = mutedTopics.map(PersonalPulseValidation.normalizeMutedTopics)
        let clampedHour = localMorningHour.map(PersonalPulseValidation.clampMorningHour)
        let explicitTz = (timezone ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveTzToSend: String?
        if !explicitTz.isEmpty && explicitTz != baseCuration.timezone {
            effectiveTzToSend = explicitTz
        } else if baseCuration.timezone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let sysTz = TimeZone.current.identifier.trimmingCharacters(in: .whitespacesAndNewlines)
            effectiveTzToSend = sysTz.isEmpty ? "UTC" : sysTz
        } else {
            effectiveTzToSend = nil
        }

        let epoch = hostEpoch
        prefsGen &+= 1
        let gen = prefsGen
        savingPreferences = true
        prefsErrorMessage = nil

        let focusChanged = trimmedFocus != nil && trimmedFocus != baseCuration.focusPrompt
        let mutedChanged = cleanMuted != nil && cleanMuted != baseCuration.mutedTopics
        let nightlyChanged = autoNightlyEnabled != nil && autoNightlyEnabled != baseCuration.autoNightlyEnabled
        let hourChanged = clampedHour != nil && clampedHour != PersonalPulseValidation.clampMorningHour(baseCuration.localMorningHour)
        let anyChanged = focusChanged || mutedChanged || nightlyChanged || hourChanged || effectiveTzToSend != nil

        var obj: [String: JSONValue] = [:]
        if focusChanged, let trimmedFocus {
            obj["focus_prompt"] = .string(trimmedFocus)
        } else if !anyChanged {
            obj["focus_prompt"] = .string(baseCuration.focusPrompt)
        }
        if mutedChanged, let cleanMuted {
            obj["muted_topics"] = .array(cleanMuted.map(JSONValue.string))
        }
        if nightlyChanged, let autoNightlyEnabled {
            obj["auto_nightly_enabled"] = .bool(autoNightlyEnabled)
        }
        if hourChanged, let clampedHour {
            obj["local_morning_hour"] = .integer(Int64(clampedHour))
        }
        if let tz = effectiveTzToSend {
            obj["timezone"] = .string(tz)
        }

        let resp = await dispatch(type: "pulse.preferences.update", payload: .object(obj), workspace: workspace)
        guard hostEpoch == epoch, prefsGen == gen else { return false }
        savingPreferences = false

        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulsePreferencesDTO.self) {
            curation = decoded.curation
            curationLoaded = true
            curationLoadErrorMessage = nil
            prefsErrorMessage = nil
            onToast(TownL10n.string("pulse_prefs_saved_toast", language: lang), false)
            return true
        }

        if isStaleWorkspaceCode(resp.code) { return false }
        prefsErrorMessage = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            fallbackKey: "pulse_err_prefs",
            language: lang
        )
        return false
    }

    @discardableResult
    public func captureIdea(
        title: String,
        summary: String,
        workspace: WorkspaceLease? = nil
    ) async -> Bool {
        if savingIdea { return false }
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            ideaErrorMessage = TownL10n.string("pulse_idea_offline_hint", language: lang)
            return false
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanTitle.isEmpty {
            ideaErrorMessage = TownL10n.string("pulse_idea_title_required", language: lang)
            return false
        }
        if PersonalPulseValidation.countCodePoints(cleanTitle) > PersonalPulseValidation.ideaTitleMaxCodePoints {
            ideaErrorMessage = TownL10n.string("pulse_idea_title_too_long", language: lang)
            return false
        }
        let cleanSummary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
        if PersonalPulseValidation.countCodePoints(cleanSummary) > PersonalPulseValidation.ideaSummaryMaxCodePoints {
            ideaErrorMessage = TownL10n.string("pulse_idea_notes_too_long", language: lang)
            return false
        }

        let epoch = hostEpoch
        ideaGen &+= 1
        let gen = ideaGen
        savingIdea = true
        ideaErrorMessage = nil

        var obj: [String: JSONValue] = ["title": .string(cleanTitle)]
        if !cleanSummary.isEmpty {
            obj["summary"] = .string(cleanSummary)
        }

        let resp = await dispatch(type: "pulse.idea.create", payload: .object(obj), workspace: workspace)
        guard hostEpoch == epoch, ideaGen == gen else { return false }
        savingIdea = false

        if resp.ok, (try? resp.data?.decode(PersonalPulseIdeaResultDTO.self)) != nil {
            if let raw = latestServerEdition {
                let nextRawMetrics = PersonalMomentsMetricsDTO(
                    activeGoals: raw.metrics.activeGoals,
                    lockedContracts: raw.metrics.lockedContracts,
                    verifiedCheckpoints: raw.metrics.verifiedCheckpoints,
                    freshIdeas: raw.metrics.freshIdeas + 1,
                    completedWorkItems: raw.metrics.completedWorkItems,
                    activeProactiveRules: raw.metrics.activeProactiveRules
                )
                latestServerEdition = copyEdition(raw, metrics: nextRawMetrics)
            }
            if let current = edition {
                let nextMetrics = PersonalMomentsMetricsDTO(
                    activeGoals: current.metrics.activeGoals,
                    lockedContracts: current.metrics.lockedContracts,
                    verifiedCheckpoints: current.metrics.verifiedCheckpoints,
                    freshIdeas: current.metrics.freshIdeas + 1,
                    completedWorkItems: current.metrics.completedWorkItems,
                    activeProactiveRules: current.metrics.activeProactiveRules
                )
                edition = copyEdition(current, metrics: nextMetrics)
            }
            ideaErrorMessage = nil
            onToast(TownL10n.string("pulse_idea_saved_toast", language: lang), false)
            return true
        }

        if isStaleWorkspaceCode(resp.code) { return false }
        ideaErrorMessage = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            fallbackKey: "pulse_err_idea",
            language: lang
        )
        return false
    }

    // MARK: - Helpers

    /// R6 P2-3: Reconciles an undone moment strictly against `latestServerEdition`:
    /// - If the server edition already carries `snapshot.key` in EITHER curated or overflow
    ///   (e.g. a silent poll moved or refreshed it), keep that single up-to-date server copy
    ///   in its server-assigned list instead of inserting a duplicate stale snapshot.
    /// - Only when `snapshot.key` is absent from both lists (and edition dates match), strip
    ///   defensively and insert `snapshot` into its original list.
    private func reconcileUndoneMoment(
        _ current: PersonalMomentsEditionResponseDTO,
        snapshot: PersonalMomentItemDTO,
        fromOverflow: Bool,
        bannerEditionDate: String
    ) -> PersonalMomentsEditionResponseDTO {
        // R7 P2: Never mutate or insert yesterday's snapshot into a newer day's edition.
        guard !isDifferentEditionDate(bannerEditionDate, current.referenceDay) else { return current }
        let key = snapshot.key
        if current.moments.contains(where: { $0.key == key }) {
            let cleanedCurated = current.moments.map {
                $0.key == key ? clearSuppressionFlags($0) : $0
            }
            let dedupedOverflow = current.overflowMoments.filter { $0.key != key }
            return copyEdition(current, moments: cleanedCurated, overflowMoments: dedupedOverflow)
        }
        if current.overflowMoments.contains(where: { $0.key == key }) {
            let cleanedOverflow = current.overflowMoments.map {
                $0.key == key ? clearSuppressionFlags($0) : $0
            }
            return copyEdition(current, overflowMoments: cleanedOverflow)
        }
        let cleanCurated = current.moments.filter { $0.key != key }
        let cleanOverflow = current.overflowMoments.filter { $0.key != key }
        if fromOverflow {
            var nextOverflow = cleanOverflow
            nextOverflow.insert(snapshot, at: 0)
            return copyEdition(
                current,
                moments: cleanCurated,
                overflowMoments: nextOverflow,
                hiddenCount: max(0, current.hiddenCount - 1)
            )
        }
        var nextCurated = cleanCurated
        nextCurated.insert(snapshot, at: 0)
        return copyEdition(
            current,
            moments: nextCurated,
            overflowMoments: cleanOverflow,
            hiddenCount: max(0, current.hiddenCount - 1)
        )
    }

    private func clearSuppressionFlags(_ item: PersonalMomentItemDTO) -> PersonalMomentItemDTO {
        PersonalMomentItemDTO(
            key: item.key,
            category: item.category,
            kind: item.kind,
            title: item.title,
            summary: item.summary,
            timestamp: item.timestamp,
            sourceLabel: item.sourceLabel,
            sourceRef: item.sourceRef,
            routePath: item.routePath,
            proof: item.proof,
            feedbackAction: PersonalPulseFeedbackKind.gotIt.rawValue,
            feedbackRuleId: item.feedbackRuleId,
            isNew: item.isNew,
            snoozedUntil: "",
            muted: false,
            priorityScore: item.priorityScore,
            goalId: item.goalId,
            evidenceRefs: item.evidenceRefs,
            recommendedAction: item.recommendedAction,
            topicSignature: item.topicSignature
        )
    }

    private func copyEdition(
        _ current: PersonalMomentsEditionResponseDTO,
        metrics: PersonalMomentsMetricsDTO? = nil,
        moments: [PersonalMomentItemDTO]? = nil,
        overflowMoments: [PersonalMomentItemDTO]? = nil,
        hiddenCount: Int? = nil
    ) -> PersonalMomentsEditionResponseDTO {
        let nextMoments = moments ?? current.moments
        return PersonalMomentsEditionResponseDTO(
            editionSlot: current.editionSlot,
            referenceDay: current.referenceDay,
            generatedAt: current.generatedAt,
            headline: current.headline,
            summaryNarration: current.summaryNarration,
            metrics: metrics ?? current.metrics,
            focusPriorities: current.focusPriorities,
            moments: nextMoments,
            dreamingRules: current.dreamingRules,
            lastSeenAt: current.lastSeenAt,
            hiddenCount: hiddenCount ?? current.hiddenCount,
            newCount: moments != nil ? nextMoments.filter(\.isNew).count : current.newCount,
            cluesCount: current.cluesCount,
            locale: current.locale,
            synthesisMode: current.synthesisMode,
            highlights: current.highlights,
            generationSource: current.generationSource,
            generating: current.generating,
            modelName: current.modelName,
            curatedCount: nextMoments.count,
            overflowMoments: overflowMoments ?? current.overflowMoments
        )
    }
}
