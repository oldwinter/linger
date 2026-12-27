import CryptoKit
import Foundation
import LingerCoreBridge
import LingerDesignSystem

// MARK: - Settings Detail Sections (8 Android Depth Screens + iOS Native Extensions)

public enum SettingsDetailSection: String, CaseIterable, Identifiable, Hashable, Codable, Sendable {
    case companion
    case rules
    case profile
    case integrations
    case edgeAI = "edge_ai"
    case privacyRouter = "privacy_router"
    case pushNotifications = "push_notifications"
    case labs
    case iosExtensions = "ios_extensions"

    public var id: String { rawValue }

    public static func fromDeepLinkSlug(_ raw: String) -> SettingsDetailSection? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "companion": return .companion
        case "rules": return .rules
        case "profile": return .profile
        case "integrations": return .integrations
        case "edge", "edge_ai", "edge-ai": return .edgeAI
        case "privacy", "privacy_router", "privacy-router": return .privacyRouter
        case "push", "push_notifications", "push-notifications", "notifications": return .pushNotifications
        case "labs": return .labs
        case "extensions", "ios", "ios_extensions", "ios-extensions": return .iosExtensions
        default: return nil
        }
    }

    /// Matches Android `MoreScreen.kt`: Privacy Router and Profile & Insights are directly visible;
    /// the remaining advanced/system sections live inside the collapsible Workspace Options group
    /// and surface automatically whenever Settings Search matches them (PR #1802).
    public var isCollapsedByDefault: Bool {
        switch self {
        case .privacyRouter, .profile:
            return false
        case .companion, .rules, .integrations, .edgeAI, .pushNotifications, .labs, .iosExtensions:
            return true
        }
    }

    public var icon: TownIconName {
        switch self {
        case .companion: return .townShield
        case .rules: return .townWork
        case .profile: return .townLibrary
        case .integrations: return .townGlobe
        case .edgeAI: return .townSparkles
        case .privacyRouter: return .townShield
        case .pushNotifications: return .townLive
        case .labs: return .townSparkles
        case .iosExtensions: return .townCpu
        }
    }

    public var titleKey: String {
        switch self {
        case .companion: return "sdepth_more_companion_title"
        case .rules: return "sdepth_more_rules_title"
        case .profile: return "sdepth_more_profile_title"
        case .integrations: return "sdepth_more_integ_title"
        case .edgeAI: return "sdepth_more_edge_title"
        case .privacyRouter: return "sdepth_more_privacy_title"
        case .pushNotifications: return "sdepth_more_push_title"
        case .labs: return "sdepth_more_labs_title"
        case .iosExtensions: return "ios_w9_ext_title"
        }
    }

    public var subtitleKey: String {
        switch self {
        case .companion: return "sdepth_more_companion_sub"
        case .rules: return "sdepth_more_rules_sub"
        case .profile: return "sdepth_more_profile_sub"
        case .integrations: return "sdepth_more_integ_sub"
        case .edgeAI: return "sdepth_more_edge_sub"
        case .privacyRouter: return "sdepth_more_privacy_sub"
        case .pushNotifications: return "sdepth_more_push_sub"
        case .labs: return "sdepth_more_labs_sub"
        case .iosExtensions: return "ios_w9_ext_sub"
        }
    }

    /// Additional localized string keys searched alongside title & subtitle so users can locate
    /// collapsed tools by any related capability term (e.g. DND, APNs, Live Activity, Action Button,
    /// Widget, EdgeBridge, Share, Soniox, Airlock, Shadow Rules, Labs).
    public var searchKeywordKeys: [String] {
        switch self {
        case .companion:
            return [
                "companion_status_title",
                "companion_status_route_card_title",
                "ios_w9_settings_network_airplane_label",
            ]
        case .rules:
            return [
                "sdepth_rules_title",
                "sdepth_rules_review_badge",
                "sdepth_rules_mandate_action",
            ]
        case .profile:
            return [
                "sdepth_profile_title",
                "sdepth_profile_account_title",
                "sdepth_profile_personal_title",
            ]
        case .integrations:
            return [
                "sdepth_integ_title",
                "sdepth_integ_search_title",
                "sdepth_integ_voice_title",
                "sdepth_integ_soniox_label",
                "sdepth_integ_xai_label",
            ]
        case .edgeAI:
            return [
                "sdepth_edge_title",
                "sdepth_edge_guardrails_title",
                "ios_w9_ext_edge_title",
                "ios_w9_ext_edge_sub",
            ]
        case .privacyRouter:
            return [
                "sdepth_privacy_title",
                "sdepth_privacy_policy_title",
                "sdepth_privacy_savings_title",
            ]
        case .pushNotifications:
            return [
                "sdepth_push_title",
                "sdepth_push_alerts_title",
                "ios_w9_settings_dnd_title",
                "ios_w9_settings_apns_title",
                "ios_w9_ext_la_title",
            ]
        case .labs:
            return [
                "labs_title",
                "labs_feature_local_jury_title",
                "labs_feature_instant_replay_title",
                "labs_feature_tear_off_title",
                "labs_feature_briefing_title",
            ]
        case .iosExtensions:
            return [
                "ios_w9_ext_la_title",
                "ios_w9_ext_widgets_title",
                "ios_w9_ext_action_btn_title",
                "ios_w9_ext_edge_title",
                "ios_w9_ext_share_title",
            ]
        }
    }
}

