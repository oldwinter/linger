import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

/// Coordinates all Wave 9 Deep Settings screens (8 Android Settings Depth screens + iOS extensions,
/// Quiet Hours, Updater, and disk cache inspection) against real Go `corebridge` dispatch actions.
/// Privacy Router snapshots remain strictly in memory and are wiped atomically on host/account change.
@MainActor
@Observable
public final class SettingsDepthController {
    private let bridge: any CoreBridgeClient
    private let kvStorage: any KeyValueStorage
    private let toastHandler: @MainActor (String) -> Void

    private static let quietHoursKey = "settings.quiet_hours.v1"
    private static let voiceCaptionsKey = "settings.voice_captions.v1"
    private static let voiceAlertsKey = "settings.voice_alerts.v1"
    private static let radioPublicDirKey = "settings.radio_public_dir.v1"

    // MARK: - Companion Status (settings.companion.status)

    public private(set) var companionStatus: SettingsCompanionStatusDTO?
    public private(set) var companionLoading: Bool = false
    public private(set) var companionError: String?

    // MARK: - Proactive Rules (settings.rules.*)

    public private(set) var rulesVersion: Int = 0
    public private(set) var rules: [ProactiveRuleDTO] = []
    public private(set) var divergences: [ProactiveShadowDivergenceDTO] = []
    public private(set) var rulesLoaded: Bool = false
    public private(set) var rulesLoading: Bool = false
    public private(set) var rulesError: String?

    // MARK: - Profile & Insights (settings.profile.*)

    public private(set) var accountProfile: AccountProfileDTO?
    public private(set) var personalProfile: PersonalProfileDTO?
    public private(set) var insights: [PersonalInsightDTO] = []
    public private(set) var profileLoaded: Bool = false
    public private(set) var profileLoading: Bool = false
    public private(set) var profileError: String?

    // MARK: - Integrations & Keys (settings.integrations.*)

    public private(set) var externalApps: ExternalAppListDTO = ExternalAppListDTO()
    public private(set) var connections: [ExternalConnectionDTO] = []
    public private(set) var webSearch: WebSearchBackendListDTO = WebSearchBackendListDTO()
    public private(set) var voicePolicy: VoiceMediaPolicyDTO?
    public private(set) var grantsByConnectionId: [String: [ExternalConnectionAgentGrantDTO]] = [:]
    public private(set) var checkingConnectionIds: Set<String> = []
    public private(set) var integrationsLoaded: Bool = false
    public private(set) var integrationsLoading: Bool = false
    public private(set) var integrationsError: String?

    // MARK: - Edge AI (settings.edge.*)

    public private(set) var edgeData: SettingsEdgeResponseDTO?
    public private(set) var edgeLoading: Bool = false
    public private(set) var edgeProbing: Bool = false
    public private(set) var edgeReindexing: Bool = false
    public private(set) var edgeError: String?
    public private(set) var usageSummary: TenantUsageSummaryDTO?
    public private(set) var systemTelemetry: SystemTelemetryResponseDTO?

    // MARK: - Privacy Router (RAM-only, settings.privacy.*)

    public private(set) var privacyData: SettingsPrivacyOverviewResponseDTO?
    public private(set) var privacyLoading: Bool = false
    public private(set) var privacyError: String?

    // MARK: - Push & Live Activity Grants (settings.push.get, push.*)

    public private(set) var pushState: SettingsPushStateDTO?
    public private(set) var lastLiveActivityGrant: SettingsLiveActivityGrantResultDTO?
    public private(set) var pushLoading: Bool = false
    public private(set) var pushError: String?

    // MARK: - Local Preferences (Quiet Hours, Voice Captions, Radio Directory, Disk Cache)

    public var quietHours: QuietHoursSchedule
    public var voiceCaptionsEnabled: Bool
    public var voiceAlertsEnabled: Bool
    public var radioPublicDirectoryEnabled: Bool
    public private(set) var diskCacheBytes: Int64 = 0
    public private(set) var busy: Bool = false

