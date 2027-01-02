import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerPocketHandoff
import Network
import WidgetKit

// MARK: - Wave 9 Deep Settings, iOS Extensions (APNs / Widgets / Live Activity / Action Button / EdgeBridge / Share) & Lifecycle Parity

public extension LingerAppStore {
    var activeBoundaryKey: String {
        core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive).boundaryKey
    }

    var offlinePreviewEnabled: Bool {
        simulatedOfflineOverride
    }

    func setOfflinePreview(_ enabled: Bool) {
        simulatedOfflineOverride = enabled
        Task {
            _ = await bridge.dispatch(
                type: "lifecycle.setOnline",
                payload: .object(["online": .bool(!enabled)])
            )
        }
    }

    func openSettingsDetail(_ section: SettingsDetailSection) {
        activeTab = .more
        route = .main(.more)
        moreSubPage = .settings
        let target = HelpersNavDestination.settingsDetail(section)
        if moreNavigationPath.last != target {
            moreNavigationPath.append(target)
        }
    }

    func refreshDiskCacheSizeNow() {
        let dirPath = coreDataDirPath.isEmpty ? coreCacheDirPath : coreDataDirPath
        guard !dirPath.isEmpty else { return }
        settingsDepthController.refreshDiskCacheSize(dataDir: URL(fileURLWithPath: dirPath))
    }

    /// Dispatches `host.probeAll` to check reachability and RTT across all saved computers.
    func probeAllHosts() async {
        isBusy = true
        defer { isBusy = false }
        if core.demoMode {
            for host in savedHosts {
                let isRelay = host.mode == "relay" || host.effectivePreferredRoute == RoutePreference.relay
                hostProbes[host.id] = HostProbeDTO(
                    hostId: host.id,
                    reachable: !simulatedOfflineOverride,
                    via: isRelay ? "relay" : "lan",
                    rttMs: host.lastRttMs ?? (isRelay ? 36 : 9)
                )
            }
            showToast(TownL10n.format("ios_w9_settings_probe_all_toast", language: languagePreference, Int64(savedHosts.count)))
            return
        }
        let resp = await bridge.dispatch(type: "host.probeAll")
        if resp.ok, let arr = resp.data?.arrayValue {
            for item in arr {
                if let probe = try? item.decode(HostProbeDTO.self) {
                    hostProbes[probe.hostId] = probe
                }
            }
            showToast(TownL10n.format("ios_w9_settings_probe_all_toast", language: languagePreference, Int64(arr.count)))
        } else {
            for host in savedHosts {
                await probeHost(host)
            }
            showToast(TownL10n.format("ios_w9_settings_probe_all_toast", language: languagePreference, Int64(savedHosts.count)))
        }
    }

    /// Updates a host's Relay endpoint URL via Go `corebridge` `host.updateRelay`.
    func updateHostRelay(_ host: HostProfileDTO, relayUrl: String) async {
        isBusy = true
        defer { isBusy = false }
        let trimmed = relayUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        if let idx = simulatedExtraHosts.firstIndex(where: { $0.id == host.id }) {
            simulatedExtraHosts[idx].relayUrl = trimmed.isEmpty ? nil : trimmed
            if simulatedActiveHostOverride?.id == host.id {
                simulatedActiveHostOverride = simulatedExtraHosts[idx]
            }
            showToast(TownL10n.string("ios_w9_settings_relay_saved_toast", language: languagePreference))
            return
        }
        let resp = await bridge.dispatch(
            type: "host.updateRelay",
            payload: .object([
                "host_id": .string(host.id),
                "relay_url": .string(trimmed),
            ])
        )
        await refreshAllScopes(scopes: ["core", "hosts", "settings"])
        if resp.ok {
            showToast(TownL10n.string("ios_w9_settings_relay_saved_toast", language: languagePreference))
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("settings_action_failed", language: languagePreference), isError: true)
        }
    }

    /// Re-binds account-scoped experimental features & clears Wave 9 settings/extensions caches on host switch.
    func syncWave9WithCurrentScope(purged: Bool) {
        let nextLabs = experimentalFeaturesStore.bind(core: core)
        if nextLabs !== experimentalFeaturesSession {
            experimentalFeaturesSession = nextLabs
        }
        if purged {
            settingsDepthController.resetForScopeChange()
            pendingSharePayload = nil
            widgetSnapshotStore.clearAllSnapshots()
            shareHandoffStore.purgeAll()
            apnsManager.clearDeferredPayload()
            Task {
                await liveActivityController.endActivity()
            }
            WidgetCenter.shared.reloadAllTimelines()
        }
        isolation.recordSettingsDepthScope(activeBoundaryKey)
        refreshWidgetSnapshots(showToast: false)
    }

    // MARK: - Startup Extension Registration (APNs, HostBridge Push, Action Button, Live Activity, Share Intake)

    func configureWave9NativeExtensions() {
        isolation.onPurgeExtensionSnapshots = { [weak self] in
            self?.widgetSnapshotStore.clearAllSnapshots()
            self?.shareHandoffStore.purgeAll()
            WidgetCenter.shared.reloadAllTimelines()
        }

        // 1. Wire APNs manager callbacks (token refresh + silent remote push -> Go corebridge + tap -> active-host-isolated routing)
        apnsManager.configure(
            onTokenReady: { [weak self] canonicalToken in
                guard let self else { return }
                if await self.enforceDeferredBiometricLockAndSync() || self.core.biometricLocked {
                    self.refreshWidgetSnapshots(showToast: false)
                    return
                }
                _ = await self.bridge.dispatch(
                    type: "push.tokenRefreshed",
                    payload: .object([
                        "token": .string(canonicalToken),
                        "transport": .string(PushTransportMode.directAPNs),
                    ])
                )
                await self.settingsDepthController.loadPushState()
            },
            onRemoteMessage: { [weak self] payload in
                guard let self else { return }
                if await self.enforceDeferredBiometricLockAndSync() || self.core.biometricLocked {
                    self.refreshWidgetSnapshots(showToast: false)
                    return
                }
                _ = await self.bridge.dispatch(
                    type: "push.messageReceived",
                    payload: .object([
                        "host_id": .string(payload.hostId ?? ""),
                        "room_id": .string(payload.roomId ?? ""),
                        "decision_id": .string(payload.decisionId ?? ""),
                        "event_id": .string(payload.eventId ?? ""),
                    ])
                )
                await self.refreshAllScopes(scopes: ["core", "rooms", "live"])
                self.refreshWidgetSnapshots(showToast: false)
            },
            onRouteTap: { [weak self] payload in
                self?.handleNotificationRouteTap(payload)
            },
            isQuietNow: { [weak self] in
                self?.settingsDepthController.quietHours.isQuiet() ?? false
            },
            language: languagePreference
        )

        // 2. Replace Wave 1 HostBridge push stubs with live APNs registration callbacks
        if let runtime = bridge as? CoreBridgeRuntime {
            let manager = apnsManager
            runtime.hostRouter.setPushHandlers(
                register: {
                    if let existing = manager.latestCanonicalTokenThreadSafe(), !existing.isEmpty {
                        return .success(existing)
                    }
                    Task { @MainActor in
                        await manager.requestPermissionAndRegister()
                    }
                    return .failure(
                        HostBridgeRouter.HostBridgePushError(
                            code: "APNS_TOKEN_PENDING",
                            message: "APNs device token registration requested; awaiting Apple callback"
                        )
                    )
                },
                configure: { config in
                    let enabled = config["enabled"]?.boolValue ?? false
                    if enabled {
                        Task { @MainActor in
                            await manager.requestPermissionAndRegister()
                        }
                    }
                    return true
                }
            )
        }

        // 3. Wire iPhone Action Button, Siri & Shortcuts AppIntents router
        LingerAppIntentRouter.shared.configure { [weak self] action in
            guard let self else { return .requiresPairing }
            return await self.performShortcutAction(action)
        }

        // 4. Wire LingerPocketHandoff TalkToMacIntentRegistry for Lock Screen Intercom
        let activeHostId = activeHostProfile?.id ?? "default"
        Task { [weak self] in
            await TalkToMacIntentRegistry.shared.configure(
                controller: nil,
                defaultHostID: activeHostId,
                onOpenForegroundTalkURL: { [weak self] url in
                    await MainActor.run {
                        self?.handleIncomingURL(url)
                    }
                }
            )
        }

        // 5. Observe Live Activity push-to-start tokens
        liveActivityController.startObservingTokens()

        // 6. Start lightweight network reachability monitor for lifecycle.setOnline
        startNetworkPathMonitoring()

        // 7. Drain any pending Share Extension payloads from App Group container
        drainPendingShareHandoffIfUnlocked()
    }

    func startNetworkPathMonitoring() {
        guard networkPathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let isOnline = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self, !self.simulatedOfflineOverride else { return }
                _ = await self.bridge.dispatch(
                    type: "lifecycle.setOnline",
                    payload: .object(["online": .bool(isOnline)])
                )
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.oldwinter.lingerx.ios.netpath", qos: .utility))
        networkPathMonitor = monitor
    }

    // MARK: - APNs Permission, Test Alert & Active-Host-Isolated Routing

    func requestAPNsPermission() async {
        _ = await apnsManager.requestPermissionAndRegister()
        await settingsDepthController.loadPushState()
    }

    func sendLocalTestNotification() async {
        let sent = await apnsManager.scheduleLocalTestAlert(
            hostId: activeHostProfile?.id,
            language: languagePreference
        )
        if sent {
            showToast(TownL10n.string("ios_w9_settings_apns_test_sent", language: languagePreference))
        }
    }

    func handleNotificationRouteTap(_ payload: NotificationRoutePayload) {
        _ = enforceDeferredBiometricLockIfNeeded()
        let resolution = NotificationRouteResolver.resolve(
            payload: payload,
            coreReady: route != .connect || core.isConnected || core.demoMode,
            biometricLocked: lockController.isLocked || core.biometricLocked,
            activeHost: activeHostProfile,
            activeRelayHostId: core.relayHost,
            isDemoMode: core.demoMode
        )

        switch resolution {
        case .deferredUntilReady(let pending), .deferredUntilUnlock(let pending):
            apnsManager.stashDeferredPayload(pending)

        case .crossHostBlocked(let targetHostId, _):
            showToast(
                TownL10n.format("ios_w9_settings_apns_cross_host_blocked", language: languagePreference, targetHostId),
                isError: true
            )

        case .route(let target):
            Task {
                _ = await bridge.dispatch(
                    type: "push.notificationOpened",
                    payload: .object([
                        "room_id": .string(payload.roomId ?? ""),
                        "decision_id": .string(payload.decisionId ?? ""),
                        "event_id": .string(payload.eventId ?? ""),
                    ])
                )
            }
            switch target {
            case .room(let roomId, let focusMessageId):
                selectTab(.rooms)
                Task { await openRoom(roomId, focusMessageId: focusMessageId) }
            case .decision(_, let roomId, let focusMessageId):
                if let roomId, !roomId.isEmpty {
                    selectTab(.rooms)
                    Task { await openRoom(roomId, focusMessageId: focusMessageId) }
                } else {
                    selectTab(.live)
                }
            case .voice(let roomId):
                Task { await startVoiceCall(roomId: roomId) }
            case .deepLink(let uri):
                handleIncomingDeepLink(uri)
            }

        case .ignored:
            break
        }
    }

    func flushDeferredNotificationIfReady() {
        _ = enforceDeferredBiometricLockIfNeeded()
        guard !lockController.isLocked, !core.biometricLocked else { return }
        guard let pending = apnsManager.consumeDeferredPayload() else { return }
        handleNotificationRouteTap(pending)
    }

    // MARK: - Action Button & Shortcuts Routing (Security Gated)

    @discardableResult
    func performShortcutAction(_ action: LingerShortcutAction) async -> LingerShortcutOutcome {
        _ = await enforceDeferredBiometricLockAndSync()
        if lockController.isLocked || core.biometricLocked {
            handleIncomingDeepLink(action.deepLinkURI)
            return .lockedDeferred
        }

        let pairedOrDemo = core.demoMode || core.isConnected || activeHostProfile != nil
        guard pairedOrDemo else {
            openConnect(returnTo: route)
            return .requiresPairing
        }

        switch action {
        case .quickTalk:
            openQuickTalk()
        case .approvals:
            selectTab(.live)
            liveSubTab = .overview
        case .liveVoice:
            await startVoiceCall()
        }
        return .opened
    }

    // MARK: - Live Activity & WidgetKit Snapshots

    func currentLiveActivityContentState() -> PocketHandoffContentState {
        let activeRuns = liveScope.activeRuns.count
        let pending = totalPendingCount
        let topDecision = viewerLiveScope.pendingDecisions.first
        let topRoomId = topDecision?.roomId ?? liveScope.activeRuns.first?.roomId ?? Wave3DemoFixtures.weeklyRoomId
        let hostId = activeHostProfile?.id ?? "host_studio_mac"
        let firstRun = liveScope.activeRuns.first
        let firstRunLabel = firstRun?.visibilityTitle ?? firstRun?.agent.displayName
        let agentLabel = topDecision?.roomName ?? firstRunLabel ?? "LingerX"
        let state: StudioAgentState = pending > 0 ? .needsYou : (activeRuns > 0 ? .working : .idle)
        let riskTier: PocketRiskTier = {
            guard let kind = topDecision?.card.kind.lowercased() else { return .none }
            if kind.contains("connector") || kind.contains("runtime") || kind.contains("terminal") {
                return .high
            }
            return .low
        }()
        return PocketHandoffContentState(
            activeCount: max(activeRuns, core.demoMode ? 1 : 0),
            primaryAgentLabel: agentLabel,
            primaryAvatarKey: "avatar_note_01",
            state: state,
            progressCurrent: activeRuns > 0 ? 2 : 0,
            progressTotal: activeRuns > 0 ? 3 : 0,
            needsYouCount: pending,
            riskTier: riskTier,
            handle: PocketHandoffHandle(
                hostId: hostId,
                roomId: topRoomId,
                eventId: topDecision?.card.decisionId ?? "live_preview",
                decisionId: topDecision?.card.decisionId
            )
        )
    }

    func syncLiveActivityGrantNow() async {
        _ = await liveActivityController.syncPushToStartGrant(
            explicitToken: nil,
            demoFallback: core.demoMode
        )
    }

    func clearLiveActivityGrantNow() async {
        _ = await liveActivityController.revokeAllGrantsAndEnd()
    }

    func toggleLiveActivityPreview() async {
        if liveActivityController.isActivityActive {
            await liveActivityController.endActivity()
        } else {
            await liveActivityController.startOrUpdate(
                hostId: activeHostProfile?.id ?? "host_studio_mac",
                hostName: activeHostProfile?.name ?? "Studio Mac",
                state: currentLiveActivityContentState()
            )
        }
    }

    func buildWorkspaceWidgetSnapshot() -> WidgetWorkspaceSnapshot {
        let topDecision = viewerLiveScope.pendingDecisions.first
        let tasks: [WidgetWorkspaceTaskItem] = liveScope.activeRuns.prefix(3).map { run in
            let titleCandidate = run.visibilityTitle ?? (run.agent.displayName.isEmpty ? run.roomId : run.agent.displayName)
            return WidgetWorkspaceTaskItem(
                id: run.runId,
                title: WidgetWorkspaceSnapshot.sanitizeLabel(titleCandidate),
                statusLabel: WidgetWorkspaceSnapshot.sanitizeLabel(run.status),
                deepLinkURI: "lingerx://room/\(run.roomId)"
            )
        }
        return WidgetWorkspaceSnapshot(
            hostId: activeHostProfile?.id,
            hostName: activeHostProfile.map { WidgetWorkspaceSnapshot.sanitizeLabel($0.name) },
            pendingCount: totalPendingCount,
            activeRunCount: liveScope.activeRuns.count,
            blockedTerminalCount: core.blockedTerminalCount,
            topPendingTitle: topDecision.map { WidgetWorkspaceSnapshot.sanitizeLabel($0.card.title) },
            topPendingDeepLink: topDecision.map { "lingerx://room/\($0.roomId)" } ?? "lingerx://approval",
            activeTasks: tasks
        )
    }

    func buildPinnedWidgetSnapshot() -> PinnedCardWidgetSnapshot {
        let items = companionSurfacesController.pinnedItems
        let cards: [PinnedCardWidgetItem] = items.prefix(4).map { item in
            let metrics = item.summary.metrics.prefix(2).map { metric in
                PinnedCardWidgetMetric(
                    label: metric.label,
                    value: metric.value,
                    tone: PinnedCardMetricTone(rawValue: metric.tone.lowercased()) ?? .neutral
                )
            }
            let headline = item.summary.headline.isEmpty ? item.plainFallback : item.summary.headline
            return PinnedCardWidgetItem(
                id: item.id,
                title: item.title,
                headline: headline.isEmpty ? nil : headline,
                metrics: metrics.isEmpty ? nil : metrics,
                sizePreset: item.sizePreset.isEmpty ? "medium" : item.sizePreset,
                desktopPinned: item.desktopPinned,
                updatedLabel: item.updatedAt.isEmpty ? nil : String(item.updatedAt.prefix(16)),
                deepLinkURI: "lingerx://widget/\(item.id)",
                roomLinkURI: item.sourceRoomId.isEmpty ? nil : "lingerx://room/\(item.sourceRoomId)"
            )
        }
        return PinnedCardWidgetSnapshot(
            schemaVersion: 1,
            hostID: activeHostProfile?.id,
            hostName: activeHostProfile?.name,
            generatedAt: ISO8601DateFormatter().string(from: Date()),
            totalCount: items.count,
            desktopCount: items.filter(\.desktopPinned).count,
            cards: cards
        )
    }

    func refreshWidgetSnapshots(showToast shouldToast: Bool) {
        guard !lockController.isLocked, !core.biometricLocked else {
            widgetSnapshotStore.clearAllSnapshots()
            WidgetCenter.shared.reloadAllTimelines()
            return
        }
        let workspaceSnap = buildWorkspaceWidgetSnapshot()
        let pinnedSnap = buildPinnedWidgetSnapshot()
        try? widgetSnapshotStore.writeWorkspaceSnapshot(workspaceSnap)
        try? widgetSnapshotStore.writePinnedCardsSnapshot(pinnedSnap)
        WidgetCenter.shared.reloadAllTimelines()
        if shouldToast {
            showToast(
                TownL10n.format("ios_w9_ext_widgets_synced_toast", language: languagePreference, Int64(pinnedSnap.cards.count))
            )
        }
    }

    // MARK: - LingerEdgeBridge Loopback Toggle

    func toggleLocalEdgeBridge() async {
        if edgeBridgeController.isRunning {
            edgeBridgeController.stop()
        } else {
            _ = await edgeBridgeController.start()
        }
    }

    // MARK: - Share & App Group Handoff Intake

    func handleIncomingShareDeepLink(_ rawURI: String) {
        _ = enforceDeferredBiometricLockIfNeeded()
        guard let payload = try? ShareHandoffValidator.parseShareURL(rawURI) else { return }
        _ = try? shareHandoffStore.enqueue(payload)
        guard !lockController.isLocked, !core.biometricLocked else {
            pendingSharePayload = nil
            return
        }
        pendingSharePayload = payload
    }

    func drainPendingShareHandoffIfUnlocked() {
        _ = enforceDeferredBiometricLockIfNeeded()
        guard !lockController.isLocked, !core.biometricLocked, pendingSharePayload == nil else { return }
        if let first = shareHandoffStore.pendingPayloads().first {
            pendingSharePayload = first
        }
    }

    func simulateIncomingShareHandoff() {
        let sample = ShareHandoffPayload(
            title: "LingerX iOS Release Notes",
            text: "Summary checklist for Wave 9 native extensions and settings parity.",
            sharedURL: "https://github.com/oldwinter/linger",
            files: [SharedAttachmentRef(filename: "release-checklist.md", mimeType: "text/markdown", byteSize: 4280)],
            preferredTarget: .chat
        )
        if let validated = try? shareHandoffStore.enqueue(sample) {
            pendingSharePayload = validated
        }
    }

    func importSharePayloadToChat(_ payload: ShareHandoffPayload) {
        shareHandoffStore.consume(id: payload.id)
        pendingSharePayload = nil
        let targetRoom = activeOpenRoomId
            ?? roomsScope.rooms.first?.id
            ?? Wave3DemoFixtures.weeklyRoomId
        let draft = payload.formattedMarkdown
        selectTab(.rooms)
        Task {
            await openRoom(targetRoom)
            let key = draftKey(target: "room", roomId: targetRoom, hostId: activeHostProfile?.id ?? "")
            isolation.scopedDrafts.edit(key: key, text: draft)
            draftRevision &+= 1
            showToast(TownL10n.string("ios_w9_ext_share_saved_toast", language: languagePreference))
        }
    }

    func importSharePayloadToLibrary(_ payload: ShareHandoffPayload) {
        shareHandoffStore.consume(id: payload.id)
        pendingSharePayload = nil
        let title = payload.title?.isEmpty == false ? payload.title! : "Shared Note"
        let body = payload.formattedMarkdown
        openLibraryTab(.docs)
        Task {
            if let doc = await docsController.createDocument(title: title, initialContent: body) {
                openDocumentReader(docId: doc.id, title: doc.title, fromLibraryStack: true)
            }
            showToast(TownL10n.string("ios_w9_ext_share_saved_toast", language: languagePreference))
        }
    }

    func discardSharePayload(_ payload: ShareHandoffPayload) {
        shareHandoffStore.consume(id: payload.id)
        pendingSharePayload = nil
    }

    // MARK: - Debug Launch Routing (Wave 9)

    func applyWave9DebugLaunchConfiguration() async {
        #if DEBUG
        switch launchConfig.wave9Destination {
        case .none:
            break
        case .moreSettingsSearch(let query):
            activeTab = .more
            route = .main(.more)
            moreSubPage = .settings
            settingsSearchQuery = query
        case .settingsDetail(let section):
            openSettingsDetail(section)
            switch section {
            case .companion: await settingsDepthController.loadCompanionStatus()
            case .rules: await settingsDepthController.loadRules()
            case .profile: await settingsDepthController.loadProfile()
            case .integrations: await settingsDepthController.loadIntegrations()
            case .edgeAI: await settingsDepthController.loadEdge()
            case .privacyRouter: await settingsDepthController.loadPrivacyOverview()
            case .pushNotifications: await settingsDepthController.loadPushState()
            case .labs: break
            case .iosExtensions:
                await settingsDepthController.loadPushState()
                await companionSurfacesController.loadPinnedCards(refresh: false)
                refreshWidgetSnapshots(showToast: false)
            }
        case .settingsLicenses:
            activeTab = .more
            route = .main(.more)
            moreSubPage = .settings
            showLicensesSheet = true
        case .settingsShareIntake:
            activeTab = .more
            route = .main(.more)
            moreSubPage = .settings
            simulateIncomingShareHandoff()
        }
        #endif
    }
}