// MARK: - Strict Tenant-Matched Settings Actor & Portrait Cache (PR #1802 Anti-Leak)

public struct ResolvedSettingsProfile: Equatable, Sendable {
    public let actorId: String?
    public let displayName: String
    public let seed: String
    public let isMatchedActor: Bool
    public let portraitData: Data?

    public init(
        actorId: String?,
        displayName: String,
        seed: String,
        isMatchedActor: Bool,
        portraitData: Data? = nil
    ) {
        self.actorId = actorId
        self.displayName = displayName
        self.seed = seed
        self.isMatchedActor = isMatchedActor
        self.portraitData = portraitData
    }
}

/// Exact Swift mirror of Android `CoreScopeDto.settingsActor()` (`WorkspaceSettings.kt`).
/// Never displays an account email, host ID, or another tenant's/account's actor name or portrait.
public enum SettingsActorResolver {
    public static func resolveActor(core: CoreScopeDTO) -> ActorRefDTO? {
        let liveTid = core.tenantId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hostTid = core.activeHost?.tenantId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let tenant = liveTid.isEmpty ? hostTid : liveTid
        guard !tenant.isEmpty else { return nil }
        guard !core.biometricLocked else { return nil }
        guard let user = core.identity else { return nil }
        let accountId = user.account?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !accountId.isEmpty else { return nil }

        if let hostAcc = core.activeHost?.accountId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !hostAcc.isEmpty,
           hostAcc != accountId
        {
            return nil
        }
        if !hostTid.isEmpty, hostTid != tenant {
            return nil
        }

        let matches = user.actors.filter { actor in
            let name = actor.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            return actor.kind.lowercased() == "human"
                && actor.tenantId == tenant
                && !actor.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && !name.isEmpty
                && !name.contains("@")
                && name != accountId
        }
        return matches.count == 1 ? matches[0] : nil
    }

    @MainActor
    public static func resolveProfile(
        core: CoreScopeDTO,
        language: AppLanguagePreference,
        portraitCache: ScopedProfilePortraitCache?,
        activeBoundaryKey: String
    ) -> ResolvedSettingsProfile {
        if let actor = resolveActor(core: core) {
            let portrait = portraitCache?.portrait(forActorId: actor.id, boundaryKey: activeBoundaryKey)
            return ResolvedSettingsProfile(
                actorId: actor.id,
                displayName: actor.displayName.trimmingCharacters(in: .whitespacesAndNewlines),
                seed: actor.id,
                isMatchedActor: true,
                portraitData: portrait
            )
        }
        let fallbackKey = core.demoMode ? "graphite_demo_profile" : "graphite_guest"
        return ResolvedSettingsProfile(
            actorId: nil,
            displayName: TownL10n.string(fallbackKey, language: language),
            seed: core.activeHost?.id ?? "lingerx",
            isMatchedActor: false,
            portraitData: nil
        )
    }
}