    public init(
        bridge: any CoreBridgeClient,
        kvStorage: any KeyValueStorage = UserDefaultsKeyValueStorage(suiteName: "dev.oldwinter.lingerx.ios.settings_depth_v1"),
        toastHandler: @escaping @MainActor (String) -> Void
    ) {
        self.bridge = bridge
        self.kvStorage = kvStorage
        self.toastHandler = toastHandler

        if let raw = kvStorage.string(forKey: Self.quietHoursKey),
           let data = raw.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(QuietHoursSchedule.self, from: data)
        {
            self.quietHours = decoded
        } else {
            self.quietHours = QuietHoursSchedule()
        }
        self.voiceCaptionsEnabled = kvStorage.string(forKey: Self.voiceCaptionsKey) != "false"
        self.voiceAlertsEnabled = kvStorage.string(forKey: Self.voiceAlertsKey) != "false"
        self.radioPublicDirectoryEnabled = kvStorage.string(forKey: Self.radioPublicDirKey) != "false"
    }

    // MARK: - Scope Reset (Anti-Leak Isolation)

    /// Wipes all cached remote settings payloads (including RAM-only Privacy Router & Profile data)
    /// whenever the active computer, account, or tenant changes.
    public func resetForScopeChange() {
        companionStatus = nil
        companionError = nil
        rulesVersion = 0
        rules = []
        divergences = []
        rulesLoaded = false
        rulesError = nil
        accountProfile = nil
        personalProfile = nil
        insights = []
        profileLoaded = false
        profileError = nil
        externalApps = ExternalAppListDTO()
        connections = []
        webSearch = WebSearchBackendListDTO()
        voicePolicy = nil
        grantsByConnectionId = [:]
        checkingConnectionIds = []
        integrationsLoaded = false
        integrationsError = nil
        edgeData = nil
        edgeError = nil
        usageSummary = nil
        systemTelemetry = nil
        privacyData = nil
        privacyError = nil
        pushState = nil
        lastLiveActivityGrant = nil
        pushError = nil
    }

    // MARK: - Local Preference Persistence

    public func updateQuietHours(_ next: QuietHoursSchedule) {
        quietHours = next
        if let data = try? JSONEncoder().encode(next),
           let str = String(data: data, encoding: .utf8)
        {
            kvStorage.set(str, forKey: Self.quietHoursKey)
        }
    }

    public func setVoiceCaptionsEnabled(_ enabled: Bool) {
        voiceCaptionsEnabled = enabled
        kvStorage.set(enabled ? "true" : "false", forKey: Self.voiceCaptionsKey)
    }

    public func setVoiceAlertsEnabled(_ enabled: Bool) {
        voiceAlertsEnabled = enabled
        kvStorage.set(enabled ? "true" : "false", forKey: Self.voiceAlertsKey)
    }

    public func setRadioPublicDirectoryEnabled(_ enabled: Bool) {
        radioPublicDirectoryEnabled = enabled
        kvStorage.set(enabled ? "true" : "false", forKey: Self.radioPublicDirKey)
    }

    public func refreshDiskCacheSize(dataDir: URL) {
        let fm = FileManager.default
        var total: Int64 = 0
        if let enumerator = fm.enumerator(
            at: dataDir,
            includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
            options: [.skipsHiddenFiles]
        ) {
            for case let fileURL as URL in enumerator {
                if let values = try? fileURL.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
                   values.isRegularFile == true,
                   let size = values.fileSize
                {
                    total += Int64(size)
                }
            }
        }
        diskCacheBytes = total
    }

    // MARK: - 1. Companion Status

    public func loadCompanionStatus() async {
        companionLoading = true
        companionError = nil
        defer { companionLoading = false }
        do {
            let res = try await dispatchAction("settings.companion.status", nil)
            companionStatus = try decodeResult(SettingsCompanionStatusDTO.self, from: res)
        } catch {
            companionError = sanitize(error)
        }
    }

    // MARK: - 2. Proactive Rules

