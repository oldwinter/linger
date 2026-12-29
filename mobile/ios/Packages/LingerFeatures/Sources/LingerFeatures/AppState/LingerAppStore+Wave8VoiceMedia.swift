import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

// MARK: - Wave 8 LiveKit Voice, QuickTalk, Briefing, World Radio & Pinned Cards Store Extension

internal struct ActiveVoiceWorkspaceLease {
    let sessionId: String
    let lease: WorkspaceLease
    let ownerScope: WorkIdentityScopeKey
}

extension LingerAppStore {
    // MARK: - Live Voice Entry Points

    /// Starts or resumes a LiveKit real-time voice session for `roomId` (or defaults to the
    /// first non-archived room when invoked from the More Hub).
    /// Automatically pauses World Radio / Briefing via `AudioFocusCoordinator`.
    public func startVoiceCall(roomId: String? = nil) async {
        guard let workspace = currentWorkspace else { return }
        await startVoiceCall(roomId: roomId, workspace: workspace)
    }

    func startVoiceCall(roomId: String? = nil, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace,
              core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let resolvedRoomId: String = {
            if let explicit = roomId?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
                return explicit
            }
            if let openId = activeOpenRoomId, !openId.isEmpty {
                return openId
            }
            if let first = roomsScope.rooms.first(where: { !$0.isArchived }) {
                return first.id
            }
            return Wave3DemoFixtures.weeklyRoomId
        }()

        // If already in a minimized call for the same room, simply restore it!
        if voiceController.hasLiveMinimizedCall,
           voiceController.activeContext?.roomId == resolvedRoomId
        {
            voiceController.restoreFromMinimized()
            return
        }

        let generation = hubGeneration
        let context = buildVoiceCallContext(forRoomId: resolvedRoomId)
        let radioWasPlaying = worldRadioController.isPlayingOrBuffering
        voiceController.beginPreparing(context: context)

        if radioWasPlaying {
            showToast(TownL10n.string("ios_w8_voice_radio_paused_notice", language: languagePreference))
        }