/// Strictly session-scoped in-memory cache of the matched user's portrait bytes, keyed by
/// `(boundaryKey, actorId)` and wiped atomically on host/account switch, unpair, or lock.
@MainActor
public final class ScopedProfilePortraitCache {
    private struct Entry {
        let boundaryKey: String
        let actorId: String
        let imageData: Data
    }

    private var current: Entry?

    public init() {}

    public func store(imageData: Data, forActorId actorId: String, boundaryKey: String) {
        guard !actorId.isEmpty, !boundaryKey.isEmpty, !imageData.isEmpty else { return }
        current = Entry(boundaryKey: boundaryKey, actorId: actorId, imageData: imageData)
    }

    public func portrait(forActorId actorId: String, boundaryKey: String) -> Data? {
        guard let current, current.actorId == actorId, current.boundaryKey == boundaryKey else {
            return nil
        }
        return current.imageData
    }

    public var cachedActorId: String? { current?.actorId }
    public var cachedBoundaryKey: String? { current?.boundaryKey }

    public func clear() {
        current = nil
    }
}

// MARK: - Settings Search Engine (PR #1802 Hard Gate: Exact Match + Surface Collapsed Tools)

public enum SettingsPreferenceItem: String, CaseIterable, Identifiable, Hashable, Sendable {
    case mode
    case appearance
    case language
    case haptics
    case returnSends
    case voiceAndRadio
    case biometricLock

    public var id: String { rawValue }

    public var icon: TownIconName {
        switch self {
        case .mode: return .graphiteMonitor
        case .appearance: return .graphiteSun
        case .language: return .townGlobe
        case .haptics: return .townWaveform
        case .returnSends: return .townKeyboard
        case .voiceAndRadio: return .townPhone
        case .biometricLock: return .townLock
        }
    }

    public var labelKey: String {
        switch self {
        case .mode: return "mode_title"
        case .appearance: return "connect_theme_label"
        case .language: return "connect_language_label"
        case .haptics: return "more_haptics_label"
        case .returnSends: return "settings_return_sends_label"
        case .voiceAndRadio: return "ios_w9_settings_voice_radio_title"
        case .biometricLock: return "settings_biometric_label"
        }
    }

    public var searchKeys: [String] {
        switch self {
        case .mode:
            return ["mode_title", "mode_simple", "mode_expert", "mode_everyday_short", "mode_engineering_short"]
        case .appearance:
            return ["connect_theme_label", "connect_theme_light", "connect_theme_dark", "graphite_preference_system"]
        case .language:
            return ["connect_language_label", "lang_en", "lang_zh", "common_auto"]
        case .haptics:
            return ["more_haptics_label"]
        case .returnSends:
            return ["settings_return_sends_label", "settings_return_sends_hint"]
        case .voiceAndRadio:
            return [
                "ios_w9_settings_voice_radio_title",
                "ios_w9_settings_voice_radio_sub",
                "ios_w9_settings_voice_captions_label",
                "ios_w9_settings_radio_public_dir_label",
                "world_radio_more_entry_title",
            ]
        case .biometricLock:
            return ["settings_biometric_label", "settings_biometric_hint", "ios_lock_timeout_label", "ios_lock_face_id", "ios_lock_touch_id"]
        }
    }
}

public struct SettingsSearchResult: Equatable, Sendable {
    public let isSearching: Bool
    public let showProfileCover: Bool
    public let visiblePreferences: [SettingsPreferenceItem]
    public let visibleWorkspaceSections: [SettingsDetailSection]
    public let showWorkspaceDisclosure: Bool
    public let collapsedMatchedSectionIds: Set<SettingsDetailSection>
    public let showConnectionRow: Bool
    public let showCacheSection: Bool
    public let showUpdatesSection: Bool
    public let showAboutSection: Bool

    public var hasAnyMatch: Bool {
        !visiblePreferences.isEmpty
            || !visibleWorkspaceSections.isEmpty
            || showConnectionRow
            || showCacheSection
            || showUpdatesSection
            || showAboutSection
    }

