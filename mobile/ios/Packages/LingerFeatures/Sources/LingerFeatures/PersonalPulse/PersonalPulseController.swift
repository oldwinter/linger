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
    private var editionGen: UInt64 = 0
    private var prefsGen: UInt64 = 0
    private var ideaGen: UInt64 = 0
    private var screenVisible: Bool = false
    private var inFlightMomentKeys: Set<String> = []
    private var pendingHiddenMomentKeys: Set<String> = []
    private var committedHiddenKeys: Set<String> = []
    private var markSeenTask: Task<Void, Never>?
    private var generatingPollTask: Task<Void, Never>?
    private var generatingPollToken: UUID?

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
        editionGen &+= 1
        prefsGen &+= 1
        ideaGen &+= 1
        cancelBackgroundTasks()
        inFlightMomentKeys.removeAll()
        pendingHiddenMomentKeys.removeAll()
        committedHiddenKeys.removeAll()
        loading = false
        isRefreshing = false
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
        screenVisible = visible
        if !visible {
            cancelGeneratingPoll()
        } else if edition?.generating == true {
            startGeneratingPollIfNeeded(epoch: hostEpoch, workspace: workspaceProvider())
        }
    }

    public func selectCategory(_ next: PersonalPulseCategoryFilter, workspace: WorkspaceLease? = nil) async {
        if category == next && loaded { return }
        cancelGeneratingPoll()
        category = next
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
        if resp.code == "WORKSPACE_CHANGED" {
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
            loading = false
            isRefreshing = false
            loaded = true
            offline = true
            errorMessage = nil
            return
        }

        // P2-3 & P2-6: Coalesce rapid manual refresh=true calls synchronously before any suspension,
        // and never re-queue async generation while synthesis is already running.
        if refresh {
            if isRefreshing || edition?.generating == true {
                return
            }
            isRefreshing = true
        } else {
            isRefreshing = false
        }

        let epoch = hostEpoch
        briefGen &+= 1
        let gen = briefGen

        loading = true
        offline = false
        category = activeCategory
        errorMessage = nil

        let capturedLease = workspace ?? workspaceProvider()
        let payload = buildBriefPayload(category: activeCategory, refresh: refresh)
        let resp = await dispatch(type: "pulse.brief.get", payload: payload, workspace: capturedLease)
        guard hostEpoch == epoch, briefGen == gen else { return }

        applyBriefResponse(resp, epoch: epoch, workspace: capturedLease, silent: false, isManualRefresh: refresh)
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
        if resp.code == "WORKSPACE_CHANGED" { return }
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
        workspace: WorkspaceLease?,
        silent: Bool,
        isManualRefresh: Bool = false
    ) {
        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulseBriefDTO.self) {
            editionGen &+= 1
            let prevRefDay = edition?.referenceDay ?? ""
            if isManualRefresh,
               !prevRefDay.isEmpty,
               !decoded.edition.referenceDay.isEmpty,
               decoded.edition.referenceDay != prevRefDay
            {
                committedHiddenKeys.removeAll()
            }
            let hiddenKeys = pendingHiddenMomentKeys.union(committedHiddenKeys)
            let reconciledEdition = reconcileHiddenMoments(decoded.edition, hiddenKeys: hiddenKeys)

            loading = false
            if !silent {
                isRefreshing = false
            }
            loaded = true
            demo = decoded.demo
            offline = false
            edition = reconciledEdition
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
                startGeneratingPollIfNeeded(epoch: epoch, workspace: workspace)
            } else {
                cancelGeneratingPoll()
            }
            return
        }

        if silent || resp.code == "WORKSPACE_CHANGED" {
            if !silent {
                loading = false
                isRefreshing = false
            }
            return
        }

        loading = false
        isRefreshing = false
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

    private func reconcileHiddenMoments(
        _ incoming: PersonalMomentsEditionResponseDTO,
        hiddenKeys: Set<String>
    ) -> PersonalMomentsEditionResponseDTO {
        guard !hiddenKeys.isEmpty else { return incoming }
        let filteredCurated = incoming.moments.filter { !hiddenKeys.contains($0.key) }
        let filteredOverflow = incoming.overflowMoments.filter { !hiddenKeys.contains($0.key) }
        let removed = (incoming.moments.count - filteredCurated.count)
            + (incoming.overflowMoments.count - filteredOverflow.count)
        guard removed > 0 else { return incoming }
        return copyEdition(
            incoming,
            moments: filteredCurated,
            overflowMoments: filteredOverflow,
            hiddenCount: incoming.hiddenCount + removed
        )
    }

    private func startGeneratingPollIfNeeded(epoch: UInt64, workspace: WorkspaceLease?) {
        guard screenVisible, maxGeneratingPolls > 0 else { return }
        guard !(isOffline() && !isDemoMode()) else { return }
        guard generatingPollTask == nil else { return }
        let pollCategory = category
        let capturedLease = workspace ?? workspaceProvider()
        let pollToken = UUID()
        generatingPollToken = pollToken

        generatingPollTask = Task { [weak self] in
            defer {
                if let self, self.generatingPollToken == pollToken {
                    self.generatingPollTask = nil
                    self.generatingPollToken = nil
                }
            }
            var attempts = 0
            while !Task.isCancelled && attempts < (self?.maxGeneratingPolls ?? 0) {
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

                let payload = self.buildBriefPayload(category: pollCategory, refresh: false)
                let resp = await self.dispatch(type: "pulse.brief.get", payload: payload, workspace: capturedLease)
                guard !Task.isCancelled,
                      self.hostEpoch == epoch,
                      self.screenVisible,
                      self.category == pollCategory else { return }
                guard resp.ok, let decoded = try? resp.data?.decode(PersonalPulseBriefDTO.self) else { return }
                self.applyBriefResponse(resp, epoch: epoch, workspace: capturedLease, silent: true)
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
        let targetList = fromOverflow ? currentEdition.overflowMoments : currentEdition.moments
        guard let originalIndex = targetList.firstIndex(where: { $0.key == key }) else { return }

        let epoch = hostEpoch
        let startEditionGen = editionGen
        let removesFromStream = action == .snooze8h || action == .lessLikeThis

        inFlightMomentKeys.insert(key)
        pendingFeedbackKeys.insert(key)
        if removesFromStream {
            pendingHiddenMomentKeys.insert(key)
        }
        errorMessage = nil

        // Optimistically remove the card while keeping the Undo / mute banner hidden
        // until the server commits so Undo can never race ahead of the feedback POST.
        if removesFromStream {
            edition = copyEdition(
                currentEdition,
                moments: currentEdition.moments.filter { $0.key != key },
                overflowMoments: currentEdition.overflowMoments.filter { $0.key != key },
                hiddenCount: currentEdition.hiddenCount + 1
            )
        }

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
        if epochMatches {
            inFlightMomentKeys.remove(key)
            pendingHiddenMomentKeys.remove(key)
            pendingFeedbackKeys.remove(key)
        }
        guard epochMatches else { return }

        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulseFeedbackResultDTO.self) {
            if removesFromStream {
                committedHiddenKeys.insert(key)
            }
            let savedPocketConfirmed = decoded.result.savedToPocketNote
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
                undoBanner = PersonalPulseUndoBanner(
                    moment: item,
                    action: action,
                    fromOverflow: fromOverflow,
                    messageKey: "pulse_toast_snoozed",
                    canUndo: true
                )
            } else if action == .lessLikeThis {
                // TeamHub stay_silent writes a 30-day topic suppression with no acknowledge
                // reversal; surface an honest non-undoable notice instead.
                undoBanner = PersonalPulseUndoBanner(
                    moment: item,
                    action: action,
                    fromOverflow: fromOverflow,
                    messageKey: "pulse_muted_notice_30d",
                    canUndo: false
                )
            }
            return
        }

        // P1-1: Never roll back into a new workspace when rejected with WORKSPACE_CHANGED or stale lease.
        if resp.code == "WORKSPACE_CHANGED" || !lease.isCurrent {
            return
        }

        // Per-item rollback: only restore THIS failed moment if still on the same
        // edition generation & matching filter — never revive unrelated muted cards.
        if removesFromStream,
           editionGen == startEditionGen,
           !committedHiddenKeys.contains(key),
           PersonalPulseValidation.matchesCategory(item, filter: category),
           let current = edition
        {
            edition = reinsertMoment(current, item: item, fromOverflow: fromOverflow, preferredIndex: originalIndex)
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
            committedHiddenKeys.remove(key)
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
            if PersonalPulseValidation.matchesCategory(restored, filter: category), let current = edition {
                edition = reinsertMoment(current, item: restored, fromOverflow: banner.fromOverflow, preferredIndex: 0)
            }
            if undoBanner?.token == bannerToken {
                undoBanner = nil
            }
            onToast(TownL10n.string("pulse_toast_undone", language: lang), false)
            return
        }

        if resp.code == "WORKSPACE_CHANGED" || !lease.isCurrent { return }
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

        if resp.code == "WORKSPACE_CHANGED" { return false }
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

        if resp.code == "WORKSPACE_CHANGED" { return false }
        ideaErrorMessage = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            fallbackKey: "pulse_err_idea",
            language: lang
        )
        return false
    }

    // MARK: - Helpers

    private func reinsertMoment(
        _ current: PersonalMomentsEditionResponseDTO,
        item: PersonalMomentItemDTO,
        fromOverflow: Bool,
        preferredIndex: Int
    ) -> PersonalMomentsEditionResponseDTO {
        if fromOverflow {
            guard !current.overflowMoments.contains(where: { $0.key == item.key }) else { return current }
            var next = current.overflowMoments
            let idx = min(max(0, preferredIndex), next.count)
            next.insert(item, at: idx)
            return copyEdition(
                current,
                overflowMoments: next,
                hiddenCount: max(0, current.hiddenCount - 1)
            )
        }
        guard !current.moments.contains(where: { $0.key == item.key }) else { return current }
        var next = current.moments
        let idx = min(max(0, preferredIndex), next.count)
        next.insert(item, at: idx)
        return copyEdition(
            current,
            moments: next,
            hiddenCount: max(0, current.hiddenCount - 1)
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
            newCount: current.newCount,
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