        let resp = await dispatchWorkspace(
            type: "voice.prepareSession",
            payload: .object([
                "room_id": .string(resolvedRoomId),
                "purpose": .string("live"),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }

        if resp.ok, let prepared = try? resp.data?.decode(VoicePreparedSessionDTO.self) {
            if !prepared.demo,
               let sid = prepared.sessionId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !sid.isEmpty,
               let voiceLease = WorkspaceLease(scope: workspace.scope, generation: workspace.generation)
            {
                let ownerScope = core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
                retainActiveVoiceWorkspaceLease(sessionId: sid, lease: voiceLease, ownerScope: ownerScope)
            } else {
                clearActiveVoiceWorkspaceLease(for: nil)
            }
            let finalContext = ActiveVoiceCallContext(
                roomId: prepared.roomId.isEmpty ? context.roomId : prepared.roomId,
                roomName: context.roomName,
                agentId: context.agentId,
                agentName: context.agentName,
                agentAvatar: resolveVoiceAvatar(agentId: context.agentId, fallback: context.agentAvatar)
            )
            voiceController.connect(
                session: prepared,
                context: finalContext,
                tlsFingerprint: activeHostProfile?.tlsFingerprint
            )
            return
        }

        if core.demoMode {
            let fallbackDemo = VoicePreparedSessionDTO(
                allowed: true,
                sessionId: "demo_voice_\(resolvedRoomId)",
                roomId: resolvedRoomId,
                purpose: "chat_live",
                generation: 1,
                demo: true
            )
            voiceController.connect(session: fallbackDemo, context: context, tlsFingerprint: nil)
            return
        }

        voiceController.reportPreparationError(
            code: resp.code,
            message: CoreErrorSanitizer.sanitize(resp.message)
        )
    }

    /// Switches back from the full-screen voice call to the room chat while keeping the call live
    /// in `MinimizedVoiceBar` (or ends if not yet connected).
    public func switchVoiceToRoomChat() {
        let targetRoomId = voiceController.activeContext?.roomId
        if voiceController.state.isActiveSession || voiceController.state.isDemo {
            voiceController.minimize()
        } else {
            voiceController.endCall(notifyBackend: false)
        }
        if let targetRoomId, !targetRoomId.isEmpty {
            activeTab = .rooms
            route = .main(.rooms)
            Task { await openRoom(targetRoomId) }
        }
    }

    private func buildVoiceCallContext(forRoomId roomId: String) -> ActiveVoiceCallContext {
        let room = roomsScope.rooms.first(where: { $0.id == roomId })
            ?? roomDetailsById[roomId]?.room
        let roomName = room?.name.isEmpty == false ? room!.name : roomId
        let directPeer = room?.directPeer
        let firstAgentMember = room?.memberPreview.first(where: { $0.kind == "agent" })
            ?? roomDetailsById[roomId]?.room?.memberPreview.first(where: { $0.kind == "agent" })
        let agentId = directPeer?.id ?? firstAgentMember?.id ?? "agent_scout"
        let agentName = directPeer?.displayName.isEmpty == false
            ? directPeer!.displayName
            : (firstAgentMember?.displayName.isEmpty == false ? firstAgentMember!.displayName : roomName)
        let avatar = resolveVoiceAvatar(agentId: agentId, fallback: nil)
        return ActiveVoiceCallContext(
            roomId: roomId,
            roomName: roomName,
            agentId: agentId,
            agentName: agentName,
            agentAvatar: avatar
        )
    }

    private func resolveVoiceAvatar(agentId: String, fallback: ResolvedAvatarDTO?) -> ResolvedAvatarDTO? {
        if let resolved = roomsScope.actorAvatars[agentId]
            ?? opsController.state.actorAvatars[agentId]
            ?? liveScope.actorAvatars[agentId]
            ?? libraryScope.actorAvatars[agentId]
        {
            return resolved
        }
        return fallback
    }

    // MARK: - QuickTalk, Briefing, World Radio & Pinned Cards Entry Points

    public func openQuickTalk(prefill: String = "", defaultRoomId: String = "") {
        syncWave8ControllersWithCurrentScope()
        let fallbackRoom = !defaultRoomId.isEmpty
            ? defaultRoomId
            : (activeOpenRoomId ?? roomsScope.rooms.first(where: { !$0.isArchived })?.id ?? "")
        companionSurfacesController.openQuickTalk(prefill: prefill, defaultRoomId: fallbackRoom)
    }

    public func openBriefing() {
        syncWave8ControllersWithCurrentScope()
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.last != .briefing {
            moreNavigationPath.append(.briefing)
        }
        Task { await companionSurfacesController.loadBriefingLatest(force: false) }
    }

    public func openWorldRadio() {
        syncWave8ControllersWithCurrentScope()
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.last != .worldRadio {
            moreNavigationPath.append(.worldRadio)
        }
        let dark = lastResolvedSystemDark || themePreference == .dark
        Task { await worldRadioController.ensureInitialized(isSystemDark: dark) }
    }

    public func openPinnedCards() {
        syncWave8ControllersWithCurrentScope()
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.last != .pinnedCards {
            moreNavigationPath.append(.pinnedCards)
        }
        Task { await companionSurfacesController.loadPinnedCards(refresh: true) }
    }

    public func openPersonalPulse() {
        syncWave8ControllersWithCurrentScope()
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.last != .personalPulse {
            moreNavigationPath.append(.personalPulse)
        }
        let workspace = currentWorkspace
        Task { await personalPulseController.loadBrief(refresh: false, workspace: workspace) }
    }

    public func openVoiceVocabulary() {
        syncWave8ControllersWithCurrentScope()
        moreSubPage = .settings
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.last != .voiceVocabulary {
            moreNavigationPath.append(.voiceVocabulary)
        }
        let workspace = currentWorkspace
        Task { await voiceVocabularyController.loadSettings(refresh: false, workspace: workspace) }
    }

    /// Pins a chat message directly as a Graphite live card in the Pinned Cards wall (PR #543).
    public func pinMessageAsCard(roomId: String, message: MessageDTO) async {
        guard let workspace = currentWorkspace else { return }
        await pinMessageAsCard(roomId: roomId, message: message, workspace: workspace)
    }

    func pinMessageAsCard(roomId: String, message: MessageDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace,
              core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return }
        syncWave8ControllersWithCurrentScope()
        let generation = hubGeneration
        let roomName = roomsScope.rooms.first(where: { $0.id == roomId })?.name ?? roomId
        let rawText = message.displayText.trimmingCharacters(in: .whitespacesAndNewlines)
        let firstLine = rawText.split(separator: "\n").first.map(String.init) ?? roomName
        let title = String(firstLine.prefix(48)).trimmingCharacters(in: .whitespacesAndNewlines)
        let headline = String(rawText.prefix(160))
        let ok = await companionSurfacesController.createPinnedCard(
            title: title.isEmpty ? roomName : title,
            headline: headline,
            sourceRoomId: roomId,
            sizePreset: .medium,
            desktopPinned: false,
            metrics: [],
            workspace: workspace,
            onWorkspaceChanged: { [weak self] in
                self?.retireWorkspaceIfCurrent(workspace)
            }
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if ok {
            openPinnedCards()
        }
    }

    /// Creates a Commute Briefing tear-off card pre-bound to `roomId` and opens Pinned Cards.
    public func openCommuteCreatorFromMessage(roomId: String, message: MessageDTO) {
        guard let workspace = currentWorkspace else { return }
        openCommuteCreatorFromMessage(roomId: roomId, message: message, workspace: workspace)
    }

    func openCommuteCreatorFromMessage(roomId: String, message: MessageDTO, workspace: WorkspaceLease) {
        guard workspace === currentWorkspace else { return }
        syncWave8ControllersWithCurrentScope()
        commuteCreationTarget = (roomId: roomId, messageId: message.id)
        openPinnedCards()
    }

    public func jumpToRoomFromCompanionSurface(roomId: String, messageId: String? = nil) {
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoom.isEmpty else { return }
        companionSurfacesController.dismissQuickTalk()
        activeTab = .rooms
        route = .main(.rooms)
        let generation = hubGeneration
        Task {
            guard generation == hubGeneration else { return }
            await openRoom(cleanRoom, focusMessageId: messageId)
        }
    }

    public func openRoomsListFromCompanionSurface() {
        companionSurfacesController.dismissQuickTalk()
        moreNavigationPath.removeAll()
        chatNavigationPath.removeAll()
        selectHome(.sessions)
        if activeTab != .rooms || route != .main(.rooms) {
            selectTab(.rooms)
        }
    }

    public func isCurrentlyOnWorldRadioScreen() -> Bool {
        activeTab == .more && moreNavigationPath.last == .worldRadio
    }

    // MARK: - Scope Sync & Atomic Account Isolation

    public func syncWave8ControllersWithCurrentScope() {
        let scopeKey = core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
        companionSurfacesController.syncScope(scopeKey)
        personalPulseController.syncScope(scopeKey)
        voiceVocabularyController.syncScope(scopeKey)
    }

    internal func retainActiveVoiceWorkspaceLease(
        sessionId: String,
        lease: WorkspaceLease,
        ownerScope: WorkIdentityScopeKey
    ) {
        activeVoiceWorkspaceLease?.lease.invalidate()
        activeVoiceWorkspaceLease = ActiveVoiceWorkspaceLease(
            sessionId: sessionId,
            lease: lease,
            ownerScope: ownerScope
        )
    }

    internal func voiceDispatchLease(for sessionId: String) -> WorkspaceLease? {
        if let retained = activeVoiceWorkspaceLease,
           retained.sessionId == sessionId,
           retained.lease.isCurrent
        {
            return retained.lease
        }
        return currentWorkspace
    }

    internal func clearActiveVoiceWorkspaceLease(for sessionId: String?) {
        guard let retained = activeVoiceWorkspaceLease else { return }
        if sessionId == nil || retained.sessionId == sessionId {
            retained.lease.invalidate()
            activeVoiceWorkspaceLease = nil
        }
    }

    /// Returns `true` ONLY when an active live voice call may safely retain its voice-only
    /// workspace lease across a biometric-lock snapshot redaction, post-unlock identity
    /// re-verification on the same host, or same-owner restoration. Any host switch, unpair,
    /// disconnect, expiry, demo toggle, relay re-approval, or account/tenant/actor/workspace
    /// mismatch returns `false` so the active voice lease and call are immediately torn down.
    internal func shouldPreserveActiveVoiceAcrossSnapshot(
        decodedCore: CoreScopeDTO,
        scopeKey: WorkIdentityScopeKey,
        biometricLocked: Bool
    ) -> Bool {
        guard let retained = activeVoiceWorkspaceLease, retained.lease.isCurrent else {
            return false
        }
        let owner = retained.ownerScope
        if decodedCore.demoMode || owner.demoMode {
            return false
        }
        if decodedCore.phase == "disconnected" || decodedCore.phase == "expired" {
            return false
        }
        if !decodedCore.relayPendingCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return false
        }
        guard let ownerHostId = owner.hostId, !ownerHostId.isEmpty,
              let incomingHostId = decodedCore.activeHost?.id.trimmingCharacters(in: .whitespacesAndNewlines),
              !incomingHostId.isEmpty,
              incomingHostId == ownerHostId
        else {
            return false
        }
        if let incomingAcc = scopeKey.accountId, !incomingAcc.isEmpty,
           let ownerAcc = owner.accountId, !ownerAcc.isEmpty,
           incomingAcc != ownerAcc
        {
            return false
        }
        if let incomingTenant = scopeKey.tenantId, !incomingTenant.isEmpty,
           let ownerTenant = owner.tenantId, !ownerTenant.isEmpty,
           incomingTenant != ownerTenant
        {
            return false
        }
        if let incomingActor = scopeKey.actorId, !incomingActor.isEmpty,
           let ownerActor = owner.actorId, !ownerActor.isEmpty,
           incomingActor != ownerActor
        {
            return false
        }
        if let incomingWorkspace = scopeKey.workspaceScope, !incomingWorkspace.isEmpty,
           let ownerWorkspace = owner.workspaceScope, !ownerWorkspace.isEmpty,
           incomingWorkspace != ownerWorkspace
        {
            return false
        }
        if biometricLocked {
            return true
        }
        if decodedCore.workspaceVerified != true,
           (scopeKey.workspaceScope?.isEmpty ?? true)
        {
            return true
        }
        return scopeKey.boundaryKey == owner.boundaryKey
            && (owner.actorId == nil || scopeKey.actorId == owner.actorId)
    }