    public init(
        isSearching: Bool,
        showProfileCover: Bool,
        visiblePreferences: [SettingsPreferenceItem],
        visibleWorkspaceSections: [SettingsDetailSection],
        showWorkspaceDisclosure: Bool,
        collapsedMatchedSectionIds: Set<SettingsDetailSection>,
        showConnectionRow: Bool,
        showCacheSection: Bool,
        showUpdatesSection: Bool,
        showAboutSection: Bool
    ) {
        self.isSearching = isSearching
        self.showProfileCover = showProfileCover
        self.visiblePreferences = visiblePreferences
        self.visibleWorkspaceSections = visibleWorkspaceSections
        self.showWorkspaceDisclosure = showWorkspaceDisclosure
        self.collapsedMatchedSectionIds = collapsedMatchedSectionIds
        self.showConnectionRow = showConnectionRow
        self.showCacheSection = showCacheSection
        self.showUpdatesSection = showUpdatesSection
        self.showAboutSection = showAboutSection
    }
}

public enum SettingsSearchEngine {
    /// Filters all Preferences and System/Workspace items (including collapsed tools) for `query`.
    /// - When `query` is blank: shows profile cover, all preferences, direct sections, and collapsed
    ///   sections only when `workspaceExpanded` is true.
    /// - When `query` is non-blank: hides profile cover and disclosure toggle, shows ONLY matching
    ///   rows, and automatically surfaces matching items that are normally hidden inside the
    ///   collapsed Workspace Options group (PR #1802 hard requirement).
    public static func evaluate(
        query: String,
        workspaceExpanded: Bool,
        hasModes: Bool = true,
        lockAvailable: Bool = true,
        language: AppLanguagePreference
    ) -> SettingsSearchResult {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let isSearching = !trimmed.isEmpty

        func matches(_ keys: [String]) -> Bool {
            guard isSearching else { return true }
            return keys.contains { key in
                TownL10n.string(key, language: language).localizedCaseInsensitiveContains(trimmed)
            }
        }

        let visiblePrefs = SettingsPreferenceItem.allCases.filter { item in
            if item == .mode && !hasModes { return false }
            if item == .biometricLock && !lockAvailable && isSearching { return false }
            return matches(item.searchKeys)
        }

        let allMatchedSections = SettingsDetailSection.allCases.filter { section in
            matches([section.titleKey, section.subtitleKey] + section.searchKeywordKeys)
        }

        let visibleSections: [SettingsDetailSection]
        let collapsedMatches: Set<SettingsDetailSection>
        if isSearching {
            visibleSections = allMatchedSections
            collapsedMatches = Set(allMatchedSections.filter(\.isCollapsedByDefault))
        } else {
            visibleSections = allMatchedSections.filter { !$0.isCollapsedByDefault || workspaceExpanded }
            collapsedMatches = []
        }

        let showConnection = matches([
            "more_section_connection",
            "settings_section_hosts",
            "settings_section_devices",
            "settings_diag_share_title",
            "more_pair_action",
            "settings_diag_export",
            "ios_w9_settings_network_airplane_label",
        ])

        let showCache = matches([
            "settings_section_cache",
            "settings_cache_clear",
            "settings_cache_items",
            "ios_w9_settings_cache_disk_size",
        ])

        let showUpdates = matches([
            "settings_section_updates",
            "settings_update_check",
            "ios_w9_about_updates_open_release",
        ])

        let showAbout = matches([
            "more_section_about",
            "more_version_label",
            "more_engine_label",
            "ios_w9_about_licenses_title",
            "ios_w9_about_privacy_title",
        ])

        return SettingsSearchResult(
            isSearching: isSearching,
            showProfileCover: !isSearching,
            visiblePreferences: visiblePrefs,
            visibleWorkspaceSections: visibleSections,
            showWorkspaceDisclosure: !isSearching,
            collapsedMatchedSectionIds: collapsedMatches,
            showConnectionRow: showConnection,
            showCacheSection: showCache,
            showUpdatesSection: showUpdates,
            showAboutSection: showAbout
        )
    }
}

// MARK: - Account-Scoped Experimental Features (Labs) Store (1:1 Android ExperimentalFeatures.kt)

public enum ExperimentalFeatureId: String, CaseIterable, Identifiable, Hashable, Codable, Sendable {
    case tearOffPinnedCards = "tear-off-pinned-cards"
    case localJury = "local-jury"
    case voiceCompanionBotFM = "voice-companion-bot-fm"
    case instantReplay = "instant-replay"

