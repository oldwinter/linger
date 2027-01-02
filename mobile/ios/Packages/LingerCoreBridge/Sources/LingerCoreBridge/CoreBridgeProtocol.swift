import Foundation

public struct CoreBridgeDiagnostics: Equatable, Sendable {
    public let isNativeActive: Bool
    public let isRunning: Bool
    public let startCount: Int
    public let dispatchCount: Int
    public let snapshotCount: Int
    public let eventCount: Int
    public let hostCallCount: Int64
    public let freedBufferCount: Int
    public let lastRevision: UInt64
    public let lastRoundTripMs: Double

    public init(
        isNativeActive: Bool = false,
        isRunning: Bool = false,
        startCount: Int = 0,
        dispatchCount: Int = 0,
        snapshotCount: Int = 0,
        eventCount: Int = 0,
        hostCallCount: Int64 = 0,
        freedBufferCount: Int = 0,
        lastRevision: UInt64 = 0,
        lastRoundTripMs: Double = 0
    ) {
        self.isNativeActive = isNativeActive
        self.isRunning = isRunning
        self.startCount = startCount
        self.dispatchCount = dispatchCount
        self.snapshotCount = snapshotCount
        self.eventCount = eventCount
        self.hostCallCount = hostCallCount
        self.freedBufferCount = freedBufferCount
        self.lastRevision = lastRevision
        self.lastRoundTripMs = lastRoundTripMs
    }
}

public protocol CoreBridgeClient: Sendable {
    func start(config: StartConfigDTO) async throws
    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO
    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO
    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO
    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO
    func stop() async -> Int32
    func diagnostics() async -> CoreBridgeDiagnostics
    func eventStream() async -> AsyncStream<EventEnvelopeDTO>
}

public extension CoreBridgeClient {
    // Legacy clients cannot enforce an ownership stamp. Never silently strip one.
    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        guard workspace.isCurrent, workspace.scope == nil else { return ActionResponseDTO(ok: false) }
        return await dispatch(type: type, payload: payload)
    }

    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        guard workspace.isCurrent, workspace.scope == nil else { return SnapshotResponseDTO(ok: false) }
        return await snapshot(scopes: scopes, roomId: roomId, runId: nil, sinceRev: 0)
    }

    func dispatch(type: String, payload: JSONValue? = nil) async -> ActionResponseDTO {
        await dispatch(type: type, payload: payload, id: nil)
    }

    func snapshot(scopes: [String], sinceRev: UInt64 = 0) async -> SnapshotResponseDTO {
        await snapshot(scopes: scopes, roomId: nil, runId: nil, sinceRev: sinceRev)
    }
}