    public func clearWave8VoiceAndCompanionState(preserveActiveVoiceCall: Bool = false) {
        if !preserveActiveVoiceCall {
            clearActiveVoiceWorkspaceLease(for: nil)
            voiceController.endCall(notifyBackend: false)
            audioFocusCoordinator.reset()
        }
        companionSurfacesController.reset()
        personalPulseController.reset()
        voiceVocabularyController.reset()
        commuteCreationTarget = nil
        debugOpenPinnedCardEditor = false
        _ = worldRadioController.pauseForAudioFocus()
    }

    // MARK: - Wave 8 Debug Launch Configuration

    public func applyWave8DebugLaunchConfiguration() async {
        let dest = launchConfig.wave8Destination
        guard dest != .none else { return }

        syncWave8ControllersWithCurrentScope()
        let isDark = themePreference == .dark || (themePreference == .system && lastResolvedSystemDark)

        switch dest {
        case .none:
            break
        case .voice:
            activeTab = .rooms
            route = .main(.rooms)
            await openRoom(Wave3DemoFixtures.weeklyRoomId)
            await startVoiceCall(roomId: Wave3DemoFixtures.weeklyRoomId)

        case .voiceMinimized:
            activeTab = .rooms
            route = .main(.rooms)
            await startVoiceCall(roomId: Wave3DemoFixtures.weeklyRoomId)
            voiceController.minimize()

        case .quickTalk:
            activeTab = .rooms
            route = .main(.rooms)
            openQuickTalk(
                prefill: TownL10n.string("ios_demo_w8_quicktalk_transcript", language: languagePreference),
                defaultRoomId: Wave3DemoFixtures.weeklyRoomId
            )

        case .quickTalkAnswered:
            activeTab = .rooms
            route = .main(.rooms)
            openQuickTalk(defaultRoomId: Wave3DemoFixtures.weeklyRoomId)
            let sample = TownL10n.string("ios_demo_w8_quicktalk_transcript", language: languagePreference)
            await companionSurfacesController.submitQuickTalkText(sample)

        case .briefing:
            openBriefing()
            await companionSurfacesController.loadBriefingLatest(force: true)

        case .briefingPlaying:
            openBriefing()
            await companionSurfacesController.loadBriefingLatest(force: true)
            await companionSurfacesController.selectBriefingChapter(0, autoPlay: true)

        case .worldRadio:
            openWorldRadio()
            await worldRadioController.ensureInitialized(isSystemDark: isDark)
            worldRadioController.activateDemoPlayback(
                icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: languagePreference)
            )
            if let current = worldRadioController.currentStation,
               !worldRadioController.prefs.isFavorited(current)
            {
                await worldRadioController.toggleFavorite(current)
            }
            worldRadioController.setSleepTimerMinutes(15)

        case .worldRadioAmbient:
            openWorldRadio()
            await worldRadioController.ensureInitialized(isSystemDark: isDark)
            worldRadioController.toggleAmbientLocal()

        case .worldRadioMiniBar:
            await worldRadioController.ensureInitialized(isSystemDark: isDark)
            worldRadioController.activateDemoPlayback(
                icyNowPlaying: Wave8DemoFixtures.demoRadioIcyTitle(language: languagePreference)
            )
            worldRadioController.setSleepTimerMinutes(15)
            await startVoiceCall(roomId: Wave3DemoFixtures.weeklyRoomId)
            voiceController.minimize()
            activeTab = .rooms
            route = .main(.rooms)

        case .pinnedCards:
            openPinnedCards()
            await companionSurfacesController.loadPinnedCards(refresh: true)

        case .pinnedCardEdit:
            openPinnedCards()
            await companionSurfacesController.loadPinnedCards(refresh: true)
            debugOpenPinnedCardEditor = true
        }
    }
}