    public var id: String { rawValue }
    public var wireId: String { rawValue }

    public var isDiagnostic: Bool {
        self == .instantReplay
    }

    public var allowInSimpleMode: Bool {
        false
    }

    public var titleKey: String {
        switch self {
        case .tearOffPinnedCards: return "labs_feature_tear_off_title"
        case .localJury: return "labs_feature_local_jury_title"
        case .voiceCompanionBotFM: return "labs_feature_briefing_title"
        case .instantReplay: return "labs_feature_instant_replay_title"
        }
    }

    public var descriptionKey: String {
        switch self {
        case .tearOffPinnedCards: return "labs_feature_tear_off_desc"
        case .localJury: return "labs_feature_local_jury_desc"
        case .voiceCompanionBotFM: return "labs_feature_briefing_desc"
        case .instantReplay: return "labs_feature_instant_replay_desc"
        }
    }
}

private struct ExperimentalFeaturesPayload: Codable {
    var version: Int = 1
    var enabled: [String: Bool] = [:]
}

@MainActor
@Observable
public final class ExperimentalFeaturesSession {
    public let ownerKey: String
    private var rawFlags: [String: Bool]
    private let save: ([String: Bool]) -> Void

    public private(set) var enabledFeatures: Set<ExperimentalFeatureId>

    public init(
        ownerKey: String,
        initialPayload: [String: Bool],
        save: @escaping ([String: Bool]) -> Void
    ) {
        let filtered = initialPayload.filter { $0.value }
        self.ownerKey = ownerKey
        self.rawFlags = filtered
        self.save = save
        self.enabledFeatures = Self.extractKnown(filtered)
    }

    public var enabledCount: Int {
        enabledFeatures.count
    }

    public func isRawEnabled(_ id: ExperimentalFeatureId) -> Bool {
        enabledFeatures.contains(id)
    }

    /// Strict orthogonal Simple Mode isolation: experimental features stay off in Simple Mode
    /// unless explicitly marked `allowInSimpleMode`.
    public func isEffectiveEnabled(_ id: ExperimentalFeatureId, simpleMode: Bool) -> Bool {
        guard enabledFeatures.contains(id) else { return false }
        if simpleMode && !id.allowInSimpleMode { return false }
        return true
    }

    public func setEnabled(_ id: ExperimentalFeatureId, _ enabled: Bool) {
        guard enabledFeatures.contains(id) != enabled else { return }
        var next = rawFlags
        if enabled {
            next[id.wireId] = true
        } else {
            next.removeValue(forKey: id.wireId)
        }
        commit(next)
    }

    @discardableResult
    public func disableAll() -> Set<ExperimentalFeatureId> {
        let previous = enabledFeatures
        guard !previous.isEmpty else { return [] }
        var next = rawFlags
        for id in ExperimentalFeatureId.allCases {
            next.removeValue(forKey: id.wireId)
        }
        commit(next)
        return previous
    }

    public func restore(_ ids: Set<ExperimentalFeatureId>) {
        guard !ids.isEmpty else { return }
        var next = rawFlags
        for id in ids {
            next[id.wireId] = true
        }
        commit(next)
    }

    private func commit(_ next: [String: Bool]) {
        rawFlags = next.filter { $0.value }
        enabledFeatures = Self.extractKnown(rawFlags)
        save(rawFlags)
    }

    private static func extractKnown(_ raw: [String: Bool]) -> Set<ExperimentalFeatureId> {
        Set(raw.compactMap { wireId, on in
            on ? ExperimentalFeatureId(rawValue: wireId) : nil
        })
    }
}

@MainActor
public final class ExperimentalFeaturesStore {
    private let storage: any KeyValueStorage
    public private(set) var current: ExperimentalFeaturesSession?

    public init(storage: any KeyValueStorage = UserDefaultsKeyValueStorage(suiteName: "dev.oldwinter.lingerx.ios.experimental_features_v1")) {
        self.storage = storage
    }