/// Deterministic in-memory mock bridge for SwiftUI previews and isolated unit tests.
/// Supports multi-host switching, pairing, diagnostics, biometric lock, and offline transitions.
public actor MockCoreBridge: CoreBridgeClient {
    private var running = false
    private var rev: UInt64 = 1
    private var dispatches = 0
    private var snapshots = 0
    private var dispatchedHistory: [(type: String, payload: JSONValue?)] = []
    private var dispatchedWorkspaceHistory: [(type: String, payload: JSONValue?, scope: String?, generation: UInt64?)] = []

    public var prefs = AppPreferencesDTO()
    public var simulateNativeActive = false
    public var demoMode = true
    public var phase = "connected"
    public var online = true
    public var suspended = false
    public var biometricLocked = false
    public var relayPendingCode = ""
    public var hosts: [HostProfileDTO]
    public var activeHostId: String?
    public var discovered: [DiscoveredHostDTO]
    public var companionDevices: [CompanionDeviceDTO]
    public var roomsByHost: [String: [RoomListItemDTO]]
    public var messagesByRoom: [String: [MessageDTO]] = [:]
    public var organizationByHost: [String: RoomSidebarOrganizationDTO] = [:]
    public var workingRoomsByHost: [String: [String: Bool]] = [:]
    public var decisionsByHost: [String: [PendingDecisionDTO]]
    public var pinnedMessageIdsByRoom: [String: Set<String>] = [:]
    public var externalConnections: [ExternalConnectionDTO] = [
        ExternalConnectionDTO(id: "conn_gmail_1", provider: "gmail", status: "connected", identityLabel: "alex@linger.dev"),
        ExternalConnectionDTO(id: "conn_slack_1", provider: "slack", status: "connected", identityLabel: "Acme HQ"),
    ]
    public var simulatedConnectorDeliveryStatus: String = "succeeded"
    public var mailCanvases: [String: MailCanvasStateDTO] = [:]
    public var skills: [SkillManifestDTO] = [
        SkillManifestDTO(skillId: "sk_weekly", name: "weekly-report", packageName: "ops", description: "Draft structured weekly progress summary"),
        SkillManifestDTO(skillId: "sk_audit", name: "code-review", packageName: "dev", description: "Audit changes for safety and edge cases"),
    ]
    public var routeDiagnostics: RouteDiagnosticsDTO?
    public var diagnosticsText: String = "LingerX iOS Diagnostics\nRoute: LAN Direct (9 ms)\nTLS: SPKI Pinned"
    public var nextErrorByAction: [String: (code: String, message: String)] = [:]
    public var pendingPairUri: String = ""
    public var pendingDeepLink: String = ""
    public var personalPulseMoments: [PersonalMomentItemDTO] = [
        PersonalMomentItemDTO(
            key: "mock_mom_goal_1",
            category: "goal_proof",
            kind: "checkpoint_ready",
            title: "Release checkpoint ready to verify",
            summary: "CoreBridge contract parity and mobile build checks passed cleanly overnight.",
            timestamp: "2026-12-29T06:40:00Z",
            sourceLabel: "Goal progress",
            isNew: true,
            priorityScore: 94,
            topicSignature: "mobile-release-checkpoint"
        ),
        PersonalMomentItemDTO(
            key: "mock_mom_meeting_2",
            category: "reflections",
            kind: "meeting_digest",
            title: "Product review wrapped with two crisp UX decisions",
            summary: "Keep 1-tap feedback calm and offer instant undo whenever a topic is quieted for 30 days.",
            timestamp: "2026-12-29T06:00:00Z",
            sourceLabel: "Meeting notes",
            isNew: true,
            priorityScore: 86,
            topicSignature: "product-review-ux"
        ),
        PersonalMomentItemDTO(
            key: "mock_mom_agent_3",
            category: "agent_work",
            kind: "work_completed",
            title: "Another Me completed the overnight dependency check",
            summary: "All local packages verified with zero high-severity advisories.",
            timestamp: "2026-12-29T04:15:00Z",
            sourceLabel: "Tasks",
            priorityScore: 75,
            topicSignature: "overnight-dependency-check"
        ),
    ]
    public var personalPulseOverflowMoments: [PersonalMomentItemDTO] = [
        PersonalMomentItemDTO(
            key: "mock_mom_overflow_4",
            category: "reflections",
            kind: "pocket_reflection",
            title: "Note from Tuesday: revisit quiet hours copy",
            summary: "Shorten morning schedule helper text before public rollout.",
            timestamp: "2026-12-28T19:00:00Z",
            sourceLabel: "Pocket Notes",
            priorityScore: 48,
            topicSignature: "quiet-hours-copy"
        ),
    ]
    public var personalPulseCuration = PersonalPulseCurationDTO(
        focusPrompt: "Prioritize mobile shipping blockers and customer feedback",
        mutedTopics: ["Daily dependency bumps", "Newsletter roundups"],
        autoNightlyEnabled: true,
        localMorningHour: 8,
        timezone: "UTC",
        updatedAt: "2026-12-29T06:00:00Z"
    )
    public var personalPulseIdeas: [PersonalIdeaDTO] = []
    public var mockPulseCurationLoadFails: Bool = false
    public var mockPulseSaveToPocketFails: Bool = false
    public var mockPulseGeneratingRemaining: Int = 0
    public var voiceVocabularySettings = VoiceVocabularySettingsDTO(
        customVocabulary: ["Linger", "CoreBridge", "Soniox", "LiveKit"],
        spokenLanguages: ["en", "zh"],
        summaryOutputLanguage: "auto_dominant",
        legacyLanguage: "auto",
        updatedAt: "2026-12-30T00:00:00Z"
    )
    public var voiceVocabularyWikiSuggestions: [VoiceVocabularyWikiSuggestionDTO] = [
        VoiceVocabularyWikiSuggestionDTO(term: "Linger", sourceKind: "project", pageId: "mock_wiki_1", pageTitle: "Linger Architecture", alreadyInVocabulary: true),
        VoiceVocabularyWikiSuggestionDTO(term: "TeamHub", sourceKind: "project", pageId: "mock_wiki_2", pageTitle: "TeamHub Service Guide", alreadyInVocabulary: false),
        VoiceVocabularyWikiSuggestionDTO(term: "Noise XK", sourceKind: "glossary", pageId: "mock_wiki_3", pageTitle: "Relay Security Spec", alreadyInVocabulary: false),
        VoiceVocabularyWikiSuggestionDTO(term: "Alex Rivera", sourceKind: "contact", pageId: "mock_wiki_4", pageTitle: "Core Contacts", alreadyInVocabulary: false),
        VoiceVocabularyWikiSuggestionDTO(term: "Northstar Labs", sourceKind: "client", pageId: "mock_wiki_5", pageTitle: "Q4 Client Brief", alreadyInVocabulary: false),
    ]

    public init(
        hosts: [HostProfileDTO] = [
            HostProfileDTO(
                id: "host_studio_mac",
                name: "Studio Mac",
                mode: "companion",
                primaryUrl: "https://192.168.1.42:48210",
                tailscaleUrl: "https://studio-mac.tail99.ts.net:48210",
                relayUrl: "wss://relay.lingerx.cloud",
                relayUrls: ["wss://relay.lingerx.cloud"],
                hostPublicKey: "oKGiq6OkrqWmq6inqaqqq6ytrq6vsLGys7S1tre4ubq=",
                preferredRoute: RoutePreference.auto,
                tls: true,
                tlsFingerprint: "7A4C-9E21-5F08-12AB",
                desktopVersion: "0.4.2",
                accountEmail: "alex@studio.local",
                accountId: "acc_alex",
                tenantId: "ten_studio",
                lastRttMs: 9
            ),
            HostProfileDTO(
                id: "host_work_mini",
                name: "Office Mac Mini",
                mode: "relay",
                primaryUrl: "https://10.0.4.18:48210",
                relayUrl: "wss://relay.lingerx.cloud",
                relayUrls: ["wss://relay.lingerx.cloud"],
                hostPublicKey: "uLi5uru8vb6/wMHCw8TFxsfIycrLzM3Oz9DR0tPU1dY=",
                preferredRoute: RoutePreference.relay,
                tls: true,
                desktopVersion: "0.4.2",
                accountEmail: "work@acme.io",
                accountId: "acc_work",
                tenantId: "ten_acme",
                lastRttMs: 38
            ),
        ]
    ) {
        self.hosts = hosts
        self.activeHostId = hosts.first?.id
        self.prefs.activeHostId = self.activeHostId
        self.discovered = [
            DiscoveredHostDTO(
                instanceName: "Studio Mac._linger._tcp.local.",
                hostId: "host_studio_mac",
                name: "Studio Mac",
                host: "192.168.1.42",
                port: 48210,
                protocolVersion: 1,
                tls: true,
                tlsFingerprint: "DEMO-7A4C-9E21-5F08",
                pairingOpen: true,
                baseUrl: "https://192.168.1.42:48210"
            ),
        ]
        self.companionDevices = [
            CompanionDeviceDTO(
                deviceId: "dev_iphone_current",
                deviceName: "Alex's iPhone",
                platform: "ios",
                appVersion: "0.1.0",
                lastSeenAt: "2026-12-20T06:00:00Z",
                isCurrent: true,
                activeConnections: 1
            ),
            CompanionDeviceDTO(
                deviceId: "dev_ipad_desk",
                deviceName: "Studio iPad",
                platform: "ios",
                appVersion: "0.1.0",
                lastSeenAt: "2026-12-19T18:30:00Z",
                isCurrent: false,
                activeConnections: 1
            ),
        ]
        self.roomsByHost = [
            "host_studio_mac": [
                RoomListItemDTO(id: "room_studio_1", tenantId: "ten_studio", name: "Studio Launch", unreadMessageCount: 2),
            ],
            "host_work_mini": [
                RoomListItemDTO(id: "room_work_1", tenantId: "ten_acme", name: "Acme Engineering", unreadMessageCount: 1),
            ],
        ]
        self.decisionsByHost = [
            "host_studio_mac": [
                PendingDecisionDTO(
                    roomId: "room_studio_1",
                    roomName: "Studio Launch",
                    card: DecisionCardDTO(decisionId: "dec_studio", kind: "runtime_permission", title: "Run Studio build")
                ),
            ],
            "host_work_mini": [
                PendingDecisionDTO(
                    roomId: "room_work_1",
                    roomName: "Acme Engineering",
                    card: DecisionCardDTO(decisionId: "dec_work", kind: "connector_write", title: "Send Acme update")
                ),
            ],
        ]
        self.routeDiagnostics = RouteDiagnosticsDTO(
            activeTier: "lan",
            activeEndpoint: "https://192.168.1.42:48210",
            preferredRoute: RoutePreference.auto,
            spkiPinned: true,
            spkiPinCount: 1,
            e2eEncrypted: true,
            rttMs: 9
        )
    }

    public func setActionError(_ type: String, code: String, message: String) {
        nextErrorByAction[type] = (code, message)
    }

    public func setConnectionState(phase: String, online: Bool) {
        self.phase = phase
        self.online = online
        rev += 1
    }

    public func setSimulateNativeActive(_ active: Bool) {
        simulateNativeActive = active
    }

    public func setSimulatedConnectorDeliveryStatus(_ status: String) {
        simulatedConnectorDeliveryStatus = status
    }

    public func setMessages(_ messages: [MessageDTO], forRoom roomId: String) {
        messagesByRoom[roomId] = messages
        rev += 1
    }

    public func setPendingDecisions(_ decisions: [PendingDecisionDTO], forHost hostId: String) {
        decisionsByHost[hostId] = decisions
        rev += 1
    }

    public func recordedActionPayloads() -> [(type: String, payload: JSONValue?)] {
        dispatchedHistory
    }

    public func recordedActions() -> [String] {
        dispatchedHistory.map(\.type)
    }

    public func recordedWorkspaceDispatches() -> [(type: String, payload: JSONValue?, scope: String?, generation: UInt64?)] {
        dispatchedWorkspaceHistory
    }

    public func setPulseMockOptions(
        curationLoadFails: Bool? = nil,
        saveToPocketFails: Bool? = nil,
        generatingRemaining: Int? = nil,
        curationTimezone: String? = nil
    ) {
        if let curationLoadFails { mockPulseCurationLoadFails = curationLoadFails }
        if let saveToPocketFails { mockPulseSaveToPocketFails = saveToPocketFails }
        if let generatingRemaining { mockPulseGeneratingRemaining = generatingRemaining }
        if let curationTimezone {
            personalPulseCuration = PersonalPulseCurationDTO(
                focusPrompt: personalPulseCuration.focusPrompt,
                mutedTopics: personalPulseCuration.mutedTopics,
                autoNightlyEnabled: personalPulseCuration.autoNightlyEnabled,
                localMorningHour: personalPulseCuration.localMorningHour,
                timezone: curationTimezone,
                updatedAt: personalPulseCuration.updatedAt
            )
        }
    }

    public func start(config: StartConfigDTO) async throws {
        running = true
        demoMode = config.demoMode
        if prefs.biometricLock {
            biometricLocked = true
        }
        rev += 1
    }

    /// Dispatches an action using a raw JSON wire string so duplicate case-folded keys
    /// preserve exact RFC 8259 wire order matching Go `corebridge` (`encoding/json.Unmarshal`).
    public func dispatchRawJSON(
        type: String,
        rawJSONPayload: String?,
        id: String? = nil
    ) async -> ActionResponseDTO {
        let trimmed = rawJSONPayload?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let orderedPayload: OrderedJSONValue?
        if trimmed.isEmpty {
            orderedPayload = nil
        } else {
            guard let parsed = Self.parseOrderedJSON(Data(trimmed.utf8)) else {
                dispatches += 1
                rev += 1
                dispatchedHistory.append((type, nil))
                return ActionResponseDTO(id: id, ok: false, rev: rev, code: "INVALID_PAYLOAD", message: "invalid JSON payload")
            }
            orderedPayload = parsed
        }
        return await dispatchInternal(
            type: type,
            payload: orderedPayload?.toJSONValue(),
            orderedPayload: orderedPayload,
            id: id
        )
    }

    public func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        await dispatchInternal(
            type: type,
            payload: payload,
            orderedPayload: payload.map(OrderedJSONValue.fromJSONValue),
            id: id
        )
    }

    public func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        guard workspace.isCurrent else {
            return ActionResponseDTO(ok: false, rev: rev, code: "WORKSPACE_CHANGED", message: "workspace changed")
        }
        dispatchedWorkspaceHistory.append((type: type, payload: payload, scope: workspace.scope, generation: workspace.generation))
        return await dispatchInternal(
            type: type,
            payload: payload,
            orderedPayload: payload.map(OrderedJSONValue.fromJSONValue),
            id: nil
        )
    }

    private func dispatchInternal(
        type: String,
        payload: JSONValue?,
        orderedPayload: OrderedJSONValue?,
        id: String?
    ) async -> ActionResponseDTO {
        dispatches += 1
        rev += 1
        dispatchedHistory.append((type, payload))

        if let injected = nextErrorByAction.removeValue(forKey: type) {
            return ActionResponseDTO(id: id, ok: false, rev: rev, code: injected.code, message: injected.message)
        }

        switch type {
        case "prefs.setTheme":
            guard let decoded = Self.decodeOrderedMockPayload(
                orderedPayload,
                as: MockSetThemePayload.self,
                schema: Self.setThemePayloadSchema,
                emptyDefault: MockSetThemePayload(theme: nil)
            ) else {
                return ActionResponseDTO(id: id, ok: false, rev: rev, code: "INVALID_PAYLOAD", message: "invalid theme payload")
            }
            prefs.theme = Self.normalizeThemePreference(decoded.theme ?? "")
        case "prefs.setLanguage":
            guard let decoded = Self.decodeOrderedMockPayload(
                orderedPayload,
                as: MockSetLanguagePayload.self,
                schema: Self.setLanguagePayloadSchema,
                emptyDefault: MockSetLanguagePayload(language: nil)
            ) else {
                return ActionResponseDTO(id: id, ok: false, rev: rev, code: "INVALID_PAYLOAD", message: "invalid language payload")
            }
            prefs.language = Self.normalizeLanguagePreference(decoded.language ?? "")
        case "prefs.setHaptics":
            if let enabled = payload?.objectValue?["enabled"]?.boolValue { prefs.hapticsDisabled = !enabled }
        case "prefs.setBiometric":
            if let enabled = payload?.objectValue?["enabled"]?.boolValue { prefs.biometricLock = enabled }
        case "prefs.setComposerReturnSends":
            if let enabled = payload?.objectValue?["enabled"]?.boolValue { prefs.composerReturnSends = enabled }
        case "prefs.update":
            // Mirror Go corebridge (`bridge.go:1869` + `state/store.go:1018` + `config/store.go:179,1380`):
            // apply JSON object members in exact wire order matching Go `encoding/json.Unmarshal`
            // (case-insensitive struct tags, later non-null key overwrites earlier key, JSON `null`
            // is a no-op on already-populated fields, nested structs merge in wire order, any
            // wrong-typed occurrence fails with INVALID_PAYLOAD without mutating prefs), normalize
            // absent/all-null theme and language to "system", and preserve existing `prefs.activeHostId`.
            guard let decoded = Self.decodeOrderedMockPayload(
                orderedPayload,
                as: MockAppPreferencesUpdatePayload.self,
                schema: Self.appPreferencesUpdateSchema,
                emptyDefault: MockAppPreferencesUpdatePayload()
            ) else {
                return ActionResponseDTO(id: id, ok: false, rev: rev, code: "INVALID_PAYLOAD", message: "invalid prefs.update payload")
            }
            prefs = AppPreferencesDTO(
                theme: Self.normalizeThemePreference(decoded.theme ?? ""),
                language: Self.normalizeLanguagePreference(decoded.language ?? ""),
                hapticsDisabled: decoded.hapticsDisabled ?? false,
                biometricLock: decoded.biometricLock ?? false,
                compactMode: decoded.compactMode ?? false,
                composerReturnSends: decoded.composerReturnSends ?? false,
                activeHostId: prefs.activeHostId
            )
        case "lifecycle.setBiometricLocked":
            if let locked = payload?.objectValue?["locked"]?.boolValue { biometricLocked = locked }
        case "lifecycle.setSuspended":
            if let next = payload?.objectValue?["suspended"]?.boolValue {
                suspended = next
                let deferLock = payload?.objectValue?["defer_lock"]?.boolValue ?? false
                if next && !deferLock && prefs.biometricLock { biometricLocked = true }
            }
            return ActionResponseDTO(
                id: id,
                ok: true,
                rev: rev,
                data: .object([
                    "suspended": .bool(suspended),
                    "biometric_locked": .bool(biometricLocked),
                ])
            )
        case "lifecycle.openUrl":
            let url = payload?.objectValue?["url"]?.stringValue ?? ""
            if url.lowercased().contains("://pair") {
                pendingPairUri = url
                return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["kind": .string("pair"), "raw_uri": .string(url)]))
            }
            pendingDeepLink = url
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["kind": .string("route"), "raw_uri": .string(url)]))
        case "lifecycle.consumePendingPairUri":
            let uri = pendingPairUri
            pendingPairUri = ""
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["uri": .string(uri)]))
        case "lifecycle.consumePendingDeepLink":
            let uri = pendingDeepLink
            pendingDeepLink = ""
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["uri": .string(uri)]))
        case "demo.enable":
            demoMode = true
            phase = "connected"
            online = true
        case "demo.disable":
            demoMode = false
        case "host.connect":
            if let hostId = payload?.objectValue?["host_id"]?.stringValue,
               let target = hosts.first(where: { $0.id == hostId })
            {
                activeHostId = target.id
                prefs.activeHostId = target.id
                demoMode = false
                phase = "connected"
                online = true
                let isRelay = target.mode == "relay" || target.effectivePreferredRoute == RoutePreference.relay
                routeDiagnostics = RouteDiagnosticsDTO(
                    activeTier: isRelay ? "relay" : "lan",
                    activeEndpoint: isRelay ? (target.relayUrl ?? target.primaryUrl) : target.primaryUrl,
                    preferredRoute: target.effectivePreferredRoute,
                    relayHost: isRelay ? extractEndpointHost(target.relayUrl) : "",
                    staticPublicKeyPinned: isRelay,
                    spkiPinned: target.tls,
                    spkiPinCount: target.tls ? 1 : 0,
                    e2eEncrypted: target.tls || isRelay,
                    rttMs: Int64(target.lastRttMs ?? 12)
                )
            }
        case "host.disconnect":
            phase = "disconnected"
            demoMode = false
            relayPendingCode = ""
        case "host.reconnect", "host.refresh":
            phase = "connected"
            online = true
        case "host.updateMeta":
            if let hostId = payload?.objectValue?["host_id"]?.stringValue,
               let idx = hosts.firstIndex(where: { $0.id == hostId })
            {
                if let name = payload?.objectValue?["name"]?.stringValue, !name.isEmpty {
                    hosts[idx].name = name
                }
                if let ts = payload?.objectValue?["tailscale_url"]?.stringValue {
                    hosts[idx].tailscaleUrl = ts.isEmpty ? nil : ts
                }
            }
        case "host.setPreferredRoute":
            if let hostId = payload?.objectValue?["host_id"]?.stringValue,
               let route = payload?.objectValue?["route"]?.stringValue,
               let idx = hosts.firstIndex(where: { $0.id == hostId })
            {
                hosts[idx].preferredRoute = route
            }
        case "host.unpair":
            if let hostId = payload?.objectValue?["host_id"]?.stringValue {
                hosts.removeAll { $0.id == hostId }
                if activeHostId == hostId {
                    activeHostId = hosts.first?.id
                    prefs.activeHostId = activeHostId
                    if activeHostId == nil { phase = "disconnected" }
                }
            }
        case "host.probe":
            let hostId = payload?.objectValue?["host_id"]?.stringValue ?? (activeHostId ?? "")
            let target = hosts.first { $0.id == hostId }
            let probe = HostProbeDTO(
                hostId: hostId,
                reachable: online,
                via: target?.mode == "relay" ? "relay" : "lan",
                rttMs: target?.lastRttMs ?? 11
            )
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(probe))
        case "host.tryLanUpgrade":
            let diag = RouteDiagnosticsDTO(
                activeTier: "lan",
                activeEndpoint: activeHost?.primaryUrl ?? "https://192.168.1.42:48210",
                preferredRoute: RoutePreference.auto,
                spkiPinned: true,
                spkiPinCount: 1,
                e2eEncrypted: true,
                rttMs: 6,
                upgradeCount: 1
            )
            routeDiagnostics = diag
            let result = TryLanUpgradeResultDTO(upgraded: true, routeDiagnostics: diag)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(result))
        case "pair.probePin":
            let probe = PairProbeDTO(
                protocolVersion: 1,
                hostId: "host_probed",
                hostName: "Studio Mac",
                desktopVersion: "0.4.2",
                pairingOpen: true,
                tls: true,
                tlsFingerprint: "0102-0304-0506-0708",
                observedFingerprint: "0102-0304-0506-0708",
                shortCode: "0102-0304-0506-0708",
                rttMs: 8
            )
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(probe))
        case "pair.withPin", "pair.withUri", "auth.loginDirect":
            demoMode = false
            phase = "connected"
            online = true
        case "pair.withRelayUri":
            demoMode = false
            relayPendingCode = "886200"
        case "companion.revokeDevice":
            if let deviceId = payload?.objectValue?["device_id"]?.stringValue {
                companionDevices.removeAll { $0.deviceId == deviceId }
            }
        case "rooms.sendMessage":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let text = payload?.objectValue?["text"]?.stringValue ?? ""
            let replyTo = payload?.objectValue?["reply_to_id"]?.stringValue
            let uploadIds = payload?.objectValue?["upload_ids"]?.arrayValue?.compactMap(\.stringValue) ?? []
            let seq = Int64((messagesByRoom[roomId]?.count ?? 0) + 1)
            let attachments = uploadIds.enumerated().map { idx, upId in
                MessageAttachmentDTO(
                    documentId: "doc_\(upId)",
                    documentVersionId: "dv_\(upId)",
                    filename: "attachment_\(idx + 1).png",
                    mediaType: "image/png",
                    sizeBytes: 2048
                )
            }
            let author = ActorRefDTO(
                id: "act_\(activeHost?.accountId ?? "demo")",
                tenantId: activeHost?.tenantId ?? "",
                kind: "human",
                displayName: activeHost?.name ?? "You"
            )
            let msg = MessageDTO(
                id: "msg_mock_\(rev)",
                tenantId: activeHost?.tenantId ?? "",
                roomId: roomId,
                roomSeq: seq,
                author: author,
                rawMessage: text,
                attachments: attachments,
                replyToMessageId: replyTo,
                createdAt: ISO8601DateFormatter().string(from: Date())
            )
            messagesByRoom[roomId, default: []].append(msg)
            if let hid = activeHost?.id,
               let idx = roomsByHost[hid]?.firstIndex(where: { $0.id == roomId })
            {
                roomsByHost[hid]?[idx].latestMessage = LatestMessageSummaryDTO(
                    id: msg.id,
                    roomSeq: seq,
                    rawMessage: text.isEmpty ? "[\(attachments.count) attachment(s)]" : text,
                    author: author,
                    createdAt: msg.createdAt
                )
                roomsByHost[hid]?[idx].unreadMessageCount = 0
                roomsByHost[hid]?[idx].updatedAt = msg.createdAt
            }
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["message": (try? JSONValue.from(msg)) ?? .null]))
        case "rooms.togglePin":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let pinned = payload?.objectValue?["pinned"]?.boolValue ?? false
            if let hid = activeHost?.id,
               let idx = roomsByHost[hid]?.firstIndex(where: { $0.id == roomId })
            {
                roomsByHost[hid]?[idx].pinnedAt = pinned ? ISO8601DateFormatter().string(from: Date()) : nil
            }
        case "rooms.markRead":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            if let hid = activeHost?.id,
               let idx = roomsByHost[hid]?.firstIndex(where: { $0.id == roomId })
            {
                roomsByHost[hid]?[idx].unreadMessageCount = 0
            }
        case "rooms.markAllRead":
            if let hid = activeHost?.id, var list = roomsByHost[hid] {
                for idx in list.indices { list[idx].unreadMessageCount = 0 }
                roomsByHost[hid] = list
            }
        case "rooms.setParticipation":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let status = payload?.objectValue?["status"]?.stringValue ?? "joined"
            if let hid = activeHost?.id,
               let idx = roomsByHost[hid]?.firstIndex(where: { $0.id == roomId })
            {
                roomsByHost[hid]?[idx].participation = status
            }
        case "rooms.archive":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let archived = payload?.objectValue?["archived"]?.boolValue ?? false
            if let hid = activeHost?.id,
               let idx = roomsByHost[hid]?.firstIndex(where: { $0.id == roomId })
            {
                roomsByHost[hid]?[idx].archivedAt = archived ? ISO8601DateFormatter().string(from: Date()) : nil
            }
        case "rooms.create":
            let name = payload?.objectValue?["name"]?.stringValue ?? "New Room"
            let desc = payload?.objectValue?["description"]?.stringValue
            let newRoom = RoomListItemDTO(
                id: "room_mock_\(rev)",
                tenantId: activeHost?.tenantId ?? "",
                kind: "group",
                name: name,
                description: desc,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            if let hid = activeHost?.id {
                roomsByHost[hid, default: []].insert(newRoom, at: 0)
            }
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["room": (try? JSONValue.from(newRoom)) ?? .null]))
        case "rooms.openDirect":
            let peerId = payload?.objectValue?["peer_actor_id"]?.stringValue ?? "act_peer"
            let newRoom = RoomListItemDTO(
                id: "room_dm_\(peerId)",
                tenantId: activeHost?.tenantId ?? "",
                kind: "direct",
                name: peerId,
                directPeer: ActorRefDTO(id: peerId, tenantId: activeHost?.tenantId ?? "", kind: "agent", displayName: peerId),
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            if let hid = activeHost?.id,
               !(roomsByHost[hid]?.contains(where: { $0.id == newRoom.id }) ?? false)
            {
                roomsByHost[hid, default: []].insert(newRoom, at: 0)
            }
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["room": (try? JSONValue.from(newRoom)) ?? .null]))
        case "rooms.uploadAttachment":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let filename = payload?.objectValue?["filename"]?.stringValue ?? "upload.bin"
            let mediaType = payload?.objectValue?["media_type"]?.stringValue ?? "application/octet-stream"
            let up = MessageAttachmentUploadDTO(
                id: "up_mock_\(rev)",
                roomId: roomId,
                filename: filename,
                mediaType: mediaType,
                sizeBytes: 1024,
                status: "ready"
            )
            return ActionResponseDTO(
                id: id,
                ok: true,
                rev: rev,
                data: try? JSONValue.from(UploadAttachmentResponseDTO(upload: up, demo: true))
            )
        case "rooms.pinMessage":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let msgId = payload?.objectValue?["message_id"]?.stringValue ?? ""
            pinnedMessageIdsByRoom[roomId, default: []].insert(msgId)
        case "rooms.unpinMessage":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let msgId = payload?.objectValue?["message_id"]?.stringValue ?? ""
            pinnedMessageIdsByRoom[roomId, default: []].remove(msgId)
        case "rooms.openThread":
            let msgId = payload?.objectValue?["message_id"]?.stringValue ?? ""
            let resp = OpenThreadResponseDTO(threadRoomId: "thread_\(msgId)", demo: true)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(resp))
        case "rooms.setSortMode":
            let mode = payload?.objectValue?["sort_mode"]?.stringValue ?? "default"
            if let hid = activeHost?.id {
                var org = organizationByHost[hid] ?? RoomSidebarOrganizationDTO()
                org.sortMode = mode
                organizationByHost[hid] = org
            }
        case "rooms.inspect":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let room = activeHost.flatMap { roomsByHost[$0.id]?.first(where: { $0.id == roomId }) }
            let inspect = RoomInspectDTO(roomId: roomId, room: room, pins: messagesByRoom[roomId]?.filter { pinnedMessageIdsByRoom[roomId]?.contains($0.id) == true } ?? [])
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(inspect))
        case "rooms.decideCard":
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? ""
            let decisionId = payload?.objectValue?["decision_id"]?.stringValue ?? ""
            let reqObj = payload?.objectValue?["request"]?.objectValue
            let decisionVerb = (reqObj?["decision"]?.stringValue ?? payload?.objectValue?["decision"]?.stringValue ?? "approve").lowercased()
            let actor = ActorRefDTO(
                id: "act_\(activeHost?.accountId ?? "demo")",
                tenantId: activeHost?.tenantId ?? "",
                kind: "human",
                displayName: activeHost?.name ?? "You"
            )
            var updatedMsg: MessageDTO?
            if var list = messagesByRoom[roomId],
               let idx = list.firstIndex(where: { $0.card?.decisionId == decisionId }),
               var card = list[idx].card
            {
                let nextStatus: String
                if card.kind == "connector_write" && decisionVerb == "approve" {
                    nextStatus = simulatedConnectorDeliveryStatus
                } else if card.kind == "question" && decisionVerb == "submit" {
                    nextStatus = "answered"
                } else {
                    switch decisionVerb {
                    case "approve": nextStatus = "approved"
                    case "deny": nextStatus = "denied"
                    case "connected": nextStatus = "connected"
                    case "done": nextStatus = "done"
                    case "skipped": nextStatus = "skipped"
                    default: nextStatus = decisionVerb
                    }
                }
                card.status = nextStatus
                card.outcome = nextStatus
                card.decidedBy = actor
                card.decidedAt = ISO8601DateFormatter().string(from: Date())
                if let reqObj {
                    var answerMap: [String: JSONValue] = ["decision": .string(decisionVerb)]
                    if let ans = reqObj["answers"] { answerMap["answers"] = ans }
                    if let comment = reqObj["comment"] { answerMap["comment"] = comment }
                    if let connId = reqObj["connection_id"] { answerMap["connection_id"] = connId }
                    if let editedBody = reqObj["edited_body"] { answerMap["edited_body"] = editedBody }
                    card.answer = .object(answerMap)
                }
                list[idx].card = card
                messagesByRoom[roomId] = list
                updatedMsg = list[idx]
            }
            if let hid = activeHost?.id {
                decisionsByHost[hid]?.removeAll { $0.roomId == roomId && $0.card.decisionId == decisionId }
            }
            if let updatedMsg {
                return ActionResponseDTO(
                    id: id,
                    ok: true,
                    rev: rev,
                    data: .object(["message": (try? JSONValue.from(updatedMsg)) ?? .null])
                )
            }
        case "settings.integrations.get":
            let resp = SettingsIntegrationsResponseDTO(connections: externalConnections)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(resp))
        case "decisions.screenshot":
            let decId = payload?.objectValue?["decision_id"]?.stringValue ?? ""
            guard !decId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return ActionResponseDTO(id: id, ok: false, rev: rev, code: "INVALID_PAYLOAD", message: "missing decision_id")
            }
            let fetched = MediaFetchResultDTO(path: "", mime: "image/png", bytes: 0, cached: false)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(fetched))
        case "mail.get":
            let docId = payload?.objectValue?["document_id"]?.stringValue ?? ""
            let state = mailCanvases[docId] ?? MailCanvasStateDTO(
                to: "team@linger.dev",
                cc: "ops@linger.dev",
                subject: "Weekly Milestone Update",
                body: "All release checks are green.",
                status: "draft",
                target: "Gmail",
                sourceDigest: "sha256:" + String(repeating: "a", count: 64),
                canEdit: true
            )
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(MailCanvasResultDTO(documentId: docId, mail: state)))
        case "mail.send":
            let docId = payload?.objectValue?["document_id"]?.stringValue ?? ""
            let existing = mailCanvases[docId] ?? MailCanvasStateDTO(to: "team@linger.dev", subject: "Weekly Milestone Update", body: "All release checks are green.", status: "draft", target: "Gmail", sourceDigest: "sha256:" + String(repeating: "a", count: 64), canEdit: true)
            let sent = MailCanvasStateDTO(
                to: existing.to,
                cc: existing.cc,
                bcc: existing.bcc,
                subject: existing.subject,
                body: existing.body,
                status: "sent",
                target: existing.target,
                sourceDigest: existing.sourceDigest,
                canEdit: existing.canEdit,
                messageId: "mail_msg_\(rev)"
            )
            mailCanvases[docId] = sent
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(MailCanvasResultDTO(documentId: docId, mail: sent)))
        case "mail.decline":
            let docId = payload?.objectValue?["document_id"]?.stringValue ?? ""
            let existing = mailCanvases[docId] ?? MailCanvasStateDTO(to: "team@linger.dev", subject: "Weekly Milestone Update", body: "All release checks are green.", status: "draft", target: "Gmail", sourceDigest: "sha256:" + String(repeating: "a", count: 64), canEdit: true)
            let declined = MailCanvasStateDTO(
                to: existing.to,
                cc: existing.cc,
                bcc: existing.bcc,
                subject: existing.subject,
                body: existing.body,
                status: "declined",
                target: existing.target,
                sourceDigest: existing.sourceDigest,
                canEdit: false
            )
            mailCanvases[docId] = declined
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(MailCanvasResultDTO(documentId: docId, mail: declined)))
        case "rooms.juryGuard":
            let guardStatus = JuryMemoryGuardStatusDTO(
                hostTotalMemoryBytes: 24 * 1024 * 1024 * 1024,
                constrained16Gb: false,
                constrained24Gb: true,
                maxActiveDebates: 1,
                activeDebates: 0,
                maxConcurrency: 1,
                heavyModelSingleConcurrency: true,
                defaultMaxTokensPerTurn: 384,
                defaultMaxTotalTokens: 4096,
                estimatedKvBudgetCeilingMib: 2048
            )
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(guardStatus))
        case "rooms.juryDebate":
            let topic = payload?.objectValue?["topic"]?.stringValue ?? "Architecture check"
            let card = JuryVerdictCardDTO(
                schemaVersion: 1,
                debateId: "deb_mock_\(rev)",
                topic: topic,
                juryMode: "single_local_multi_persona",
                summary: "Panel reached consensus with single-model memory guard.",
                verdictLabel: "consensus",
                tallies: JuryVerdictTalliesDTO(support: 2, caution: 1, oppose: 0, abstain: 0),
                jurors: [
                    JuryJurorVerdictDTO(personaId: "pragmatic_architect", name: "Pragmatic Architect", provider: "local", stance: "support", light: "green", headline: "Low migration overhead.", latencyMs: 320),
                    JuryJurorVerdictDTO(personaId: "paranoid_security", name: "Security Auditor", provider: "local", stance: "caution", light: "amber", headline: "Verify payload lock before release.", latencyMs: 410),
                ],
                consensus: ["Keep single-flight outbound lock enabled."],
                recommendedNextSteps: ["Verify CC-only and BCC-only regression cases."],
                roundsCompleted: 2,
                totalTokens: 860,
                memoryGuard: JuryVerdictMemoryGuardDTO(constrained24Gb: true, maxActiveDebates: 1, effectiveConcurrency: 1, estimatedKvDeltaMib: 256)
            )
            let resp = LocalArenaDebateResponseDTO(debateId: card.debateId, topic: topic, completedRounds: 2, totalTokens: 860, verdictCard: card)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(resp))
        case "pulse.brief.get":
            let category = payload?.objectValue?["category"]?.stringValue ?? "all"
            let includeHidden = payload?.objectValue?["include_hidden"]?.boolValue ?? false
            var hiddenCount = 0
            let filtered = personalPulseMoments.filter { item in
                let catOK = category.isEmpty || category == "all" || item.category == category
                guard catOK else { return false }
                let hidden = item.muted || !item.snoozedUntil.isEmpty
                if hidden && !includeHidden {
                    hiddenCount += 1
                    return false
                }
                return true
            }
            let filteredOverflow = personalPulseOverflowMoments.filter { item in
                let catOK = category.isEmpty || category == "all" || item.category == category
                guard catOK else { return false }
                let hidden = item.muted || !item.snoozedUntil.isEmpty
                if hidden && !includeHidden {
                    hiddenCount += 1
                    return false
                }
                return true
            }
            let newCount = filtered.filter(\.isNew).count
            let isGenerating = mockPulseGeneratingRemaining > 0
            if mockPulseGeneratingRemaining > 0 {
                mockPulseGeneratingRemaining -= 1
            }
            let edition = PersonalMomentsEditionResponseDTO(
                editionSlot: "morning",
                referenceDay: "2026-12-29",
                generatedAt: ISO8601DateFormatter().string(from: Date()),
                headline: "Three calm highlights from your notes, meetings, and active goals.",
                summaryNarration: "Your mobile release checklist moved forward overnight and two reflections are ready.",
                metrics: PersonalMomentsMetricsDTO(
                    activeGoals: 3,
                    lockedContracts: 1,
                    verifiedCheckpoints: 5,
                    freshIdeas: 2 + personalPulseIdeas.count,
                    completedWorkItems: 4,
                    activeProactiveRules: 2
                ),
                moments: filtered,
                hiddenCount: hiddenCount,
                newCount: newCount,
                locale: "en",
                synthesisMode: "deterministic",
                highlights: [
                    "Mobile gateway allowlist and Go CoreBridge checks are green.",
                    "Design sync distilled 2 UX polish notes for Today's Brief.",
                ],
                generating: isGenerating,
                curatedCount: filtered.count,
                overflowMoments: filteredOverflow
            )
            let dto = PersonalPulseBriefDTO(
                edition: edition,
                curation: mockPulseCurationLoadFails ? nil : personalPulseCuration,
                curationLoaded: !mockPulseCurationLoadFails,
                demo: demoMode
            )
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "pulse.brief.markSeen":
            let nowStr = ISO8601DateFormatter().string(from: Date())
            personalPulseMoments = personalPulseMoments.map { item in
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
                    feedbackAction: item.feedbackAction,
                    feedbackRuleId: item.feedbackRuleId,
                    isNew: false,
                    snoozedUntil: item.snoozedUntil,
                    muted: item.muted,
                    priorityScore: item.priorityScore,
                    goalId: item.goalId,
                    evidenceRefs: item.evidenceRefs,
                    recommendedAction: item.recommendedAction,
                    topicSignature: item.topicSignature
                )
            }
            let dto = PersonalPulseSeenDTO(lastSeenAt: nowStr, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "pulse.moment.feedback":
            let key = payload?.objectValue?["moment_key"]?.stringValue ?? ""
            let action = payload?.objectValue?["action"]?.stringValue ?? ""
            guard !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !action.isEmpty else {
                return ActionResponseDTO(id: id, ok: false, rev: rev, code: "INVALID_PAYLOAD", message: "moment_key and action are required")
            }
            let now = Date()
            let nowStr = ISO8601DateFormatter().string(from: now)
            let snoozeHours = Int(payload?.objectValue?["snooze_hours"]?.intValue ?? 8)
            let snoozedUntil = action == "follow_up_later"
                ? ISO8601DateFormatter().string(from: now.addingTimeInterval(TimeInterval(max(1, snoozeHours) * 3600)))
                : ""
            let muted = action == "stay_silent"
            let savedPocket = action == "keep_note" && !mockPulseSaveToPocketFails
            let updateList: ([PersonalMomentItemDTO]) -> [PersonalMomentItemDTO] = { items in
                items.map { item in
                    guard item.key == key else { return item }
                    return PersonalMomentItemDTO(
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
                        feedbackAction: action,
                        feedbackRuleId: item.feedbackRuleId,
                        isNew: item.isNew,
                        snoozedUntil: action == "acknowledge" ? "" : snoozedUntil,
                        muted: action == "acknowledge" ? false : muted,
                        priorityScore: item.priorityScore,
                        goalId: item.goalId,
                        evidenceRefs: item.evidenceRefs,
                        recommendedAction: item.recommendedAction,
                        topicSignature: item.topicSignature
                    )
                }
            }
            personalPulseMoments = updateList(personalPulseMoments)
            personalPulseOverflowMoments = updateList(personalPulseOverflowMoments)
            let res = PersonalMomentFeedbackResponseDTO(
                momentKey: key,
                action: action,
                recordedClue: action == "follow_up_later" || action == "stay_silent" || action == "tell_sooner",
                snoozedUntil: snoozedUntil,
                muted: muted,
                savedToPocketNote: savedPocket,
                updatedAt: nowStr
            )
            let dto = PersonalPulseFeedbackResultDTO(result: res, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "pulse.preferences.get":
            let dto = PersonalPulsePreferencesDTO(curation: personalPulseCuration, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "pulse.preferences.update":
            let focusPrompt = payload?.objectValue?["focus_prompt"]?.stringValue ?? personalPulseCuration.focusPrompt
            let mutedTopics: [String]
            if let arr = payload?.objectValue?["muted_topics"]?.arrayValue {
                mutedTopics = arr.compactMap(\.stringValue)
            } else {
                mutedTopics = personalPulseCuration.mutedTopics
            }
            let autoNightly = payload?.objectValue?["auto_nightly_enabled"]?.boolValue ?? personalPulseCuration.autoNightlyEnabled
            let morningHour = payload?.objectValue?["local_morning_hour"]?.intValue.map(Int.init) ?? personalPulseCuration.localMorningHour
            let tz = payload?.objectValue?["timezone"]?.stringValue ?? personalPulseCuration.timezone
            personalPulseCuration = PersonalPulseCurationDTO(
                focusPrompt: focusPrompt,
                mutedTopics: mutedTopics,
                autoNightlyEnabled: autoNightly,
                localMorningHour: min(23, max(0, morningHour)),
                timezone: tz,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            let dto = PersonalPulsePreferencesDTO(curation: personalPulseCuration, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "pulse.idea.create":
            let title = (payload?.objectValue?["title"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty else {
                return ActionResponseDTO(id: id, ok: false, rev: rev, code: "INVALID_PAYLOAD", message: "title is required")
            }
            let summary = payload?.objectValue?["summary"]?.stringValue ?? ""
            let nowStr = ISO8601DateFormatter().string(from: Date())
            let idea = PersonalIdeaDTO(
                id: "idea_mock_\(personalPulseIdeas.count + 1)",
                tenantId: activeHost?.tenantId ?? "ten_demo",
                ownerActorId: "act_demo",
                originKind: "manual",
                status: "fresh",
                title: title,
                summary: summary,
                confidence: 80,
                suggestionCategory: "manual",
                createdAt: nowStr,
                updatedAt: nowStr
            )
            personalPulseIdeas.insert(idea, at: 0)
            let dto = PersonalPulseIdeaResultDTO(idea: idea, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "voice.vocabulary.get":
            let dto = VoiceVocabularyStateDTO(settings: voiceVocabularySettings, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "voice.vocabulary.updateTerms":
            let terms = payload?.objectValue?["terms"]?.arrayValue?.compactMap(\.stringValue) ?? []
            voiceVocabularySettings = VoiceVocabularySettingsDTO(
                customVocabulary: terms,
                spokenLanguages: voiceVocabularySettings.spokenLanguages,
                summaryOutputLanguage: voiceVocabularySettings.summaryOutputLanguage,
                legacyLanguage: voiceVocabularySettings.legacyLanguage,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            let dto = VoiceVocabularyStateDTO(settings: voiceVocabularySettings, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "voice.vocabulary.updateSpokenLanguages":
            let langs = payload?.objectValue?["spoken_languages"]?.arrayValue?.compactMap(\.stringValue) ?? []
            voiceVocabularySettings = VoiceVocabularySettingsDTO(
                customVocabulary: voiceVocabularySettings.customVocabulary,
                spokenLanguages: langs,
                summaryOutputLanguage: voiceVocabularySettings.summaryOutputLanguage,
                legacyLanguage: voiceVocabularySettings.legacyLanguage,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            let dto = VoiceVocabularyStateDTO(settings: voiceVocabularySettings, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "voice.vocabulary.updateSummaryLanguage":
            let code = payload?.objectValue?["summary_output_language"]?.stringValue ?? "auto_dominant"
            voiceVocabularySettings = VoiceVocabularySettingsDTO(
                customVocabulary: voiceVocabularySettings.customVocabulary,
                spokenLanguages: voiceVocabularySettings.spokenLanguages,
                summaryOutputLanguage: code,
                legacyLanguage: voiceVocabularySettings.legacyLanguage,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            let dto = VoiceVocabularyStateDTO(settings: voiceVocabularySettings, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        case "voice.vocabulary.wikiSuggestions":
            let existingKeys = Set(voiceVocabularySettings.customVocabulary.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
            let items = voiceVocabularyWikiSuggestions.map { item in
                VoiceVocabularyWikiSuggestionDTO(
                    term: item.term,
                    sourceKind: item.sourceKind,
                    pageId: item.pageId,
                    pageTitle: item.pageTitle,
                    alreadyInVocabulary: existingKeys.contains(item.term.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
                )
            }
            let dto = VoiceVocabularyWikiSuggestionsDTO(suggestions: items, demo: demoMode)
            return ActionResponseDTO(id: id, ok: true, rev: rev, data: try? JSONValue.from(dto))
        default:
            break
        }

        return ActionResponseDTO(id: id, ok: true, rev: rev, data: .object(["mock": .bool(true)]))
    }

    private var activeHost: HostProfileDTO? {
        hosts.first { $0.id == activeHostId } ?? hosts.first
    }

    public func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        snapshots += 1
        if sinceRev > 0 && sinceRev >= rev {
            return SnapshotResponseDTO(ok: true, rev: rev, unchanged: true)
        }
        var data: [String: JSONValue] = [:]
        let current = activeHost
        let currentRooms = current.flatMap { roomsByHost[$0.id] } ?? []
        let currentDecisions = current.flatMap { decisionsByHost[$0.id] } ?? []
        let currentIdentity = current.map { host in
            CurrentIdentityDTO(
                actors: [ActorRefDTO(id: "act_\(host.accountId ?? "demo")", tenantId: host.tenantId ?? "", kind: "human", displayName: host.name)],
                account: host.accountId.map { AccountRefDTO(id: $0, email: host.accountEmail) }
            )
        }

        if scopes.contains("core") {
            let core = CoreScopeDTO(
                demoMode: demoMode,
                activeHost: current,
                prefs: prefs,
                activeLocale: prefs.language == "zh-Hans" ? "zh-Hans" : "en",
                phase: phase,
                online: online,
                suspended: suspended,
                biometricLocked: biometricLocked,
                rttMs: Int(routeDiagnostics?.rttMs ?? Int64(current?.lastRttMs ?? 9)),
                activeVia: routeDiagnostics?.activeTier ?? "lan",
                activeRouteTier: routeDiagnostics?.activeTier ?? "lan",
                activeEndpoint: routeDiagnostics?.activeEndpoint ?? current?.primaryUrl,
                relayEncrypted: routeDiagnostics?.e2eEncrypted ?? true,
                relayHost: routeDiagnostics?.relayHost,
                staticPublicKeyPinned: routeDiagnostics?.staticPublicKeyPinned ?? false,
                spkiPinned: routeDiagnostics?.spkiPinned ?? true,
                routeDiagnostics: routeDiagnostics,
                relayPendingCode: relayPendingCode,
                tenantId: current?.tenantId,
                identity: currentIdentity,
                pendingDecisionCount: currentDecisions.count,
                unreadRoomTotal: currentRooms.reduce(0) { $0 + $1.unreadMessageCount },
                pendingPairUri: pendingPairUri,
                pendingDeepLink: pendingDeepLink,
                composerReturnSends: prefs.composerReturnSends
            )
            if let encoded = try? JSONValue.from(core) {
                data["core"] = encoded
            }
        }
        if scopes.contains("hosts"), let encoded = try? JSONValue.from(hosts) {
            data["hosts"] = encoded
        }
        if scopes.contains("discovered"), let encoded = try? JSONValue.from(discovered) {
            data["discovered"] = encoded
        }
        if scopes.contains("rooms") {
            let org = current.flatMap { organizationByHost[$0.id] } ?? RoomSidebarOrganizationDTO()
            let working = current.flatMap { workingRoomsByHost[$0.id] } ?? [:]
            let scope = RoomsScopeDTO(
                rooms: currentRooms,
                organization: org,
                workingRoomIds: working,
                pendingDecisions: currentDecisions
            )
            if let encoded = try? JSONValue.from(scope) {
                data["rooms"] = encoded
            }
        }
        for scopeName in scopes where scopeName.hasPrefix("room:") {
            let rid = String(scopeName.dropFirst("room:".count))
            let roomObj = currentRooms.first { $0.id == rid }
            let detail = RoomDetailScopeDTO(
                roomId: rid,
                room: roomObj,
                messages: messagesByRoom[rid] ?? [],
                hasMore: false
            )
            if let encoded = try? JSONValue.from(detail) {
                data[scopeName] = encoded
            }
        }
        if scopes.contains("library") {
            let scope = LibraryScopeDTO(skillManifests: skills)
            if let encoded = try? JSONValue.from(scope) {
                data["library"] = encoded
            }
        }
        if scopes.contains("live") {
            let scope = LiveScopeDTO(pendingDecisions: currentDecisions)
            if let encoded = try? JSONValue.from(scope) {
                data["live"] = encoded
            }
        }
        if scopes.contains("settings") {
            let scope = SettingsScopeDTO(
                prefs: prefs,
                activeLocale: prefs.language == "zh-Hans" ? "zh-Hans" : "en",
                hosts: hosts,
                activeHost: current,
                companionDevices: companionDevices,
                routeDiagnostics: routeDiagnostics,
                cacheStats: CacheStatsDTO(rooms: Int64(currentRooms.count), messages: 42, documents: 6)
            )
            if let encoded = try? JSONValue.from(scope) {
                data["settings"] = encoded
            }
        }
        if scopes.contains("diagnostics") {
            let scope = DiagnosticsScopeDTO(
                text: diagnosticsText,
                cacheStats: CacheStatsDTO(rooms: Int64(currentRooms.count), messages: 42, documents: 6)
            )
            if let encoded = try? JSONValue.from(scope) {
                data["diagnostics"] = encoded
            }
        }
        return SnapshotResponseDTO(ok: true, rev: rev, data: data)
    }

    public func stop() async -> Int32 {
        running = false
        return 0
    }

    public func diagnostics() async -> CoreBridgeDiagnostics {
        CoreBridgeDiagnostics(
            isNativeActive: simulateNativeActive,
            isRunning: running,
            startCount: running ? 1 : 0,
            dispatchCount: dispatches,
            snapshotCount: snapshots,
            eventCount: 0,
            hostCallCount: 0,
            freedBufferCount: 0,
            lastRevision: rev,
            lastRoundTripMs: 0.2
        )
    }

    public func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        AsyncStream { continuation in
            continuation.finish()
        }
    }

    private struct MockSetThemePayload: Decodable {
        let theme: String?
    }

    private struct MockSetLanguagePayload: Decodable {
        let language: String?
    }

    private struct MockEdgeAIPreferencesPayload: Decodable {
        let enabled: Bool?
        let backend: String?
        let bridgeURL: String?
        let maxMemoryMB: Int?
        let minBatteryPercent: Int?
        let thermalGuard: String?
        let secretGuardMode: String?
        let voiceStructureDisabled: Bool?
        let hybridSearchDisabled: Bool?
        let decisionTriageDisabled: Bool?
        let draftGuardDisabled: Bool?
        let emergencyAssistDisabled: Bool?

        enum CodingKeys: String, CodingKey {
            case enabled
            case backend
            case bridgeURL = "bridge_url"
            case maxMemoryMB = "max_memory_mb"
            case minBatteryPercent = "min_battery_percent"
            case thermalGuard = "thermal_guard"
            case secretGuardMode = "secret_guard_mode"
            case voiceStructureDisabled = "voice_structure_disabled"
            case hybridSearchDisabled = "hybrid_search_disabled"
            case decisionTriageDisabled = "decision_triage_disabled"
            case draftGuardDisabled = "draft_guard_disabled"
            case emergencyAssistDisabled = "emergency_assist_disabled"
        }
    }

    private struct MockUpdatePreferencesPayload: Decodable {
        let autoCheckDisabled: Bool?
        let skippedVersion: String?
        let lastCheckedAtUnix: Int64?
        let etag: String?

        enum CodingKeys: String, CodingKey {
            case autoCheckDisabled = "auto_check_disabled"
            case skippedVersion = "skipped_version"
            case lastCheckedAtUnix = "last_checked_at_unix"
            case etag
        }
    }

    private struct MockWorldRadioFavoritePayload: Decodable {
        let stationUUID: String?
        let name: String?
        let countryCode: String?
        let city: String?
        let lat: Double?
        let lon: Double?
        let streamURL: String?
        let httpsReady: Bool?
        let languages: [String?]?
        let tags: [String?]?
        let bitrate: Int?
        let codec: String?
        let savedAtMs: Int64?

        enum CodingKeys: String, CodingKey {
            case stationUUID = "station_uuid"
            case name
            case countryCode = "country_code"
            case city
            case lat
            case lon
            case streamURL = "stream_url"
            case httpsReady = "https_ready"
            case languages
            case tags
            case bitrate
            case codec
            case savedAtMs = "saved_at_ms"
        }
    }

    private struct MockWorldRadioPreferencesPayload: Decodable {
        let favorites: [MockWorldRadioFavoritePayload?]?
        let exploredCountries: [String?]?
        let skipKnownLanguages: [String?]?
        let languageFilterMode: String?
        let whitelistLanguages: [String?]?
        let globeTheme: String?
        let autoRoamMinutes: Int?
        let totalListenMinutes: Int?
        let customStations: [MockWorldRadioFavoritePayload?]?

        enum CodingKeys: String, CodingKey {
            case favorites
            case exploredCountries = "explored_countries"
            case skipKnownLanguages = "skip_known_languages"
            case languageFilterMode = "language_filter_mode"
            case whitelistLanguages = "whitelist_languages"
            case globeTheme = "globe_theme"
            case autoRoamMinutes = "auto_roam_minutes"
            case totalListenMinutes = "total_listen_minutes"
            case customStations = "custom_stations"
        }
    }

    private struct MockAppPreferencesUpdatePayload: Decodable {
        let theme: String?
        let language: String?
        let biometricLock: Bool?
        let compactMode: Bool?
        let hapticsDisabled: Bool?
        let composerReturnSends: Bool?
        let activeHostId: String?
        let edgeAI: MockEdgeAIPreferencesPayload?
        let updates: MockUpdatePreferencesPayload?
        let worldRadio: MockWorldRadioPreferencesPayload?

        init() {
            self.theme = nil
            self.language = nil
            self.biometricLock = nil
            self.compactMode = nil
            self.hapticsDisabled = nil
            self.composerReturnSends = nil
            self.activeHostId = nil
            self.edgeAI = nil
            self.updates = nil
            self.worldRadio = nil
        }

        enum CodingKeys: String, CodingKey {
            case theme
            case language
            case biometricLock = "biometric_lock"
            case compactMode = "compact_mode"
            case hapticsDisabled = "haptics_disabled"
            case composerReturnSends = "composer_return_sends"
            case activeHostId = "active_host_id"
            case edgeAI = "edge_ai"
            case updates
            case worldRadio = "world_radio"
        }
    }

    private final class MockJSONObjectSchema: Sendable {
        let canonicalKeys: Set<String>
        let nestedObjects: [String: MockJSONObjectSchema]
        let nestedObjectArrays: [String: MockJSONObjectSchema]

        init(
            canonicalKeys: Set<String>,
            nestedObjects: [String: MockJSONObjectSchema] = [:],
            nestedObjectArrays: [String: MockJSONObjectSchema] = [:]
        ) {
            self.canonicalKeys = canonicalKeys
            self.nestedObjects = nestedObjects
            self.nestedObjectArrays = nestedObjectArrays
        }
    }

    private static let setThemePayloadSchema = MockJSONObjectSchema(canonicalKeys: ["theme"])
    private static let setLanguagePayloadSchema = MockJSONObjectSchema(canonicalKeys: ["language"])

    private static let edgeAIPreferencesSchema = MockJSONObjectSchema(
        canonicalKeys: [
            "enabled", "backend", "bridge_url", "max_memory_mb", "min_battery_percent",
            "thermal_guard", "secret_guard_mode", "voice_structure_disabled",
            "hybrid_search_disabled", "decision_triage_disabled",
            "draft_guard_disabled", "emergency_assist_disabled",
        ]
    )

    private static let updatePreferencesSchema = MockJSONObjectSchema(
        canonicalKeys: ["auto_check_disabled", "skipped_version", "last_checked_at_unix", "etag"]
    )

    private static let worldRadioFavoriteSchema = MockJSONObjectSchema(
        canonicalKeys: [
            "station_uuid", "name", "country_code", "city", "lat", "lon",
            "stream_url", "https_ready", "languages", "tags", "bitrate", "codec", "saved_at_ms",
        ]
    )

    private static let worldRadioPreferencesSchema = MockJSONObjectSchema(
        canonicalKeys: [
            "favorites", "explored_countries", "skip_known_languages", "language_filter_mode",
            "whitelist_languages", "globe_theme", "auto_roam_minutes", "total_listen_minutes",
            "custom_stations",
        ],
        nestedObjectArrays: [
            "favorites": worldRadioFavoriteSchema,
            "custom_stations": worldRadioFavoriteSchema,
        ]
    )

    private static let appPreferencesUpdateSchema = MockJSONObjectSchema(
        canonicalKeys: [
            "theme", "language", "biometric_lock", "compact_mode",
            "haptics_disabled", "composer_return_sends", "active_host_id",
            "edge_ai", "updates", "world_radio",
        ],
        nestedObjects: [
            "edge_ai": edgeAIPreferencesSchema,
            "updates": updatePreferencesSchema,
            "world_radio": worldRadioPreferencesSchema,
        ]
    )

    private enum OrderedJSONValue: Sendable {
        case object([(key: String, value: OrderedJSONValue)])
        case array([OrderedJSONValue])
        case leaf(JSONValue)

        var isNull: Bool {
            if case .leaf(.null) = self { return true }
            return false
        }

        func toJSONValue() -> JSONValue {
            switch self {
            case .leaf(let v):
                return v
            case .array(let elems):
                return .array(elems.map { $0.toJSONValue() })
            case .object(let members):
                var dict: [String: JSONValue] = [:]
                dict.reserveCapacity(members.count)
                for (k, v) in members {
                    dict[k] = v.toJSONValue()
                }
                return .object(dict)
            }
        }

        static func fromJSONValue(_ value: JSONValue) -> OrderedJSONValue {
            switch value {
            case .object(let dict):
                let ordered = dict.keys.sorted().map { k in
                    (key: k, value: fromJSONValue(dict[k]!))
                }
                return .object(ordered)
            case .array(let elems):
                return .array(elems.map(fromJSONValue))
            default:
                return .leaf(value)
            }
        }
    }

    private struct OrderedJSONScanner {
        let bytes: [UInt8]
        var index: Int = 0

        mutating func skipWhitespace() {
            while index < bytes.count {
                switch bytes[index] {
                case 0x20, 0x09, 0x0A, 0x0D:
                    index += 1
                default:
                    return
                }
            }
        }

        mutating func parseValue() -> OrderedJSONValue? {
            skipWhitespace()
            guard index < bytes.count else { return nil }
            switch bytes[index] {
            case 0x7B: // '{'
                return parseObject()
            case 0x5B: // '['
                return parseArray()
            case 0x22: // '"'
                guard let str = parseString() else { return nil }
                return .leaf(.string(str))
            default:
                return parsePrimitive()
            }
        }

        mutating func parseObject() -> OrderedJSONValue? {
            index += 1 // '{'
            skipWhitespace()
            var members: [(key: String, value: OrderedJSONValue)] = []
            if index < bytes.count && bytes[index] == 0x7D { // '}'
                index += 1
                return .object(members)
            }
            while index < bytes.count {
                skipWhitespace()
                guard index < bytes.count && bytes[index] == 0x22,
                      let key = parseString()
                else { return nil }
                skipWhitespace()
                guard index < bytes.count && bytes[index] == 0x3A else { return nil } // ':'
                index += 1
                guard let val = parseValue() else { return nil }
                members.append((key: key, value: val))
                skipWhitespace()
                guard index < bytes.count else { return nil }
                if bytes[index] == 0x2C { // ','
                    index += 1
                    continue
                }
                if bytes[index] == 0x7D { // '}'
                    index += 1
                    return .object(members)
                }
                return nil
            }
            return nil
        }

        mutating func parseArray() -> OrderedJSONValue? {
            index += 1 // '['
            skipWhitespace()
            var elems: [OrderedJSONValue] = []
            if index < bytes.count && bytes[index] == 0x5D { // ']'
                index += 1
                return .array(elems)
            }
            while index < bytes.count {
                guard let val = parseValue() else { return nil }
                elems.append(val)
                skipWhitespace()
                guard index < bytes.count else { return nil }
                if bytes[index] == 0x2C { // ','
                    index += 1
                    continue
                }
                if bytes[index] == 0x5D { // ']'
                    index += 1
                    return .array(elems)
                }
                return nil
            }
            return nil
        }

        mutating func parseString() -> String? {
            let start = index
            index += 1 // opening '"'
            var escaped = false
            while index < bytes.count {
                let b = bytes[index]
                index += 1
                if escaped {
                    escaped = false
                    continue
                }
                if b == 0x5C { // '\\'
                    escaped = true
                    continue
                }
                if b == 0x22 { // closing '"'
                    return try? CoreBridgeCodec.decoder.decode(String.self, from: Data(bytes[start..<index]))
                }
            }
            return nil
        }

        mutating func parsePrimitive() -> OrderedJSONValue? {
            let start = index
            while index < bytes.count {
                switch bytes[index] {
                case 0x20, 0x09, 0x0A, 0x0D, 0x2C, 0x5D, 0x7D:
                    break
                default:
                    index += 1
                    continue
                }
                break
            }
            guard index > start,
                  let leaf = try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: Data(bytes[start..<index]))
            else { return nil }
            return .leaf(leaf)
        }
    }

    private static func parseOrderedJSON(_ data: Data) -> OrderedJSONValue? {
        var scanner = OrderedJSONScanner(bytes: [UInt8](data))
        guard let root = scanner.parseValue() else { return nil }
        scanner.skipWhitespace()
        guard scanner.index == scanner.bytes.count else { return nil }
        return root
    }

    /// Walks JSON object members in exact wire order matching Go `encoding/json.Unmarshal`:
    /// - Matches struct keys case-insensitively (`rawKey.lowercased()`).
    /// - Treats JSON `null` as a no-op on already-populated fields (only leaving a field
    ///   absent/zero-value if every occurrence is `null` or omitted).
    /// - Overwrites scalar/array fields in wire order (later non-null key wins) and merges
    ///   nested struct objects recursively in wire order.
    /// - Records every non-null occurrence in `typeCheckProbes` so any wrong-typed occurrence
    ///   (earlier or later) rejects with `INVALID_PAYLOAD` without mutating preferences.
    private static func canonicalizeOrderedObjectForGoParity(
        _ members: [(key: String, value: OrderedJSONValue)],
        schema: MockJSONObjectSchema
    ) -> (primary: [String: JSONValue], typeCheckProbes: [[String: JSONValue]]) {
        var primary: [String: JSONValue] = [:]
        var typeCheckProbes: [[String: JSONValue]] = []

        for (rawKey, rawVal) in members {
            let canonical = rawKey.lowercased()
            guard schema.canonicalKeys.contains(canonical) else { continue }
            if rawVal.isNull {
                // Go `encoding/json.Unmarshal` treats JSON `null` on scalar/struct/slice fields
                // as a no-op when merging duplicate keys (only leaving zero value when never set).
                continue
            }

            if let nestedSchema = schema.nestedObjects[canonical] {
                if case .object(let childMembers) = rawVal {
                    let childRes = canonicalizeOrderedObjectForGoParity(childMembers, schema: nestedSchema)
                    for probe in childRes.typeCheckProbes {
                        typeCheckProbes.append([canonical: .object(probe)])
                    }
                    if case .object(let existing) = primary[canonical] {
                        var merged = existing
                        for (k, v) in childRes.primary {
                            merged[k] = v
                        }
                        primary[canonical] = .object(merged)
                    } else {
                        primary[canonical] = .object(childRes.primary)
                    }
                } else {
                    let jv = rawVal.toJSONValue()
                    typeCheckProbes.append([canonical: jv])
                    primary[canonical] = jv
                }
            } else if let elemSchema = schema.nestedObjectArrays[canonical] {
                if case .array(let elems) = rawVal {
                    var outElems: [JSONValue] = []
                    outElems.reserveCapacity(elems.count)
                    for elem in elems {
                        if case .object(let elemMembers) = elem {
                            let elemRes = canonicalizeOrderedObjectForGoParity(elemMembers, schema: elemSchema)
                            for probe in elemRes.typeCheckProbes {
                                typeCheckProbes.append([canonical: .array([.object(probe)])])
                            }
                            outElems.append(.object(elemRes.primary))
                        } else {
                            outElems.append(elem.toJSONValue())
                        }
                    }
                    let arrVal: JSONValue = .array(outElems)
                    typeCheckProbes.append([canonical: arrVal])
                    primary[canonical] = arrVal
                } else {
                    let jv = rawVal.toJSONValue()
                    typeCheckProbes.append([canonical: jv])
                    primary[canonical] = jv
                }
            } else {
                let jv = rawVal.toJSONValue()
                typeCheckProbes.append([canonical: jv])
                primary[canonical] = jv
            }
        }

        return (primary, typeCheckProbes)
    }

    private static func decodeOrderedMockPayload<T: Decodable>(
        _ payload: OrderedJSONValue?,
        as type: T.Type,
        schema: MockJSONObjectSchema,
        emptyDefault: T
    ) -> T? {
        switch payload {
        case nil, .leaf(.null):
            return emptyDefault
        case .object(let members):
            let (primary, probes) = canonicalizeOrderedObjectForGoParity(members, schema: schema)
            for probe in probes {
                guard (try? JSONValue.object(probe).decode(type)) != nil else {
                    return nil
                }
            }
            return try? JSONValue.object(primary).decode(type)
        default:
            return nil
        }
    }

    private static func normalizeThemePreference(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "light":
            return "light"
        case "dark":
            return "dark"
        default:
            return "system"
        }
    }

    private static func normalizeLanguagePreference(_ raw: String) -> String {
        let norm = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "_", with: "-")
            .lowercased()
        switch norm {
        case "", "system", "auto":
            return "system"
        case "en":
            return "en"
        case "zh":
            return "zh-Hans"
        default:
            if norm.hasPrefix("en-") {
                return "en"
            }
            if norm.hasPrefix("zh-") {
                return "zh-Hans"
            }
            return "system"
        }
    }
}
