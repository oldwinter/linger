import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Observable controller for Personal Pulse v2 "Today's Brief" on iOS (1:1 parity with Android
/// `PersonalPulseController.kt`).
@MainActor
@Observable
public final class PersonalPulseController {
    public var loading: Bool = false
    public var loaded: Bool = false
    public var demo: Bool = false
    public var offline: Bool = false
    public var category: PersonalPulseCategoryFilter = .all
    public var edition: PersonalMomentsEditionResponseDTO?
    public var curation: PersonalPulseCurationDTO?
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
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void

    private var boundScopeKey: WorkIdentityScopeKey?
    private var hostEpoch: UInt64 = 0
    private var briefGen: UInt64 = 0
    private var prefsGen: UInt64 = 0
    private var ideaGen: UInt64 = 0

    public init(
        bridge: any CoreBridgeClient,
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void = { _, _ in }
    ) {
        self.bridge = bridge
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
        briefGen &+= 1
        prefsGen &+= 1
        ideaGen &+= 1
        loading = false
        loaded = false
        demo = false
        offline = false
        category = .all
        edition = nil
        curation = nil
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

    public func selectCategory(_ next: PersonalPulseCategoryFilter) async {
        if category == next && loaded { return }
        category = next
        errorMessage = nil
        await loadBrief(category: next, refresh: false)
    }

    public func loadBrief(
        category targetCategory: PersonalPulseCategoryFilter? = nil,
        refresh: Bool = false
    ) async {
        let activeCategory = targetCategory ?? category
        if isOffline() && !isDemoMode() {
            loading = false
            loaded = true
            offline = true
            errorMessage = nil
            return
        }

        let epoch = hostEpoch
        briefGen &+= 1
        let gen = briefGen

        loading = true
        offline = false
        category = activeCategory
        errorMessage = nil

        let tzOffsetMinutes = Int64(TimeZone.current.secondsFromGMT() / 60)
        let locale = languageProvider().resolvedCode
        let payload: JSONValue = .object([
            "category": .string(activeCategory.rawValue),
            "refresh": .bool(refresh),
            "tz_offset_minutes": .integer(tzOffsetMinutes),
            "locale": .string(locale),
        ])

        let resp = await bridge.dispatch(type: "pulse.brief.get", payload: payload)
        guard hostEpoch == epoch, briefGen == gen else { return }

        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulseBriefDTO.self) {
            loading = false
            loaded = true
            demo = decoded.demo
            offline = false
            edition = decoded.edition
            if let cur = decoded.curation {
                curation = cur
            }
            errorMessage = nil
            if decoded.edition.moments.contains(where: \.isNew) {
                Task { [weak self] in
                    guard let self, self.hostEpoch == epoch else { return }
                    _ = await self.bridge.dispatch(type: "pulse.brief.markSeen", payload: nil)
                }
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
                rawMessage: resp.message,
                fallbackKey: "pulse_err_load",
                language: languageProvider()
            )
        }
    }

    public func reloadPreferences() async {
        if isOffline() && !isDemoMode() { return }
        let epoch = hostEpoch
        prefsGen &+= 1
        let gen = prefsGen
        let resp = await bridge.dispatch(type: "pulse.preferences.get", payload: nil)
        guard hostEpoch == epoch, prefsGen == gen else { return }
        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulsePreferencesDTO.self) {
            curation = decoded.curation
            prefsErrorMessage = nil
        }
    }

    public func submitFeedback(
        item: PersonalMomentItemDTO,
        action: PersonalPulseFeedbackKind,
        fromOverflow: Bool = false
    ) async {
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            offline = true
            onToast(TownL10n.string("pulse_offline_title", language: lang), true)
            return
        }
        let key = item.key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty, !pendingFeedbackKeys.contains(key) else { return }

        let epoch = hostEpoch
        let previousEdition = edition
        let removesFromStream = action == .snooze8h || action == .lessLikeThis

        pendingFeedbackKeys.insert(key)
        errorMessage = nil

        if removesFromStream, let current = edition {
            edition = PersonalMomentsEditionResponseDTO(
                editionSlot: current.editionSlot,
                referenceDay: current.referenceDay,
                generatedAt: current.generatedAt,
                headline: current.headline,
                summaryNarration: current.summaryNarration,
                metrics: current.metrics,
                focusPriorities: current.focusPriorities,
                moments: current.moments.filter { $0.key != key },
                dreamingRules: current.dreamingRules,
                lastSeenAt: current.lastSeenAt,
                hiddenCount: current.hiddenCount + 1,
                newCount: current.newCount,
                cluesCount: current.cluesCount,
                locale: current.locale,
                synthesisMode: current.synthesisMode,
                highlights: current.highlights,
                generationSource: current.generationSource,
                generating: current.generating,
                modelName: current.modelName,
                curatedCount: max(0, current.curatedCount - (fromOverflow ? 0 : 1)),
                overflowMoments: current.overflowMoments.filter { $0.key != key }
            )
            undoBanner = PersonalPulseUndoBanner(
                moment: item,
                action: action,
                fromOverflow: fromOverflow,
                messageKey: action == .lessLikeThis ? "pulse_toast_muted_cooldown" : "pulse_toast_snoozed"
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

        let resp = await bridge.dispatch(type: "pulse.moment.feedback", payload: .object(obj))
        guard hostEpoch == epoch else { return }
        pendingFeedbackKeys.remove(key)

        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulseFeedbackResultDTO.self) {
            if action == .gotIt {
                acknowledgedKeys.insert(key)
                onToast(TownL10n.string("pulse_toast_got_it", language: lang), false)
            } else if action == .saveToPocket || decoded.result.savedToPocketNote {
                savedPocketKeys.insert(key)
                onToast(TownL10n.string("pulse_toast_saved_pocket", language: lang), false)
            }
            return
        }

        if removesFromStream {
            edition = previousEdition
            if undoBanner?.moment.key == key {
                undoBanner = nil
            }
        }
        let msg = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            rawMessage: resp.message,
            fallbackKey: "pulse_err_feedback",
            language: lang
        )
        errorMessage = msg
        onToast(msg, true)
    }

    public func undoLastFeedback() async {
        guard let banner = undoBanner, !undoing else { return }
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            onToast(TownL10n.string("pulse_offline_title", language: lang), true)
            return
        }

        let epoch = hostEpoch
        undoing = true
        errorMessage = nil

        var obj: [String: JSONValue] = [
            "moment_key": .string(banner.moment.key),
            "action": .string(PersonalPulseFeedbackKind.gotIt.rawValue),
        ]
        if !banner.moment.title.isEmpty { obj["subject_title"] = .string(banner.moment.title) }
        if !banner.moment.topicSignature.isEmpty { obj["topic_signature"] = .string(banner.moment.topicSignature) }

        let resp = await bridge.dispatch(type: "pulse.moment.feedback", payload: .object(obj))
        guard hostEpoch == epoch else { return }
        undoing = false

        if resp.ok {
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
            if let current = edition {
                let nextMoments: [PersonalMomentItemDTO]
                let nextOverflow: [PersonalMomentItemDTO]
                if banner.fromOverflow {
                    nextMoments = current.moments
                    nextOverflow = current.overflowMoments.contains(where: { $0.key == restored.key })
                        ? current.overflowMoments
                        : [restored] + current.overflowMoments
                } else {
                    nextMoments = current.moments.contains(where: { $0.key == restored.key })
                        ? current.moments
                        : [restored] + current.moments
                    nextOverflow = current.overflowMoments
                }
                edition = PersonalMomentsEditionResponseDTO(
                    editionSlot: current.editionSlot,
                    referenceDay: current.referenceDay,
                    generatedAt: current.generatedAt,
                    headline: current.headline,
                    summaryNarration: current.summaryNarration,
                    metrics: current.metrics,
                    focusPriorities: current.focusPriorities,
                    moments: nextMoments,
                    dreamingRules: current.dreamingRules,
                    lastSeenAt: current.lastSeenAt,
                    hiddenCount: max(0, current.hiddenCount - 1),
                    newCount: current.newCount,
                    cluesCount: current.cluesCount,
                    locale: current.locale,
                    synthesisMode: current.synthesisMode,
                    highlights: current.highlights,
                    generationSource: current.generationSource,
                    generating: current.generating,
                    modelName: current.modelName,
                    curatedCount: nextMoments.count,
                    overflowMoments: nextOverflow
                )
            }
            undoBanner = nil
            onToast(TownL10n.string("pulse_toast_undone", language: lang), false)
            return
        }

        let msg = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            rawMessage: resp.message,
            fallbackKey: "pulse_err_feedback",
            language: lang
        )
        errorMessage = msg
        onToast(msg, true)
    }

    @discardableResult
    public func savePreferences(
        focusPrompt: String,
        mutedTopics: [String],
        autoNightlyEnabled: Bool,
        localMorningHour: Int,
        timezone: String = TimeZone.current.identifier
    ) async -> Bool {
        let lang = languageProvider()
        if isOffline() && !isDemoMode() {
            prefsErrorMessage = TownL10n.string("pulse_offline_title", language: lang)
            return false
        }
        let trimmedFocus = focusPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if PersonalPulseValidation.countCodePoints(trimmedFocus) > PersonalPulseValidation.focusPromptMaxCodePoints {
            prefsErrorMessage = TownL10n.string("pulse_prefs_focus_too_long", language: lang)
            return false
        }
        let cleanMuted = PersonalPulseValidation.normalizeMutedTopics(mutedTopics)
        let clampedHour = PersonalPulseValidation.clampMorningHour(localMorningHour)
        let cleanTz = timezone.trimmingCharacters(in: .whitespacesAndNewlines)

        let epoch = hostEpoch
        prefsGen &+= 1
        let gen = prefsGen
        savingPreferences = true
        prefsErrorMessage = nil

        let payload: JSONValue = .object([
            "focus_prompt": .string(trimmedFocus),
            "muted_topics": .array(cleanMuted.map(JSONValue.string)),
            "auto_nightly_enabled": .bool(autoNightlyEnabled),
            "local_morning_hour": .integer(Int64(clampedHour)),
            "timezone": .string(cleanTz.isEmpty ? "UTC" : cleanTz),
        ])

        let resp = await bridge.dispatch(type: "pulse.preferences.update", payload: payload)
        guard hostEpoch == epoch, prefsGen == gen else { return false }
        savingPreferences = false

        if resp.ok, let decoded = try? resp.data?.decode(PersonalPulsePreferencesDTO.self) {
            curation = decoded.curation
            prefsErrorMessage = nil
            onToast(TownL10n.string("pulse_prefs_saved_toast", language: lang), false)
            return true
        }

        prefsErrorMessage = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            rawMessage: resp.message,
            fallbackKey: "pulse_err_prefs",
            language: lang
        )
        return false
    }

    @discardableResult
    public func captureIdea(title: String, summary: String) async -> Bool {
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
        let cleanSummary = String(summary.trimmingCharacters(in: .whitespacesAndNewlines).prefix(PersonalPulseValidation.ideaSummaryMaxCodePoints))

        let epoch = hostEpoch
        ideaGen &+= 1
        let gen = ideaGen
        savingIdea = true
        ideaErrorMessage = nil

        var obj: [String: JSONValue] = ["title": .string(cleanTitle)]
        if !cleanSummary.isEmpty {
            obj["summary"] = .string(cleanSummary)
        }

        let resp = await bridge.dispatch(type: "pulse.idea.create", payload: .object(obj))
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
                edition = PersonalMomentsEditionResponseDTO(
                    editionSlot: current.editionSlot,
                    referenceDay: current.referenceDay,
                    generatedAt: current.generatedAt,
                    headline: current.headline,
                    summaryNarration: current.summaryNarration,
                    metrics: nextMetrics,
                    focusPriorities: current.focusPriorities,
                    moments: current.moments,
                    dreamingRules: current.dreamingRules,
                    lastSeenAt: current.lastSeenAt,
                    hiddenCount: current.hiddenCount,
                    newCount: current.newCount,
                    cluesCount: current.cluesCount,
                    locale: current.locale,
                    synthesisMode: current.synthesisMode,
                    highlights: current.highlights,
                    generationSource: current.generationSource,
                    generating: current.generating,
                    modelName: current.modelName,
                    curatedCount: current.curatedCount,
                    overflowMoments: current.overflowMoments
                )
            }
            ideaErrorMessage = nil
            onToast(TownL10n.string("pulse_idea_saved_toast", language: lang), false)
            return true
        }

        ideaErrorMessage = PersonalPulseValidation.safeErrorMessage(
            code: resp.code,
            rawMessage: resp.message,
            fallbackKey: "pulse_err_idea",
            language: lang
        )
        return false
    }
}