    public func bind(core: CoreScopeDTO) -> ExperimentalFeaturesSession {
        let owner = core.modeAccount() ?? localKey("host", core.activeHost?.id ?? "")
        if let existing = current, existing.ownerKey == owner {
            return existing
        }
        let storageKey = "flags.\(owner)"
        let initial = Self.parsePayload(storage.string(forKey: storageKey))
        let session = ExperimentalFeaturesSession(ownerKey: owner, initialPayload: initial) { [storage] updated in
            if updated.isEmpty {
                storage.remove(forKey: storageKey)
            } else if let data = try? JSONEncoder().encode(ExperimentalFeaturesPayload(version: 1, enabled: updated)),
                      let str = String(data: data, encoding: .utf8)
            {
                storage.set(str, forKey: storageKey)
            }
        }
        current = session
        return session
    }

    public static func parsePayload(_ raw: String?) -> [String: Bool] {
        guard let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let data = raw.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(ExperimentalFeaturesPayload.self, from: data)
        else {
            return [:]
        }
        return decoded.enabled.filter { $0.value }
    }
}

// MARK: - Domain Rules & Helpers (Rules, Connectors, Edge AI, Privacy, Push, Quiet Hours, Licenses)

public enum RuleMandate {
    public static let none = "none"
    public static let create = "create"
    public static let createAndDelegate = "create_and_delegate"
    public static let all: [String] = [none, create, createAndDelegate]
}

public struct PartitionedProactiveRules: Equatable, Sendable {
    public let shadow: [ProactiveRuleDTO]
    public let active: [ProactiveRuleDTO]
    public let divergencesByRuleId: [String: [ProactiveShadowDivergenceDTO]]

    public init(
        shadow: [ProactiveRuleDTO],
        active: [ProactiveRuleDTO],
        divergencesByRuleId: [String: [ProactiveShadowDivergenceDTO]]
    ) {
        self.shadow = shadow
        self.active = active
        self.divergencesByRuleId = divergencesByRuleId
    }
}

public func partitionProactiveRules(
    rules: [ProactiveRuleDTO],
    divergences: [ProactiveShadowDivergenceDTO],
    filterQuery: String = ""
) -> PartitionedProactiveRules {
    let q = filterQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let filtered = q.isEmpty ? rules : rules.filter { rule in
        rule.text.lowercased().contains(q)
            || rule.source.lowercased().contains(q)
            || rule.mandate.lowercased().contains(q)
    }
    let shadow = filtered.filter(\.isShadow)
    let active = filtered
        .filter { !$0.isShadow }
        .sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned { return lhs.pinned && !rhs.pinned }
            return false
        }
    let divMap = Dictionary(grouping: divergences, by: \.ruleId)
    return PartitionedProactiveRules(shadow: shadow, active: active, divergencesByRuleId: divMap)
}

public enum ConnectorWritePolicy {
    public static let auto = "auto"
    public static let alwaysAllow = "always_allow"
    public static let alwaysAsk = "always_ask"
    public static let all: [String] = [auto, alwaysAllow, alwaysAsk]
}

public enum EdgeGuardrailRules {
    public static let defaultMaxMemoryMb = 1024
    public static let minMaxMemoryMb = 256
    public static let maxMaxMemoryMb = 4096
    public static let defaultMinBatteryPct = 20
    public static let minBatteryPct = 5
    public static let maxBatteryPct = 80

    public static let memoryPresetsMb: [Int] = [512, 1024, 2048]
    public static let batteryPresetsPct: [Int] = [15, 20, 30]
    public static let thermalOptions: [String] = ["strict", "balanced", "off"]
    public static let secretGuardOptions: [String] = ["block", "warn"]

    public static func normalizeMaxMemoryMb(_ raw: Int) -> Int {
        if raw <= 0 { return defaultMaxMemoryMb }
        return min(max(raw, minMaxMemoryMb), maxMaxMemoryMb)
    }

    public static func normalizeMinBatteryPercent(_ raw: Int) -> Int {
        if raw <= 0 { return defaultMinBatteryPct }
        return min(max(raw, minBatteryPct), maxBatteryPct)
    }