    public func loadRules() async {
        rulesLoading = true
        rulesError = nil
        defer { rulesLoading = false }
        do {
            let res = try await dispatchAction("settings.rules.list", nil)
            let parsed = try decodeResult(SettingsRulesResponseDTO.self, from: res)
            rulesVersion = parsed.version
            rules = parsed.rules
            divergences = parsed.divergences
            rulesLoaded = true
        } catch {
            rulesError = sanitize(error)
        }
    }

    public func promoteRule(_ ruleId: String, language: AppLanguagePreference) async {
        await mutateRules(
            action: "settings.rules.promote",
            payload: .object(["rule_id": .string(ruleId)]),
            successToast: TownL10n.string("sdepth_rules_toast_promoted", language: language)
        )
    }

    public func pinRule(_ ruleId: String, pinned: Bool, language: AppLanguagePreference) async {
        await mutateRules(
            action: "settings.rules.pin",
            payload: .object(["rule_id": .string(ruleId), "pinned": .bool(pinned)]),
            successToast: TownL10n.string("sdepth_rules_toast_updated", language: language)
        )
    }

    public func editRule(_ ruleId: String, text: String, language: AppLanguagePreference) async {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        await mutateRules(
            action: "settings.rules.edit",
            payload: .object(["rule_id": .string(ruleId), "text": .string(clean)]),
            successToast: TownL10n.string("sdepth_rules_toast_updated", language: language)
        )
    }

    public func setRuleMandate(_ ruleId: String, mandate: String, language: AppLanguagePreference) async {
        await mutateRules(
            action: "settings.rules.mandate",
            payload: .object(["rule_id": .string(ruleId), "mandate": .string(mandate)]),
            successToast: TownL10n.string("sdepth_rules_toast_mandate", language: language)
        )
    }

    public func deleteRule(_ ruleId: String, language: AppLanguagePreference) async {
        await mutateRules(
            action: "settings.rules.delete",
            payload: .object(["rule_id": .string(ruleId)]),
            successToast: TownL10n.string("sdepth_rules_toast_removed", language: language)
        )
    }

    private func mutateRules(action: String, payload: JSONValue, successToast: String) async {
        busy = true
        rulesError = nil
        defer { busy = false }
        do {
            let res = try await dispatchAction(action, payload)
            let parsed = try decodeResult(SettingsRulesResponseDTO.self, from: res)
            rulesVersion = parsed.version
            rules = parsed.rules
            divergences = parsed.divergences
            rulesLoaded = true
            toastHandler(successToast)
        } catch {
            let msg = sanitize(error)
            rulesError = msg
            toastHandler(msg)
        }
    }

    // MARK: - 3. Profile & Insights

    public func loadProfile() async {
        profileLoading = true
        profileError = nil
        defer { profileLoading = false }
        do {
            let res = try await dispatchAction("settings.profile.get", nil)
            let parsed = try decodeResult(SettingsProfileResponseDTO.self, from: res)
            accountProfile = parsed.account
            personalProfile = parsed.personal
            insights = parsed.insights
            profileError = parsed.errors.firstError
            profileLoaded = true
        } catch {
            profileError = sanitize(error)
        }
    }