    public static func normalizeThermalGuard(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "strict": return "strict"
        case "off": return "off"
        default: return "balanced"
        }
    }

    public static func normalizeSecretGuardMode(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "warn": return "warn"
        default: return "block"
        }
    }

    public static func backendTier(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "builtin": return "builtin"
        case "llama_cpp", "apple_fm", "mlx_swift", "litert": return "bridge"
        default: return "auto"
        }
    }

    public static func isLoopbackBridgeUrl(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.isEmpty { return true }
        return trimmed.hasPrefix("http://127.0.0.1")
            || trimmed.hasPrefix("http://localhost")
            || trimmed.hasPrefix("http://[::1]")
    }
}

public enum PrivacyPolicyMode {
    public static let standard = "standard"
    public static let strict = "strict"
    public static let permissive = "permissive"
    public static let off = "off"
    public static let all: [String] = [standard, strict, permissive, off]
}

public enum PrivacyDecisionChoice {
    public static let pseudonymize = "pseudonymize_and_send"
    public static let fallbackLocal = "fallback_local"
    public static let abort = "abort"
}

public enum PrivacySavingsFormat {
    public static func clampOffloadRatioPct(_ raw: Double) -> Double {
        min(max(raw, 0.0), 100.0)
    }

    public static func formatUsd(_ amount: Double) -> String {
        String(format: "$%.2f", max(0.0, amount))
    }

    public static func formatTaskSavedUsd(_ amount: Double) -> String {
        amount > 0.0 ? String(format: "-$%.2f", amount) : "-"
    }

    public static func formatCompactTokens(_ count: Int64) -> String {
        let safe = max(0, count)
        if safe >= 1_000_000 {
            return String(format: "%.2fM", Double(safe) / 1_000_000.0)
        }
        if safe >= 1_000 {
            return String(format: "%.1fk", Double(safe) / 1_000.0)
        }
        return "\(safe)"
    }
}

public enum PushTransportMode {
    public static let directAPNs = "direct_apns"
    public static let directFCM = "direct_fcm"
    public static let expo = "expo"
}

public enum PushTokenHelper {
    public static func classify(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "unknown" }
        if trimmed.hasPrefix("ExpoPushToken[") || trimmed.hasPrefix("ExponentPushToken[") {
            return trimmed.hasSuffix("]") ? "expo" : "unknown"
        }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("apns-la:") {
            let hex = String(trimmed.dropFirst(8)).trimmingCharacters(in: .whitespacesAndNewlines)
            return isValidAPNsHex(hex) ? "apns_live_activity" : "unknown"
        }
        if lower.hasPrefix("apns:") {
            let hex = String(trimmed.dropFirst(5)).trimmingCharacters(in: .whitespacesAndNewlines)
            return isValidAPNsHex(hex) ? "apns" : "unknown"
        }
        if lower.hasPrefix("fcm:") {
            let reg = String(trimmed.dropFirst(4)).trimmingCharacters(in: .whitespacesAndNewlines)
            return isValidFcm(reg) ? "fcm" : "unknown"
        }
        if isValidAPNsHex(trimmed) { return "apns" }
        if isValidFcm(trimmed) { return "fcm" }
        return "unknown"
    }

    public static func mask(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        guard trimmed.count > 10 else { return "...." }
        return "\(trimmed.prefix(4))...\(trimmed.suffix(4))"
    }

    private static func isValidAPNsHex(_ s: String) -> Bool {
        guard (64...256).contains(s.count), s.count.isMultiple(of: 2) else { return false }
        return s.unicodeScalars.allSatisfy { v in
            (0x30...0x39).contains(v.value)
                || (0x41...0x46).contains(v.value)
                || (0x61...0x66).contains(v.value)
        }
    }

    private static func isValidFcm(_ s: String) -> Bool {
        guard (8...4096).contains(s.count) else { return false }
        return s.unicodeScalars.allSatisfy { v in
            (0x30...0x39).contains(v.value)
                || (0x41...0x5A).contains(v.value)
                || (0x61...0x7A).contains(v.value)
                || v.value == 0x5F || v.value == 0x2D || v.value == 0x3A || v.value == 0x2E
        }
    }
}

/// Do Not Disturb / Quiet Hours window supporting overnight spans (e.g. 22:00 -> 08:00).
public struct QuietHoursSchedule: Codable, Equatable, Sendable {
    public var enabled: Bool
    /// Minutes since midnight (0...1439), e.g. 22:00 = 1320.
    public var startMinutes: Int
    /// Minutes since midnight (0...1439), e.g. 08:00 = 480.
    public var endMinutes: Int

    public init(enabled: Bool = false, startMinutes: Int = 22 * 60, endMinutes: Int = 8 * 60) {
        self.enabled = enabled
        self.startMinutes = Self.clampMinutes(startMinutes)
        self.endMinutes = Self.clampMinutes(endMinutes)
    }

    public static func clampMinutes(_ raw: Int) -> Int {
        min(max(raw, 0), 23 * 60 + 59)
    }

    public func isQuiet(at date: Date = Date(), calendar: Calendar = .current) -> Bool {
        guard enabled else { return false }
        let comps = calendar.dateComponents([.hour, .minute], from: date)
        let nowMins = (comps.hour ?? 0) * 60 + (comps.minute ?? 0)
        if startMinutes == endMinutes { return true }
        if startMinutes < endMinutes {
            return nowMins >= startMinutes && nowMins < endMinutes
        }
        return nowMins >= startMinutes || nowMins < endMinutes
    }

    public static func formatMinutes(_ minutes: Int) -> String {
        let clamped = clampMinutes(minutes)
        return String(format: "%02d:%02d", clamped / 60, clamped % 60)
    }

    public var summaryLabel: String {
        "\(Self.formatMinutes(startMinutes)) – \(Self.formatMinutes(endMinutes))"
    }
}

public struct OpenSourceLicenseEntry: Identifiable, Equatable, Sendable {
    public var id: String { name }
    public let name: String
    public let license: String
    public let note: String

    public init(name: String, license: String, note: String) {
        self.name = name
        self.license = license
        self.note = note
    }
}

public enum OpenSourceLicenseCatalog {
    public static let entries: [OpenSourceLicenseEntry] = [
        OpenSourceLicenseEntry(
            name: "Go Standard Library & Runtime",
            license: "BSD-3-Clause",
            note: "Powers LingerCore.xcframework shared mobile transport, state, and crypto."
        ),
        OpenSourceLicenseEntry(
            name: "SQLite3 + FTS5 (mattn/go-sqlite3)",
            license: "Public Domain / MIT",
            note: "Statically embedded encrypted local cache and full-text search engine."
        ),
        OpenSourceLicenseEntry(
            name: "LiveKit Swift SDK",
            license: "Apache-2.0",
            note: "Real-time bidirectional WebRTC voice sessions with SPKI TLS pinning."
        ),
        OpenSourceLicenseEntry(
            name: "Geist Variable Font",
            license: "SIL OFL 1.1",
            note: "Primary UI typography family paired with Apple PingFang SC CJK fallback."
        ),
        OpenSourceLicenseEntry(
            name: "Hugeicons Vector Set",
            license: "MIT",
            note: "Curated 55 Town vector icons rendered natively as SwiftUI templates."
        ),
        OpenSourceLicenseEntry(
            name: "Noise Protocol (Noise_XK)",
            license: "Public Domain / CC0",
            note: "End-to-end encrypted Relay transport with pinned static host identity."
        ),
    ]
}

public enum AppUpdatePhase: String, Equatable, Sendable {
    case unsupported
    case idle
    case checking
    case upToDate = "up_to_date"
    case available
    case downloading
    case verifying
    case permissionNeeded = "permission_needed"
    case readyToInstall = "ready_to_install"
    case installing
    case error

    public static func from(_ raw: String?) -> AppUpdatePhase {
        let norm = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "idle"
        return AppUpdatePhase(rawValue: norm) ?? .idle
    }
}

public func formatDiskByteSize(_ bytes: Int64) -> String {
    let clamped = max(0, bytes)
    let kb: Double = 1024
    let mb = kb * 1024
    let gb = mb * 1024
    let val = Double(clamped)
    if val >= gb {
        return String(format: "%.2f GB", val / gb)
    }
    if val >= mb {
        return String(format: "%.1f MB", val / mb)
    }
    if val >= kb {
        return String(format: "%.1f KB", val / kb)
    }
    return "\(clamped) B"
}