    public func saveAccountProfile(
        name: String,
        bio: String,
        organization: String,
        language: AppLanguagePreference
    ) async -> Bool {
        busy = true
        profileError = nil
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.profile.saveAccount",
                .object([
                    "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
                    "bio": .string(bio.trimmingCharacters(in: .whitespacesAndNewlines)),
                    "organization": .string(organization.trimmingCharacters(in: .whitespacesAndNewlines)),
                ])
            )
            let parsed = try decodeResult(SettingsProfileAccountResultDTO.self, from: res)
            accountProfile = parsed.account
            toastHandler(TownL10n.string("sdepth_profile_toast_account_saved", language: language))
            return true
        } catch {
            let msg = sanitize(error)
            profileError = msg
            toastHandler(msg)
            return false
        }
    }

    public func savePersonalProfile(markdown: String, language: AppLanguagePreference) async -> Bool {
        busy = true
        profileError = nil
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.profile.savePersonal",
                .object(["markdown": .string(markdown)])
            )
            let parsed = try decodeResult(SettingsProfilePersonalResultDTO.self, from: res)
            if let nextPersonal = parsed.personal {
                personalProfile = nextPersonal
            } else {
                let existingHistory = personalProfile?.history ?? []
                personalProfile = PersonalProfileDTO(
                    buildingSince: personalProfile?.buildingSince,
                    current: parsed.revision,
                    history: existingHistory,
                    hasMore: personalProfile?.hasMore ?? false
                )
            }
            toastHandler(TownL10n.string("sdepth_profile_toast_personal_saved", language: language))
            return true
        } catch {
            let msg = sanitize(error)
            profileError = msg
            toastHandler(msg)
            return false
        }
    }

    public func deleteInsight(_ insightId: String, language: AppLanguagePreference) async {
        busy = true
        profileError = nil
        defer { busy = false }
        do {
            _ = try await dispatchAction(
                "settings.profile.deleteInsight",
                .object(["insight_id": .string(insightId)])
            )
            insights.removeAll { $0.id == insightId }
            toastHandler(TownL10n.string("sdepth_profile_toast_pruned", language: language))
        } catch {
            let msg = sanitize(error)
            profileError = msg
            toastHandler(msg)
        }
    }

    // MARK: - 4. Integrations & Keys

    public func loadIntegrations() async {
        integrationsLoading = true
        integrationsError = nil
        defer { integrationsLoading = false }
        do {
            let res = try await dispatchAction("settings.integrations.get", nil)
            let parsed = try decodeResult(SettingsIntegrationsResponseDTO.self, from: res)
            externalApps = parsed.externalApps
            connections = parsed.connections
            webSearch = parsed.webSearch
            voicePolicy = parsed.voicePolicy
            integrationsError = parsed.errors.firstError
            integrationsLoaded = true
        } catch {
            integrationsError = sanitize(error)
        }
    }

    public func checkConnection(_ conn: ExternalConnectionDTO, language: AppLanguagePreference) async {
        checkingConnectionIds.insert(conn.id)
        defer { checkingConnectionIds.remove(conn.id) }
        do {
            let res = try await dispatchAction(
                "settings.integrations.checkConnection",
                .object(["connection_id": .string(conn.id)])
            )
            let parsed = try decodeResult(SettingsConnectionResultDTO.self, from: res)
            replaceConnection(parsed.connection)
            let name = parsed.connection.displayTitle.isEmpty ? parsed.connection.provider : parsed.connection.displayTitle
            toastHandler(TownL10n.format("sdepth_integ_toast_checked", language: language, name, parsed.connection.status))
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func toggleAutoReminders(_ conn: ExternalConnectionDTO, enabled: Bool) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.integrations.toggleAutoReminders",
                .object(["connection_id": .string(conn.id), "enabled": .bool(enabled)])
            )
            let parsed = try decodeResult(SettingsConnectionResultDTO.self, from: res)
            replaceConnection(parsed.connection)
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func disconnectConnection(_ conn: ExternalConnectionDTO, language: AppLanguagePreference) async {
        busy = true
        defer { busy = false }
        do {
            _ = try await dispatchAction(
                "settings.integrations.disconnectConnection",
                .object(["connection_id": .string(conn.id)])
            )
            connections.removeAll { $0.id == conn.id }
            grantsByConnectionId.removeValue(forKey: conn.id)
            let name = conn.displayTitle.isEmpty ? conn.provider : conn.displayTitle
            toastHandler(TownL10n.format("sdepth_integ_toast_disconnected", language: language, name))
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func loadConnectionGrants(_ connectionId: String) async {
        do {
            let res = try await dispatchAction(
                "settings.integrations.grants.list",
                .object(["connection_id": .string(connectionId)])
            )
            let parsed = try decodeResult(SettingsConnectionGrantsResponseDTO.self, from: res)
            grantsByConnectionId[connectionId] = parsed.agents
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func setConnectionGrant(
        connectionId: String,
        agentActorId: String,
        granted: Bool,
        writePolicy: String
    ) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.integrations.grants.set",
                .object([
                    "connection_id": .string(connectionId),
                    "agent_actor_id": .string(agentActorId),
                    "granted": .bool(granted),
                    "write_policy": .string(writePolicy),
                ])
            )
            let parsed = try decodeResult(SettingsConnectionGrantSetResponseDTO.self, from: res)
            var list = grantsByConnectionId[connectionId] ?? []
            if let idx = list.firstIndex(where: { $0.agentActorId == parsed.agent.agentActorId }) {
                list[idx] = parsed.agent
            } else {
                list.append(parsed.agent)
            }
            grantsByConnectionId[connectionId] = list
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func saveWebSearchKey(backend: WebSearchBackendDTO, apiKey: String, language: AppLanguagePreference) async -> Bool {
        let trimmed = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.integrations.search.saveKey",
                .object(["backend_id": .string(backend.id), "api_key": .string(trimmed)])
            )
            let parsed = try decodeResult(SettingsWebSearchMutationResponseDTO.self, from: res)
            webSearch = parsed.webSearch
            toastHandler(TownL10n.format("sdepth_integ_toast_saved_key", language: language, backend.name))
            return true
        } catch {
            toastHandler(sanitize(error))
            return false
        }
    }

    public func deleteWebSearchKey(backend: WebSearchBackendDTO, language: AppLanguagePreference) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.integrations.search.deleteKey",
                .object(["backend_id": .string(backend.id)])
            )
            let parsed = try decodeResult(SettingsWebSearchMutationResponseDTO.self, from: res)
            webSearch = parsed.webSearch
            toastHandler(TownL10n.format("sdepth_integ_toast_removed_key", language: language, backend.name))
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func setDefaultWebSearch(backendId: String, displayName: String?, language: AppLanguagePreference) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.integrations.search.setDefault",
                .object(["backend_id": .string(backendId)])
            )
            let parsed = try decodeResult(SettingsWebSearchMutationResponseDTO.self, from: res)
            webSearch = parsed.webSearch
            if backendId.isEmpty {
                toastHandler(TownL10n.string("sdepth_integ_toast_default_cleared", language: language))
            } else {
                toastHandler(TownL10n.format("sdepth_integ_toast_default_search", language: language, displayName ?? backendId))
            }
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func saveVoiceProviderKey(provider: String, apiKey: String, language: AppLanguagePreference) async -> Bool {
        let trimmed = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.integrations.voice.saveKey",
                .object(["provider": .string(provider), "api_key": .string(trimmed)])
            )
            let parsed = try decodeResult(SettingsVoiceKeyMutationResponseDTO.self, from: res)
            var next = voicePolicy ?? VoiceMediaPolicyDTO()
            if parsed.provider.lowercased() == "soniox" {
                next.sonioxKey = parsed.keyStatus
            } else if parsed.provider.lowercased() == "xai" {
                next.xaiKey = parsed.keyStatus
            }
            voicePolicy = next
            let label = parsed.provider.lowercased() == "soniox"
                ? TownL10n.string("sdepth_integ_soniox_label", language: language)
                : TownL10n.string("sdepth_integ_xai_label", language: language)
            toastHandler(TownL10n.format("sdepth_integ_toast_validated_voice", language: language, label))
            return true
        } catch {
            toastHandler(sanitize(error))
            return false
        }
    }

    private func replaceConnection(_ next: ExternalConnectionDTO) {
        if let idx = connections.firstIndex(where: { $0.id == next.id }) {
            connections[idx] = next
        } else {
            connections.append(next)
        }
    }

    // MARK: - 5. Edge AI & Telemetry

    public func loadEdge(refreshTelemetry: Bool = true) async {
        edgeLoading = true
        edgeError = nil
        defer { edgeLoading = false }
        do {
            let res = try await dispatchAction("settings.edge.get", nil)
            edgeData = try decodeResult(SettingsEdgeResponseDTO.self, from: res)
        } catch {
            edgeError = sanitize(error)
        }
        if refreshTelemetry {
            await loadTelemetry()
        }
    }

    public func loadTelemetry() async {
        if let res = try? await dispatchAction("ops.telemetry.usageSummary", nil),
           let parsed = try? decodeResult(TenantUsageSummaryDTO.self, from: res)
        {
            usageSummary = parsed
        }
        if let res = try? await dispatchAction("ops.telemetry.system", nil),
           let parsed = try? decodeResult(SystemTelemetryResponseDTO.self, from: res)
        {
            systemTelemetry = parsed
        }
    }

    public func setEdgeEnabled(_ enabled: Bool) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction("settings.edge.setEnabled", .object(["enabled": .bool(enabled)]))
            edgeData = try decodeResult(SettingsEdgeResponseDTO.self, from: res)
        } catch {
            let msg = sanitize(error)
            edgeError = msg
            toastHandler(msg)
        }
    }

    public func updateEdgePrefs(_ patch: [String: JSONValue]) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction("settings.edge.setPrefs", .object(patch))
            edgeData = try decodeResult(SettingsEdgeResponseDTO.self, from: res)
        } catch {
            let msg = sanitize(error)
            edgeError = msg
            toastHandler(msg)
        }
    }

    public func loadEdgeModel(_ modelId: String) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction("settings.edge.loadModel", .object(["model_id": .string(modelId)]))
            edgeData = try decodeResult(SettingsEdgeResponseDTO.self, from: res)
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func unloadEdgeModel(_ modelId: String) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction("settings.edge.unloadModel", .object(["model_id": .string(modelId)]))
            edgeData = try decodeResult(SettingsEdgeResponseDTO.self, from: res)
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func probeEdgeBridge(url: String?, language: AppLanguagePreference) async {
        edgeProbing = true
        defer { edgeProbing = false }
        var obj: [String: JSONValue] = [:]
        if let url, !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["bridge_url"] = .string(url.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        do {
            let res = try await dispatchAction("settings.edge.probeBridge", obj.isEmpty ? nil : .object(obj))
            let parsed = try decodeResult(SettingsEdgeResponseDTO.self, from: res)
            edgeData = parsed
            if parsed.status.bridgeReachable {
                toastHandler(TownL10n.format("sdepth_edge_toast_bridge_ready", language: language, parsed.activeBackendLabel))
            } else {
                toastHandler(TownL10n.string("sdepth_edge_toast_bridge_fallback", language: language))
            }
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func reindexEdgeCache(language: AppLanguagePreference) async {
        edgeReindexing = true
        defer { edgeReindexing = false }
        do {
            let res = try await dispatchAction("settings.edge.reindex", nil)
            let parsed = try decodeResult(SettingsEdgeReindexResponseDTO.self, from: res)
            edgeData = parsed.edge
            toastHandler(TownL10n.format("sdepth_edge_toast_reindexed", language: language, Int64(parsed.reindexedCount)))
        } catch {
            toastHandler(sanitize(error))
        }
    }

    // MARK: - 6. Privacy Router (RAM-Only)

    public func loadPrivacyOverview(computerId: String? = nil) async {
        privacyLoading = true
        privacyError = nil
        defer { privacyLoading = false }
        var payload: JSONValue?
        if let cid = computerId?.trimmingCharacters(in: .whitespacesAndNewlines), !cid.isEmpty {
            payload = .object(["computer_id": .string(cid)])
        }
        do {
            let res = try await dispatchAction("settings.privacy.overview", payload)
            privacyData = try decodeResult(SettingsPrivacyOverviewResponseDTO.self, from: res)
        } catch {
            privacyError = sanitize(error)
        }
    }

    public func updatePrivacyPolicy(
        computerId: String,
        mode: String,
        localClassifierEnabled: Bool,
        language: AppLanguagePreference
    ) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "settings.privacy.updatePolicy",
                .object([
                    "computer_id": .string(computerId),
                    "mode": .string(mode),
                    "local_classifier_enabled": .bool(localClassifierEnabled),
                ])
            )
            let parsed = try decodeResult(SettingsPrivacyPolicyResultDTO.self, from: res)
            if let existing = privacyData, var overview = existing.overview {
                overview.policy = parsed.policy
                privacyData = SettingsPrivacyOverviewResponseDTO(
                    computerId: existing.computerId,
                    computerName: existing.computerName,
                    computers: existing.computers,
                    overview: overview,
                    glossaryCount: existing.glossaryCount,
                    demo: existing.demo
                )
            }
            toastHandler(TownL10n.format("sdepth_privacy_toast_policy_saved", language: language, parsed.policy.mode))
        } catch {
            toastHandler(sanitize(error))
        }
    }

    public func submitPrivacyDecision(
        computerId: String,
        decisionId: String,
        choice: String,
        language: AppLanguagePreference
    ) async {
        busy = true
        defer { busy = false }
        do {
            _ = try await dispatchAction(
                "settings.privacy.decide",
                .object([
                    "computer_id": .string(computerId),
                    "decision_id": .string(decisionId),
                    "choice": .string(choice),
                ])
            )
            if let existing = privacyData, var overview = existing.overview {
                overview.pendingDecisions.removeAll { $0.decisionId == decisionId }
                privacyData = SettingsPrivacyOverviewResponseDTO(
                    computerId: existing.computerId,
                    computerName: existing.computerName,
                    computers: existing.computers,
                    overview: overview,
                    glossaryCount: existing.glossaryCount,
                    demo: existing.demo
                )
            }
            toastHandler(TownL10n.string("sdepth_privacy_toast_decision_sent", language: language))
        } catch {
            toastHandler(sanitize(error))
        }
    }

    // MARK: - 7. Push Notifications & Live Activity Grants

    public func loadPushState() async {
        pushLoading = true
        pushError = nil
        defer { pushLoading = false }
        do {
            let res = try await dispatchAction("settings.push.get", nil)
            pushState = try decodeResult(SettingsPushStateDTO.self, from: res)
        } catch {
            pushError = sanitize(error)
        }
    }

    public func configurePush(
        enabled: Bool,
        replies: Bool,
        decisions: Bool,
        whenActive: Bool,
        serviceUrl: String,
        token: String? = nil,
        syncGrant: Bool = true,
        language: AppLanguagePreference
    ) async {
        busy = true
        pushError = nil
        defer { busy = false }
        var obj: [String: JSONValue] = [
            "enabled": .bool(enabled),
            "replies": .bool(replies),
            "decisions": .bool(decisions),
            "when_active": .bool(whenActive),
            "service_url": .string(serviceUrl.trimmingCharacters(in: .whitespacesAndNewlines)),
            "sync_grant": .bool(syncGrant),
        ]
        if let token, !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["token"] = .string(token.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        do {
            let res = try await dispatchAction("push.configure", .object(obj))
            pushState = try decodeResult(SettingsPushStateDTO.self, from: res)
            toastHandler(TownL10n.string("sdepth_push_toast_saved", language: language))
        } catch {
            let msg = sanitize(error)
            pushError = msg
            toastHandler(msg)
        }
    }

    public func registerPushDevice(
        token: String,
        transport: String = PushTransportMode.directAPNs,
        serviceUrl: String? = nil
    ) async -> Bool {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        var obj: [String: JSONValue] = [
            "token": .string(trimmed),
            "transport": .string(transport),
        ]
        if let serviceUrl, !serviceUrl.isEmpty {
            obj["service_url"] = .string(serviceUrl)
        }
        do {
            let res = try await dispatchAction("push.register", .object(obj))
            pushState = try decodeResult(SettingsPushStateDTO.self, from: res)
            return true
        } catch {
            pushError = sanitize(error)
            return false
        }
    }

    public func syncPushGrant(language: AppLanguagePreference) async {
        busy = true
        defer { busy = false }
        do {
            let res = try await dispatchAction("push.syncGrant", nil)
            pushState = try decodeResult(SettingsPushStateDTO.self, from: res)
            toastHandler(TownL10n.string("sdepth_push_toast_saved", language: language))
        } catch {
            let msg = sanitize(error)
            pushError = msg
            toastHandler(msg)
        }
    }

    /// Calls the Wave 9 Go `corebridge` `push.syncLiveActivityGrant` action.
    @discardableResult
    public func syncLiveActivityGrant(
        token: String,
        tokenKind: String = "push_to_start",
        activityId: String = "",
        serviceUrl: String? = nil,
        language: AppLanguagePreference? = nil
    ) async -> SettingsLiveActivityGrantResultDTO? {
        busy = true
        pushError = nil
        defer { busy = false }
        var obj: [String: JSONValue] = [
            "token": .string(token),
            "token_kind": .string(tokenKind),
            "activity_id": .string(activityId),
        ]
        if let serviceUrl, !serviceUrl.isEmpty {
            obj["service_url"] = .string(serviceUrl)
        }
        do {
            let res = try await dispatchAction("push.syncLiveActivityGrant", .object(obj))
            let parsed = try decodeResult(SettingsLiveActivityGrantResultDTO.self, from: res)
            lastLiveActivityGrant = parsed
            pushState = parsed.state
            if let language {
                toastHandler(TownL10n.string("ios_w9_ext_la_synced_toast", language: language))
            }
            return parsed
        } catch {
            let msg = sanitize(error)
            pushError = msg
            if language != nil { toastHandler(msg) }
            return nil
        }
    }

    /// Calls the Wave 9 Go `corebridge` `push.clearLiveActivityGrant` action.
    @discardableResult
    public func clearLiveActivityGrant(
        tokenKind: String = "",
        activityId: String = "",
        language: AppLanguagePreference? = nil
    ) async -> SettingsLiveActivityGrantResultDTO? {
        busy = true
        pushError = nil
        defer { busy = false }
        do {
            let res = try await dispatchAction(
                "push.clearLiveActivityGrant",
                .object([
                    "token_kind": .string(tokenKind),
                    "activity_id": .string(activityId),
                ])
            )
            let parsed = try decodeResult(SettingsLiveActivityGrantResultDTO.self, from: res)
            lastLiveActivityGrant = parsed
            pushState = parsed.state
            if let language {
                toastHandler(TownL10n.string("ios_w9_ext_la_cleared_toast", language: language))
            }
            return parsed
        } catch {
            let msg = sanitize(error)
            pushError = msg
            if language != nil { toastHandler(msg) }
            return nil
        }
    }

    // MARK: - 8. Updater & Instant Replay

    public func checkForAppUpdates() async {
        busy = true
        defer { busy = false }
        _ = try? await dispatchAction("updater.check", nil)
    }

    public func cancelAppUpdateDownload() async {
        _ = try? await dispatchAction("updater.cancel", nil)
    }

    public func runInstantReplayProjection(_ input: ReplayInputDTO = InstantReplayHelper.sampleReconnectReplayInput()) async throws -> ReplayRunDTO {
        let data = try CoreBridgeCodec.encoder.encode(input)
        let jsonValue = try CoreBridgeCodec.decoder.decode(JSONValue.self, from: data)
        let res = try await dispatchAction("replay.project", jsonValue)
        return try decodeResult(ReplayRunDTO.self, from: res)
    }

    // MARK: - Helpers

    private func dispatchAction(_ type: String, _ payload: JSONValue?) async throws -> ActionResponseDTO {
        let resp = await bridge.dispatch(type: type, payload: payload)
        guard resp.ok else {
            throw NSError(
                domain: "LingerSettingsDepth",
                code: 1,
                userInfo: [
                    NSLocalizedDescriptionKey: CoreErrorSanitizer.sanitize(resp.message) ?? resp.message ?? "Action failed",
                ]
            )
        }
        return resp
    }

    private func decodeResult<T: Decodable>(_ type: T.Type, from res: ActionResponseDTO) throws -> T {
        guard let data = res.data else {
            throw NSError(
                domain: "LingerSettingsDepth",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Empty response from LingerCore"]
            )
        }
        return try data.decode(T.self)
    }

    private func sanitize(_ error: any Error) -> String {
        CoreErrorSanitizer.sanitize(error.localizedDescription) ?? error.localizedDescription
    }
}
