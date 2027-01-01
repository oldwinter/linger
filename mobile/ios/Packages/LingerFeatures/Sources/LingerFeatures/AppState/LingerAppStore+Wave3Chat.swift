import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

extension LingerAppStore {
    /// Currently open room in the chat navigation stack or split-view detail column.
    public var activeOpenRoomId: String? {
        chatNavigationPath.last?.roomID
    }

    // MARK: - Demo Scope Enrichment

    internal func enrichedRoomsScope(_ raw: RoomsScopeDTO) -> RoomsScopeDTO {
        guard core.demoMode else { return raw }
        var copy = raw
        if !copy.rooms.contains(where: { $0.id == Wave4DemoFixtures.galleryRoomId }) {
            let gallery = Wave4DemoFixtures.makeGalleryRoomItem(language: languagePreference)
            copy.rooms.insert(gallery, at: 0)
        }
        if !copy.rooms.contains(where: { $0.id == Wave3DemoFixtures.weeklyRoomId }) {
            let weekly = Wave3DemoFixtures.makeWeeklyRoomItem(language: languagePreference)
            copy.rooms.insert(weekly, at: 0)
        }
        for extra in demoExtraRooms where !copy.rooms.contains(where: { $0.id == extra.id }) {
            copy.rooms.insert(extra, at: 0)
        }
        // Surface the Weekly Report outbound draft as the top Pending confirmation item unless already decided.
        if demoResolvedDecisionCards[Wave4DemoFixtures.weeklyDraftDecisionId] == nil,
           !copy.pendingDecisions.contains(where: { $0.card.decisionId == Wave4DemoFixtures.weeklyDraftDecisionId })
        {
            copy.pendingDecisions.insert(Wave4DemoFixtures.makeWeeklyPendingDecision(language: languagePreference), at: 0)
        }
        copy.pendingDecisions.removeAll { demoResolvedDecisionCards[$0.card.decisionId] != nil }
        return copy
    }

    internal func enrichedLiveScope(_ raw: LiveScopeDTO) -> LiveScopeDTO {
        enrichWave5LiveScope(raw)
    }

    internal func enrichedLibraryScope(_ raw: LibraryScopeDTO) -> LibraryScopeDTO {
        guard core.demoMode else { return raw }
        var copy = raw
        if copy.skillManifests.isEmpty {
            copy.skillManifests = Wave3DemoFixtures.defaultSkills(language: languagePreference)
        }
        if copy.documents.isEmpty {
            copy.documents = Wave7DemoFixtures.demoDocsTree(
                view: .my,
                roomId: "",
                language: languagePreference
            ).documents
        }
        return copy
    }

    internal func clearWave3TransientChatState() {
        for task in demoStreamTasksByRoom.values {
            task.cancel()
        }
        demoStreamTasksByRoom.removeAll()
        // Explicit resets can leave isolation.activeScope nil until the next snapshot.
        // The outgoing host's room, run and avatar data must not remain visible in between.
        roomsScope = RoomsScopeDTO()
        liveScope = LiveScopeDTO()
        libraryScope = LibraryScopeDTO()
        chatNavigationPath.removeAll()
        returnToBotTasks = nil
        hubGeneration &+= 1
        dismissToast()
        homeTab = .feed
        closedSessions.removeAll()
        draftReplies.removeAll()
        inlineQuotesByRoom.removeAll()
        retractedNoticesByRoom.removeAll()
        retractedMessageIdsByRoom.removeAll()
        targetComputers.removeAll()
        targetComputersLoaded = false
        targetComputerByRoom.removeAll()
        targetComputerErrorByRoom.removeAll()
        targetComputerNoticeDismissedByRoom.removeAll()
        newSessionActorID = nil
        roomsInitialSearchQuery = ""
        showRoomCreateSheet = false
        showRoomOrganizeSheet = false
        isLoadingEarlierByRoom.removeAll()
        roomDetailsById.removeAll()
        roomInspectById.removeAll()
        pinnedMessageIdsByRoom.removeAll()
        mutedRoomIds.removeAll()
        invalidateWorkspace()
        if core.demoMode { workspaceLease = core.makeWorkspace() }
        streamingMessageByRoom.removeAll()
        demoExtraRooms.removeAll()
        demoLocalSentMessagesByRoom.removeAll()
        demoWeeklyLoadedEarlier = false
        demoResolvedDecisionCards.removeAll()
        outboundDeliveryTracker.reset()
        closeMailCanvas()
        focusCoordinator.reset()
        clearWave5LiveOpsState()
        clearWave6WorkAndHelpersState()
        clearWave7LibrarySearchTerminalsState()
        draftRevision &+= 1
    }

    internal func applyWave3DebugLaunchConfiguration() async {
        #if DEBUG
        if let seedDraft = launchConfig.initialDraft, !seedDraft.isEmpty {
            switch launchConfig.wave3Destination {
            case .chat(let rid, _), .chatLightbox(let rid), .chatActions(let rid, _),
                 .chatRoutine(let rid, _), .chatInspector(let rid), .chatScrolledUp(let rid):
                updateDraft(roomId: rid, text: seedDraft)
            default:
                updateDraft(roomId: Wave3DemoFixtures.weeklyRoomId, text: seedDraft)
            }
        }
        switch launchConfig.wave3Destination {
        case .none:
            break
        case .botProfile(let id):
            guard core.demoMode else { return }
            route = .main(.rooms)
            activeTab = .rooms
            homeTab = .bots
            chatNavigationPath = [.profile(id)]
        case .roomsSearch(let q):
            homeTab = .sessions
            route = .main(.rooms)
            activeTab = .rooms
            roomsSearchOpen = true
            roomsInitialSearchQuery = q
        case .roomsCreate:
            route = .main(.rooms)
            activeTab = .rooms
            showRoomCreateSheet = true
        case .roomsOrganize:
            homeTab = .sessions
            route = .main(.rooms)
            activeTab = .rooms
            showRoomOrganizeSheet = true
        case .chat(let roomId, let focusMessageId):
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(roomId, focusMessageId: focusMessageId)
        case .chatLightbox(let roomId):
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(roomId)
            debugOpenLightboxOnLaunch = true
        case .chatActions(let roomId, let messageId):
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(roomId, focusMessageId: messageId)
            debugActionsMessageId = messageId
        case .chatRoutine(let roomId, let messageId):
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(roomId, focusMessageId: messageId)
            debugRoutineMessageId = messageId
        case .chatInspector(let roomId):
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(roomId)
            await loadRoomInspector(roomId: roomId)
            debugOpenInspectorOnLaunch = true
        case .chatScrolledUp(let roomId):
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(roomId)
            debugScrollUpOnLaunch = true
        }
        #endif
    }

    // MARK: - Scoped Drafts & Pending Attachments (Device/Account/Tenant/Room Isolated)

    public func draftStorageKey(for roomId: String) -> String {
        let owner = core.modeAccount() ?? (core.demoMode ? "demo" : "local")
        let target = core.draftTarget(owner: owner)
        let hostId = activeHostProfile?.id ?? (core.demoMode ? "host_studio_mac" : "")
        return draftKey(target: target, roomId: roomId, hostId: hostId)
    }

    public func draftText(for roomId: String) -> String {
        _ = draftRevision
        guard currentWorkspace != nil else { return "" }
        return isolation.scopedDrafts.open(key: draftStorageKey(for: roomId))
    }

    public func updateDraft(roomId: String, text: String) {
        guard let workspace = currentWorkspace else { return }
        updateDraft(roomId: roomId, text: text, workspace: workspace)
    }

    func updateDraft(roomId: String, text: String, workspace: WorkspaceLease) {
        guard workspace === currentWorkspace else { return }
        let withdrawnIds = retractedMessageIdsByRoom[roomId] ?? []
        let reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft: text,
            replyTarget: draftReplies[roomId],
            inlineQuotes: inlineQuotesByRoom[roomId] ?? [],
            withdrawnIds: withdrawnIds
        )
        let effectiveText = reconciled.nextDraft
        let activeQuotes = RetractedQuoteGuard.filterActiveInlineQuotes(body: effectiveText, quotes: reconciled.nextInlineQuotes)
        if activeQuotes.isEmpty {
            inlineQuotesByRoom.removeValue(forKey: roomId)
        } else {
            inlineQuotesByRoom[roomId] = activeQuotes
        }
        if reconciled.replyCleared {
            draftReplies.removeValue(forKey: roomId)
        }
        let activeReplyId = reconciled.nextReplyTarget?.id ?? ""
        let key = draftStorageKey(for: roomId)
        isolation.scopedDrafts.edit(key: key, text: effectiveText)
        persistRoomQuoteMeta(
            roomId: roomId,
            replyTarget: reconciled.nextReplyTarget,
            inlineQuotes: activeQuotes
        )
        draftRevision &+= 1
        let encodedQuotes: [JSONValue] = activeQuotes.map { q in
            var obj: [String: JSONValue] = [
                "message_id": .string(q.messageId),
                "text": .string(q.text),
            ]
            if !q.sourceText.isEmpty {
                obj["source_text"] = .string(q.sourceText)
            }
            return .object(obj)
        }
        Task {
            guard workspace === currentWorkspace else { return }
            _ = await dispatchWorkspace(
                type: "rooms.setDraft",
                payload: .object([
                    "room_id": .string(roomId),
                    "text": .string(effectiveText),
                    "reply_to_id": .string(activeReplyId),
                    "inline_quotes": .array(encodedQuotes),
                ]),
                workspace: workspace
            )
        }
    }

    private func attachmentStorageKey(for roomId: String) -> String {
        guard let scope = attachmentWorkspace?.scope else { return draftStorageKey(for: roomId) }
        return draftKey(target: localKey("workspace", scope), roomId: roomId, hostId: core.activeHost?.id ?? "")
    }

    public func pendingUploads(for roomId: String) -> [ComposerUploadItem] {
        _ = draftRevision
        guard attachmentWorkspace != nil else { return [] }
        if let inMem = uploadsByRoom[roomId] {
            return inMem
        }
        var restored = isolation.scopedDrafts.openAttachments(key: attachmentStorageKey(for: roomId))
        // A persisted in-flight upload has no live completion in this workspace.
        for i in restored.indices where restored[i].status == .uploading { restored[i].status = .failed }
        if !restored.isEmpty {
            uploadsByRoom[roomId] = restored
        }
        return restored
    }

    private func persistUploads(roomId: String, items: [ComposerUploadItem]) {
        guard attachmentWorkspace != nil else { return }
        if items.isEmpty {
            uploadsByRoom.removeValue(forKey: roomId)
        } else {
            uploadsByRoom[roomId] = items
        }
        isolation.scopedDrafts.setAttachments(key: attachmentStorageKey(for: roomId), attachments: items)
        draftRevision &+= 1
    }

    // MARK: - Room Navigation, Focus Anchors & History Pagination

    public func openRoom(_ roomId: String, focusMessageId: String? = nil,
                         botID: String? = nil, replacing: Bool = false) async {
        let generation = hubGeneration
        guard !roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        if let botID { closedSessions[botID]?.remove(roomId) }
        if activeOpenRoomId != roomId {
            if replacing && activeOpenRoomId != nil { chatNavigationPath.removeLast() }
            chatNavigationPath.append(.chat(roomId, bot: botID))
        }
        if let focusMessageId, !focusMessageId.isEmpty {
            _ = focusCoordinator.requestFocus(roomId: roomId, messageId: focusMessageId)
        }
        hydratePersistedRoomQuoteMetaIfNeeded(roomId: roomId)
        if let activeWorkspace = currentWorkspace {
            Task { await refreshTargetComputers(workspace: activeWorkspace) }
        }
        let loadError = await refreshRoomDetail(roomId: roomId, loadFromServer: true)
        guard generation == hubGeneration, activeOpenRoomId == roomId else { return }
        if let focusMessageId, !focusMessageId.isEmpty,
           !roomDetail(for: roomId).messages.contains(where: { $0.id == focusMessageId }) {
            let pageLoaded = await ensureSourceMessageLoaded(roomId: roomId, messageId: focusMessageId, pageLoaded: true)
            guard generation == hubGeneration, activeOpenRoomId == roomId else { return }
            if pageLoaded, focusCoordinator.activeRequest?.messageId == focusMessageId,
               !roomDetail(for: roomId).messages.contains(where: { $0.id == focusMessageId }) {
                showToast(loadError ?? TownL10n.string("graphite_missing", language: languagePreference),
                          isError: loadError != nil)
            }
        }
        guard generation == hubGeneration else { return }
        await refreshPinnedMessages(roomId: roomId)
    }

    public func requestMessageFocus(roomId: String, messageId: String) {
        _ = focusCoordinator.requestFocus(roomId: roomId, messageId: messageId)
    }

    public func popCurrentRoom() {
        if !chatNavigationPath.isEmpty {
            chatNavigationPath.removeLast()
        }
    }

    public func roomDetail(for roomId: String) -> RoomDetailScopeDTO {
        if let existing = roomDetailsById[roomId] {
            return existing
        }
        if core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId {
            var built = Wave3DemoFixtures.makeWeeklyRoomDetail(
                language: languagePreference,
                isDark: themePreference.isDark(systemColorScheme: lastResolvedSystemDark ? .dark : .light),
                actorAvatars: roomsScope.actorAvatars,
                includeEarlier: demoWeeklyLoadedEarlier
            )
            var extraWave4 = Wave4DemoFixtures.makeWeeklyExtraMessages(language: languagePreference)
            for idx in extraWave4.indices {
                if let cid = extraWave4[idx].card?.decisionId, let resolved = demoResolvedDecisionCards[cid] {
                    extraWave4[idx].card = resolved
                }
            }
            built.messages.append(contentsOf: extraWave4)
            return built
        }
        if core.demoMode && roomId == Wave4DemoFixtures.galleryRoomId {
            var built = Wave4DemoFixtures.makeGalleryRoomDetail(
                language: languagePreference,
                actorAvatars: roomsScope.actorAvatars
            )
            for idx in built.messages.indices {
                if let cid = built.messages[idx].card?.decisionId, let resolved = demoResolvedDecisionCards[cid] {
                    built.messages[idx].card = resolved
                }
            }
            return built
        }
        let fallbackRoom = roomsScope.rooms.first { $0.id == roomId }
        return RoomDetailScopeDTO(
            roomId: roomId,
            room: fallbackRoom,
            messages: demoLocalSentMessagesByRoom[roomId] ?? [],
            hasMore: false,
            draft: draftText(for: roomId),
            actorAvatars: roomsScope.actorAvatars
        )
    }

    @discardableResult
    public func refreshRoomDetail(roomId: String, loadFromServer: Bool = false) async -> String? {
        guard let workspace = currentWorkspace else { return nil }
        let generation = hubGeneration
        let epoch = workspaceEpoch
        let sequence = nextRoomRefreshSequence(for: roomId)
        func isCurrentRead() -> Bool {
            isCurrentRoomRefresh(
                roomId: roomId,
                generation: generation,
                epoch: epoch,
                sequence: sequence,
                workspace: workspace
            )
        }
        if core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId {
            guard isCurrentRead() else { return nil }
            var detail = Wave3DemoFixtures.makeWeeklyRoomDetail(
                language: languagePreference,
                isDark: themePreference.isDark(systemColorScheme: lastResolvedSystemDark ? .dark : .light),
                actorAvatars: roomsScope.actorAvatars,
                includeEarlier: demoWeeklyLoadedEarlier
            )
            var extraWave4 = Wave4DemoFixtures.makeWeeklyExtraMessages(language: languagePreference)
            for idx in extraWave4.indices {
                if let cid = extraWave4[idx].card?.decisionId, let resolved = demoResolvedDecisionCards[cid] {
                    extraWave4[idx].card = resolved
                }
            }
            detail.messages.append(contentsOf: extraWave4)
            if let extra = demoLocalSentMessagesByRoom[roomId], !extra.isEmpty {
                let existingIds = Set(detail.messages.map(\.id))
                detail.messages.append(contentsOf: extra.filter { !existingIds.contains($0.id) })
            }
            if let existing = roomDetailsById[roomId] {
                // Preserve optimistic reactions toggled locally in synthetic demo room.
                let reactionsById = Dictionary(uniqueKeysWithValues: existing.messages.map { ($0.id, $0.reactions) })
                for idx in detail.messages.indices {
                    if let saved = reactionsById[detail.messages[idx].id], !saved.isEmpty {
                        detail.messages[idx].reactions = saved
                    }
                }
            }
            guard isCurrentRead() else { return nil }
            roomDetailsById[roomId] = detail
            isolation.cacheRoomMessages(detail.messages.map(\.id), roomId: roomId)
            return nil
        }

        if core.demoMode && roomId == Wave4DemoFixtures.galleryRoomId {
            guard isCurrentRead() else { return nil }
            var detail = Wave4DemoFixtures.makeGalleryRoomDetail(
                language: languagePreference,
                actorAvatars: roomsScope.actorAvatars
            )
            for idx in detail.messages.indices {
                if let cid = detail.messages[idx].card?.decisionId, let resolved = demoResolvedDecisionCards[cid] {
                    detail.messages[idx].card = resolved
                }
            }
            guard isCurrentRead() else { return nil }
            roomDetailsById[roomId] = detail
            isolation.cacheRoomMessages(detail.messages.map(\.id), roomId: roomId)
            return nil
        }

        var loadError: String?
        // A cold offline workspace has a scoped cache but no Go API client.
        // Load its SQLite messages before reading the in-memory room snapshot.
        let offlineCache = workspace.scope != nil && core.workspaceVerified == false
            && core.identity == nil && !core.online && core.phase == "reconnecting"
        if loadFromServer && (workspace.scope == nil || canUseWorkspaceNetwork || offlineCache) {
            let response = await dispatchWorkspace(
                type: "rooms.loadMessages",
                payload: .object(["room_id": .string(roomId), "older": .bool(false)]),
                workspace: workspace
            )
            guard isCurrentRead(), !Task.isCancelled else { return nil }
            if !response.ok {
                loadError = CoreErrorSanitizer.sanitize(response.message)
                    ?? TownL10n.string("chat_actions_action_failed", language: languagePreference)
            }
        }
        let scopeKey = "room:\(roomId)"
        let snap = await readWorkspace([scopeKey], roomId: roomId, workspace: workspace)
        guard isCurrentRead(), !Task.isCancelled else { return nil }
        guard let snap else {
            return loadError ?? TownL10n.string("chat_actions_action_failed", language: languagePreference)
        }
        if var detail = snap.decodeScope(RoomDetailScopeDTO.self, forKey: scopeKey), detail.roomId == roomId {
            let previousMessages = roomDetailsById[roomId]?.messages ?? []
            roomAttachmentOwners[roomId] = workspace
            // Preserve local failed messages so user can retry without them vanishing on refresh.
            if let existing = roomDetailsById[roomId] {
                let failed = existing.messages.filter(\.sendFailed)
                if !failed.isEmpty {
                    let existingIds = Set(detail.messages.map(\.id))
                    detail.messages.append(contentsOf: failed.filter { !existingIds.contains($0.id) })
                }
            }
            if let localExtra = demoLocalSentMessagesByRoom[roomId], !localExtra.isEmpty {
                let existingIds = Set(detail.messages.map(\.id))
                detail.messages.append(contentsOf: localExtra.filter { !existingIds.contains($0.id) })
            }
            let knownWithdrawn = (retractedMessageIdsByRoom[roomId] ?? []).union(Set(detail.retractedMessageIds))
            if !knownWithdrawn.isEmpty {
                detail.messages = RetractedQuoteGuard.scrubRoomMessages(detail.messages, withdrawnIds: knownWithdrawn)
            }
            roomDetailsById[roomId] = detail
            isolation.cacheRoomMessages(detail.messages.map(\.id), roomId: roomId)
            reconcileRoomDetailRetractions(roomId: roomId, previousMessages: previousMessages, nextDetail: detail)
            reconcileRunStopRetryState(forRoomId: roomId)
            return loadError
        }
        return loadError ?? TownL10n.string("chat_actions_action_failed", language: languagePreference)
    }

    @discardableResult
    public func loadEarlierMessages(roomId: String) async -> Bool {
        guard let workspace = currentWorkspace else { return false }
        return await loadEarlierMessages(roomId: roomId, workspace: workspace)
    }

    @discardableResult
    func loadEarlierMessages(roomId: String, workspace: WorkspaceLease) async -> Bool {
        guard workspace === currentWorkspace else { return false }
        let generation = hubGeneration
        let epoch = workspaceEpoch
        guard isLoadingEarlierByRoom[roomId] != true else { return false }
        if !(core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId) {
            guard workspace.scope == nil || canUseWorkspaceNetwork else { return false }
        }
        isLoadingEarlierByRoom[roomId] = true
        defer {
            if generation == hubGeneration && epoch == workspaceEpoch && workspace === currentWorkspace {
                isLoadingEarlierByRoom[roomId] = false
            }
        }

        if core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId {
            guard !demoWeeklyLoadedEarlier else { return true }
            demoWeeklyLoadedEarlier = true
            await refreshRoomDetail(roomId: roomId)
            return generation == hubGeneration && epoch == workspaceEpoch && workspace === currentWorkspace
        }

        let resp = await dispatchWorkspace(
            type: "rooms.loadMessages",
            payload: .object(["room_id": .string(roomId), "older": .bool(true)]),
            workspace: workspace
        )
        guard generation == hubGeneration, epoch == workspaceEpoch, workspace === currentWorkspace else { return false }
        let error = resp.ok ? await refreshRoomDetail(roomId: roomId) :
            CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("chat_actions_action_failed", language: languagePreference)
        guard generation == hubGeneration, epoch == workspaceEpoch, workspace === currentWorkspace else { return false }
        if let error {
            showToast(error, isError: true)
            return false
        }
        return true
    }

    // MARK: - Sending, Retrying, Streaming & Stopping

    /// Only a known, active conversation in the authenticated scope can opt into the native outbox.
    public func canQueueOfflineMessage(in room: RoomListItemDTO?) -> Bool {
        guard let room, currentWorkspace != nil, !core.demoMode, !core.online, !simulatedOfflineOverride,
              !lockController.isLocked, !core.biometricLocked,
              core.phase == "reconnecting" || core.phase == "connected",
              let host = core.activeHost, !host.id.isEmpty,
              !core.currentActorId().isEmpty, !room.tenantId.isEmpty, room.tenantId == core.tenantId
        else { return false }
        return !room.isArchived && !room.isLeft
    }

    public func sendMessage(
        roomId: String,
        text: String,
        replyToId: String? = nil
    ) async {
        guard let workspace = currentWorkspace else { return }
        await sendMessage(roomId: roomId, text: text, replyToId: replyToId, workspace: workspace)
    }

    func sendMessage(
        roomId: String,
        text: String,
        replyToId: String? = nil,
        workspace: WorkspaceLease
    ) async {
        guard workspace === currentWorkspace else { return }
        let generation = hubGeneration
        let withdrawnIds = retractedMessageIdsByRoom[roomId] ?? []
        let persistedMeta: PersistedDraftQuoteMeta? = {
            guard draftReplies[roomId] == nil, (inlineQuotesByRoom[roomId] ?? []).isEmpty else { return nil }
            return isolation.scopedDrafts.openQuoteMeta(key: draftStorageKey(for: roomId))
        }()
        let stagedReply = draftReplies[roomId] ?? persistedMeta?.replyTarget
        let stagedQuotes = (inlineQuotesByRoom[roomId] ?? []).isEmpty
            ? (persistedMeta?.inlineQuotes ?? [])
            : (inlineQuotesByRoom[roomId] ?? [])
        let reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft: text,
            replyTarget: stagedReply,
            inlineQuotes: stagedQuotes,
            withdrawnIds: withdrawnIds,
            fallbackReplyToId: persistedMeta?.effectiveReplyToId ?? ""
        )
        let trimmed = reconciled.nextDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveReplyId: String? = {
            if let explicit = replyToId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !explicit.isEmpty,
               !withdrawnIds.contains(explicit)
            {
                return explicit
            }
            if let targetId = reconciled.nextReplyTarget?.id.trimmingCharacters(in: .whitespacesAndNewlines),
               !targetId.isEmpty,
               !withdrawnIds.contains(targetId)
            {
                return targetId
            }
            return nil
        }()
        let activeQuotes = RetractedQuoteGuard.filterActiveInlineQuotes(body: trimmed, quotes: reconciled.nextInlineQuotes)
        let currentUploads = pendingUploads(for: roomId)
        if (reconciled.draftChanged || reconciled.replyCleared || (replyToId != nil && effectiveReplyId == nil))
            && trimmed.isEmpty && currentUploads.isEmpty
        {
            inlineQuotesByRoom.removeValue(forKey: roomId)
            draftReplies.removeValue(forKey: roomId)
            let draftKey = draftStorageKey(for: roomId)
            isolation.scopedDrafts.edit(key: draftKey, text: "")
            isolation.scopedDrafts.setQuoteMeta(key: draftKey, meta: nil)
            retractedNoticesByRoom[roomId] = RetractedQuoteNoticeState(
                roomId: roomId,
                kind: .draftQuoteCleared,
                retractedMessageIds: withdrawnIds
            )
            draftRevision &+= 1
            return
        }
        let selectedTargetComputerId = selectedTargetComputerId(for: roomId)
        if let selectedTargetComputerId, !selectedTargetComputerId.isEmpty {
            let problem = TargetComputerGuard.evaluateTargetProblem(
                targetComputerId: selectedTargetComputerId,
                computers: targetComputers,
                computersLoaded: targetComputersLoaded,
                serverErrorCode: targetComputerErrorByRoom[roomId]
            )
            if let problem {
                let errCode = TargetComputerGuard.errorCode(for: problem)
                targetComputerByRoom[roomId] = selectedTargetComputerId
                targetComputerErrorByRoom[roomId] = errCode
                targetComputerNoticeDismissedByRoom.remove(roomId)
                draftRevision &+= 1
                Task { await refreshTargetComputers(workspace: workspace) }
                return
            }
        }
        guard isComposerSendEnabled(draft: trimmed, uploads: currentUploads) else { return }
        inlineQuotesByRoom.removeValue(forKey: roomId)
        draftReplies.removeValue(forKey: roomId)
        retractedNoticesByRoom.removeValue(forKey: roomId)
        targetComputerByRoom.removeValue(forKey: roomId)
        targetComputerErrorByRoom.removeValue(forKey: roomId)
        targetComputerNoticeDismissedByRoom.remove(roomId)
        isolation.scopedDrafts.setQuoteMeta(key: draftStorageKey(for: roomId), meta: nil)

        let readyUploads = currentUploads.filter { $0.status == .uploaded && !($0.uploadId?.isEmpty ?? true) }
        let uploadIds = readyUploads.compactMap(\.uploadId)
        let draftKey = draftStorageKey(for: roomId)
        let finishSend = isolation.scopedDrafts.beginSending(key: draftKey)
        // Keep the captured attachments recoverable until this workspace has
        // accepted the send. A late response must not erase newer selections.
        func completeSend() {
            finishSend(true)
            guard !readyUploads.isEmpty else { return }
            let sent = Set(readyUploads.map(\.localId))
            let remaining = pendingUploads(for: roomId).filter { !sent.contains($0.localId) }
            persistUploads(roomId: roomId, items: remaining)
        }
        draftRevision &+= 1

        if core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId {
            let author = ActorRefDTO(id: core.currentActorId().isEmpty ? "act_alex" : core.currentActorId(), tenantId: "ten_demo", kind: "human", displayName: "Alex")
            let attachments = readyUploads.map { up in
                MessageAttachmentDTO(
                    documentId: "doc_\(up.uploadId ?? up.localId)",
                    documentVersionId: "dv_\(up.localId)",
                    filename: up.filename,
                    mediaType: up.mediaType,
                    sizeBytes: up.sizeBytes,
                    localPreviewPath: up.isImage ? up.stagedPath : nil
                )
            }
            let nextSeq = (roomDetail(for: roomId).messages.compactMap(\.roomSeq).max() ?? 5) + 1
            let sent = MessageDTO(
                id: "msg_local_\(UUID().uuidString.prefix(8))",
                tenantId: "ten_demo",
                roomId: roomId,
                roomSeq: nextSeq,
                author: author,
                rawMessage: trimmed,
                attachments: attachments,
                replyToMessageId: effectiveReplyId,
                targetComputerId: selectedTargetComputerId ?? "",
                createdAt: ISO8601DateFormatter().string(from: Date())
            )
            demoLocalSentMessagesByRoom[roomId, default: []].append(sent)
            completeSend()
            await refreshRoomDetail(roomId: roomId)
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            startDemoStreamingReply(roomId: roomId, promptText: trimmed)
            return
        }

        var payload: [String: JSONValue] = [
            "room_id": .string(roomId),
            "text": .string(trimmed),
            "observe_delivery": .bool(true),
        ]
        if let effectiveReplyId, !effectiveReplyId.isEmpty {
            payload["reply_to_id"] = .string(effectiveReplyId)
        }
        if let selectedTargetComputerId, !selectedTargetComputerId.isEmpty {
            payload["target_computer_id"] = .string(selectedTargetComputerId)
        }
        if !activeQuotes.isEmpty {
            payload["inline_quotes"] = .array(activeQuotes.map { q in
                var obj: [String: JSONValue] = [
                    "message_id": .string(q.messageId),
                    "text": .string(q.text),
                ]
                if !q.sourceText.isEmpty {
                    obj["source_text"] = .string(q.sourceText)
                }
                return .object(obj)
            })
        }
        if !uploadIds.isEmpty {
            payload["upload_ids"] = .array(uploadIds.map { .string($0) })
        }

        let resp = await dispatchWorkspace(type: "rooms.sendMessage", payload: .object(payload), workspace: workspace)
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            completeSend()
            await refreshRoomDetail(roomId: roomId)
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            await refreshAllScopes(scopes: ["core", "rooms"])
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            if core.demoMode {
                startDemoStreamingReply(roomId: roomId, promptText: trimmed)
            } else if resp.data?.objectValue?["message"]?.objectValue?["id"]?.stringValue == "" {
                // Only an explicit zero-value message acknowledges the native outbox.
                showToast(TownL10n.string("helpers_detail_queued_offline_toast", language: languagePreference))
            }
        } else if resp.code == "QUOTED_MESSAGE_WITHDRAWN" {
            completeSend()
            retractedNoticesByRoom[roomId] = RetractedQuoteNoticeState(
                roomId: roomId,
                kind: .draftQuoteCleared,
                retractedMessageIds: retractedMessageIdsByRoom[roomId] ?? []
            )
            draftRevision &+= 1
        } else if TargetComputerGuard.isTargetComputerErrorCode(resp.code),
                  let selectedTargetComputerId,
                  !selectedTargetComputerId.isEmpty
        {
            finishSend(false)
            if let stagedReply {
                draftReplies[roomId] = stagedReply
            }
            if !activeQuotes.isEmpty {
                inlineQuotesByRoom[roomId] = activeQuotes
            }
            targetComputerByRoom[roomId] = selectedTargetComputerId
            targetComputerErrorByRoom[roomId] = resp.code ?? TargetComputerGuard.codeUnavailable
            targetComputerNoticeDismissedByRoom.remove(roomId)
            persistRoomQuoteMeta(
                roomId: roomId,
                replyTarget: stagedReply,
                inlineQuotes: activeQuotes,
                targetComputerId: selectedTargetComputerId
            )
            draftRevision &+= 1
            Task { await refreshTargetComputers(workspace: workspace) }
        } else {
            finishSend(false)
            let author = ActorRefDTO(
                id: core.currentActorId().isEmpty ? "act_alex" : core.currentActorId(),
                tenantId: core.tenantId ?? "",
                kind: "human",
                displayName: activeHostProfile?.name ?? "You"
            )
            let failedMsg = MessageDTO(
                id: "msg_failed_\(UUID().uuidString.prefix(8))",
                tenantId: core.tenantId ?? "",
                roomId: roomId,
                author: author,
                rawMessage: trimmed,
                replyToMessageId: effectiveReplyId,
                createdAt: ISO8601DateFormatter().string(from: Date()),
                sendFailed: true
            )
            var detail = roomDetail(for: roomId)
            detail.messages.append(failedMsg)
            roomDetailsById[roomId] = detail
            showToast(
                CoreErrorSanitizer.sanitize(resp.message)
                    ?? TownL10n.string("ios_chat_send_failed", language: languagePreference),
                isError: true
            )
        }
    }

    public func retryFailedMessage(roomId: String, message: MessageDTO) async {
        guard let workspace = currentWorkspace else { return }
        await retryFailedMessage(roomId: roomId, message: message, workspace: workspace)
    }

    func retryFailedMessage(roomId: String, message: MessageDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        removeLocalMessage(roomId: roomId, messageId: message.id)
        await sendMessage(roomId: roomId, text: message.rawMessage, replyToId: message.replyToMessageId, workspace: workspace)
    }

    public func removeLocalMessage(roomId: String, messageId: String) {
        guard let workspace = currentWorkspace else { return }
        removeLocalMessage(roomId: roomId, messageId: messageId, workspace: workspace)
    }

    func removeLocalMessage(roomId: String, messageId: String, workspace: WorkspaceLease) {
        guard workspace === currentWorkspace else { return }
        if var detail = roomDetailsById[roomId] {
            detail.messages.removeAll { $0.id == messageId }
            roomDetailsById[roomId] = detail
        }
        demoLocalSentMessagesByRoom[roomId]?.removeAll { $0.id == messageId }
    }

    private static func isTerminalRunStatus(_ status: String) -> Bool {
        switch status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "completed", "aborted", "failed":
            return true
        default:
            return false
        }
    }

    /// Chooses the fresher status for a single `runId` across `liveScope` and
    /// `roomDetailsById`: terminal status always beats `active`, higher positive
    /// `eventOrdinal` beats lower ordinal, and newer `updatedAt` breaks ties.
    func preferredRoomRunStatus(_ existing: RoomRunStatusDTO, _ incoming: RoomRunStatusDTO) -> RoomRunStatusDTO {
        let existingTerminal = Self.isTerminalRunStatus(existing.status)
        let incomingTerminal = Self.isTerminalRunStatus(incoming.status)
        if existingTerminal != incomingTerminal {
            return existingTerminal ? existing : incoming
        }
        if existing.eventOrdinal != incoming.eventOrdinal {
            if existing.eventOrdinal > 0 && incoming.eventOrdinal > 0 {
                return existing.eventOrdinal > incoming.eventOrdinal ? existing : incoming
            }
            if existing.eventOrdinal > 0 && incoming.eventOrdinal == 0 {
                if let incDate = incoming.runUpdatedDate,
                   let extDate = existing.runUpdatedDate,
                   incDate > extDate
                {
                    return incoming
                }
                return existing
            }
            if existing.eventOrdinal == 0 && incoming.eventOrdinal > 0 {
                if let incDate = incoming.runUpdatedDate,
                   let extDate = existing.runUpdatedDate,
                   incDate < extDate
                {
                    return existing
                }
                return incoming
            }
        }
        if let extDate = existing.runUpdatedDate,
           let incDate = incoming.runUpdatedDate,
           extDate != incDate
        {
            return extDate > incDate ? existing : incoming
        }
        if existing.updatedAt != incoming.updatedAt {
            return existing.updatedAt > incoming.updatedAt ? existing : incoming
        }
        if existing.replied != incoming.replied {
            return existing.replied ? existing : incoming
        }
        return existing
    }

    func recordTerminalRun(runId: String, eventOrdinal: Int64 = 0) {
        let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRun.isEmpty else { return }
        let normalizedOrd = max(0, eventOrdinal)
        if let existing = seenTerminalRunOrdinalById[cleanRun] {
            if normalizedOrd > existing {
                seenTerminalRunOrdinalById[cleanRun] = normalizedOrd
            }
            return
        }
        seenTerminalRunOrdinalById[cleanRun] = normalizedOrd
        seenTerminalRunOrder.append(cleanRun)
        while seenTerminalRunOrder.count > Self.maxSeenTerminalRuns {
            let evicted = seenTerminalRunOrder.removeFirst()
            seenTerminalRunOrdinalById.removeValue(forKey: evicted)
        }
    }

    func recordTerminalRuns(_ runs: [RoomRunStatusDTO]) {
        for run in runs where Self.isTerminalRunStatus(run.status) {
            recordTerminalRun(runId: run.runId, eventOrdinal: run.eventOrdinal)
        }
    }

    func isSupersededBySeenTerminalRun(_ run: RoomRunStatusDTO) -> Bool {
        guard !Self.isTerminalRunStatus(run.status) else { return false }
        guard let seenOrdinal = seenTerminalRunOrdinalById[run.runId] else { return false }
        return seenOrdinal == 0 || run.eventOrdinal <= seenOrdinal
    }

    public func mergedRoomRunStatuses(forRoomId roomId: String) -> [RoomRunStatusDTO] {
        let fromLive = liveScope.activeRuns.filter { $0.roomId == roomId }
        let fromDetail = roomDetailsById[roomId]?.runStatuses ?? []
        var byId: [String: RoomRunStatusDTO] = [:]
        for run in fromLive {
            if let existing = byId[run.runId] {
                byId[run.runId] = preferredRoomRunStatus(existing, run)
            } else {
                byId[run.runId] = run
            }
        }
        for run in fromDetail {
            if let existing = byId[run.runId] {
                byId[run.runId] = preferredRoomRunStatus(existing, run)
            } else {
                byId[run.runId] = run
            }
        }
        return byId.values.filter { !isSupersededBySeenTerminalRun($0) }
    }

    public func activeStopTargetRun(forRoomId roomId: String) -> RoomRunStatusDTO? {
        selectActiveStopTargetRun(runs: mergedRoomRunStatuses(forRoomId: roomId), roomId: roomId)
    }

    public func isStreamingOrRunning(roomId: String) -> Bool {
        if streamingMessageByRoom[roomId] != nil { return true }
        return activeStopTargetRun(forRoomId: roomId) != nil
    }

    public func clearRunStopRetryState() {
        runStopTimeoutTask?.cancel()
        runStopTimeoutTask = nil
        runStopRetryState = RunStopRetryState()
        advanceRunStopVisitEpoch()
    }

    public func leaveRunStopSurface(roomId: String, runId: String? = nil) {
        guard runStopRetryState.phase != .idle else {
            advanceRunStopVisitEpoch()
            return
        }
        guard runStopRetryState.roomId == roomId else { return }
        if let runId, !runId.isEmpty, runStopRetryState.runId != runId {
            return
        }
        clearRunStopRetryState()
    }

    public func reconcileRunStopRetryState(forRoomId roomId: String?) {
        guard runStopRetryState.phase != .idle else { return }
        guard let roomId, !roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            clearRunStopRetryState()
            return
        }
        // Background refreshes for another room must never clear the current room's stop state or timer.
        guard runStopRetryState.roomId == roomId else { return }
        let runs = mergedRoomRunStatuses(forRoomId: roomId)
        let activeTarget = selectActiveStopTargetRun(runs: runs, roomId: roomId)
        let tracked = runs.first { $0.runId == runStopRetryState.runId }
        let isTerminal = tracked != nil && tracked?.isActive == false
        let reconciled = runStopRetryState.reconcileActiveRun(
            activeRoomId: roomId,
            activeRunId: activeTarget?.runId,
            activeRunIsTerminal: isTerminal
        )
        if reconciled != runStopRetryState {
            if reconciled.phase == .idle {
                clearRunStopRetryState()
            } else {
                runStopRetryState = reconciled
            }
        }
    }

    @discardableResult
    public func stopGenerating(roomId: String) async -> Bool {
        guard let workspace = currentWorkspace else { return false }
        let capturedRunId = activeStopTargetRun(forRoomId: roomId)?.runId
        let capturedEpoch = runStopVisitEpoch
        return await stopGenerating(
            roomId: roomId,
            targetRunId: capturedRunId,
            expectedRequestId: nil,
            visitEpoch: capturedEpoch,
            workspace: workspace
        )
    }

    @discardableResult
    func stopGenerating(
        roomId: String,
        targetRunId: String? = nil,
        expectedRequestId: String? = nil,
        visitEpoch: UInt64? = nil,
        workspace: WorkspaceLease
    ) async -> Bool {
        guard workspace === currentWorkspace else { return false }
        let effectiveEpoch = visitEpoch ?? runStopVisitEpoch
        guard effectiveEpoch == runStopVisitEpoch else { return false }

        // Freeze the target run synchronously before any await so an old tap can never
        // retarget a newly started run after suspension or async scheduling.
        let frozenRunId = targetRunId ?? activeStopTargetRun(forRoomId: roomId)?.runId
        if let expectedRequestId {
            guard let frozenRunId,
                  !frozenRunId.isEmpty,
                  runStopRetryState.matchesRequest(roomId: roomId, runId: frozenRunId, requestId: expectedRequestId),
                  runStopRetryState.phase == .retryRequired
            else {
                return false
            }
        }
        if let frozenRunId, !frozenRunId.isEmpty {
            guard activeStopTargetRun(forRoomId: roomId)?.runId == frozenRunId || core.demoMode else {
                reconcileRunStopRetryState(forRoomId: roomId)
                return false
            }
        }

        if let task = demoStreamTasksByRoom.removeValue(forKey: roomId) {
            task.cancel()
        }
        if let partial = streamingMessageByRoom.removeValue(forKey: roomId),
           !partial.rawMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        {
            demoLocalSentMessagesByRoom[roomId, default: []].append(partial)
            await refreshRoomDetail(roomId: roomId)
            guard workspace === currentWorkspace, effectiveEpoch == runStopVisitEpoch else { return false }
        }
        guard let cleanRunId = frozenRunId, !cleanRunId.isEmpty else {
            reconcileRunStopRetryState(forRoomId: roomId)
            return true
        }
        // Re-verify after any await that the captured run is still the active target.
        guard activeStopTargetRun(forRoomId: roomId)?.runId == cleanRunId || core.demoMode else {
            reconcileRunStopRetryState(forRoomId: roomId)
            return false
        }
        return await requestStopRun(
            roomId: roomId,
            runId: cleanRunId,
            expectedRequestId: expectedRequestId,
            visitEpoch: effectiveEpoch,
            workspace: workspace,
            refreshLive: false
        )
    }

    @discardableResult
    func requestStopRun(
        roomId: String,
        runId: String,
        expectedRequestId: String? = nil,
        visitEpoch: UInt64? = nil,
        workspace: WorkspaceLease,
        refreshLive: Bool
    ) async -> Bool {
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoom.isEmpty, !cleanRun.isEmpty, workspace === currentWorkspace else { return false }
        let capturedVisitEpoch = visitEpoch ?? runStopVisitEpoch
        guard capturedVisitEpoch == runStopVisitEpoch else { return false }

        if !core.demoMode {
            if seenTerminalRunOrdinalById[cleanRun] != nil {
                reconcileRunStopRetryState(forRoomId: cleanRoom)
                return false
            }
            if let mergedRun = mergedRoomRunStatuses(forRoomId: cleanRoom).first(where: { $0.runId == cleanRun }),
               !mergedRun.isActive
            {
                reconcileRunStopRetryState(forRoomId: cleanRoom)
                return false
            }
        }

        if let expectedRequestId {
            guard runStopRetryState.matchesRequest(roomId: cleanRoom, runId: cleanRun, requestId: expectedRequestId),
                  runStopRetryState.phase == .retryRequired
            else {
                return false
            }
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        runStopAttemptCounter &+= 1
        let allocatedSeq = runStopAttemptCounter
        let started = runStopRetryState.beginStop(
            roomId: cleanRoom,
            runId: cleanRun,
            nowMs: nowMs,
            requestId: expectedRequestId,
            attemptSeq: allocatedSeq
        )
        if started == runStopRetryState && (started.phase == .stopping || started.phase == .stopped) {
            return false
        }
        let requestId = started.requestId
        let attemptSeq = started.attemptSeq
        runStopRetryState = started

        if core.demoMode {
            runStopTimeoutTask?.cancel()
            runStopTimeoutTask = nil
            demoStoppedRunIds.insert(cleanRun)
            liveScope = enrichWave5LiveScope(liveScope)
            runStopRetryState = runStopRetryState.onCancelAck(
                roomId: cleanRoom,
                runId: cleanRun,
                requestId: requestId,
                status: "canceled",
                confirmedTerminal: true,
                attemptSeq: attemptSeq
            )
            showToast(TownL10n.string("runwatch_stop_requested_toast", language: languagePreference))
            return true
        }

        guard canUseWorkspaceNetwork else {
            runStopTimeoutTask?.cancel()
            runStopTimeoutTask = nil
            runStopRetryState = runStopRetryState.onCancelFailure(
                roomId: cleanRoom,
                runId: cleanRun,
                requestId: requestId,
                reason: .offline,
                attemptSeq: attemptSeq
            )
            let offlineMsg = TownL10n.string("run_stop_offline_hint", table: "StopRetry", language: languagePreference)
            runWatchErrorByRunId[cleanRun] = offlineMsg
            showToast(offlineMsg, isError: true)
            return false
        }

        runStopTimeoutTask?.cancel()
        runStopTimeoutTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(Int(RunStopRetryConstants.timeoutMilliseconds)))
            guard let self,
                  !Task.isCancelled,
                  workspace === self.currentWorkspace,
                  capturedVisitEpoch == self.runStopVisitEpoch,
                  self.runStopRetryState.matchesAttempt(
                      roomId: cleanRoom,
                      runId: cleanRun,
                      requestId: requestId,
                      attemptSeq: attemptSeq
                  )
            else { return }
            let elapsedNow = Int64(Date().timeIntervalSince1970 * 1000.0)
            let timedOut = self.runStopRetryState.onTimeout(
                roomId: cleanRoom,
                runId: cleanRun,
                requestId: requestId,
                nowMs: elapsedNow,
                attemptSeq: attemptSeq
            )
            if timedOut != self.runStopRetryState {
                self.runStopRetryState = timedOut
                let msg = TownL10n.string("run_stop_timeout_hint", table: "StopRetry", language: self.languagePreference)
                self.runWatchErrorByRunId[cleanRun] = msg
                self.showToast(msg, isError: true)
            }
        }

        let resp = await dispatchWorkspace(
            type: "runs.cancel",
            payload: .object([
                "room_id": .string(cleanRoom),
                "run_id": .string(cleanRun),
                "request_id": .string(requestId),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace, capturedVisitEpoch == runStopVisitEpoch else { return false }

        let isSameRequest = runStopRetryState.matchesRequest(roomId: cleanRoom, runId: cleanRun, requestId: requestId)
        let isCurrentAttempt = runStopRetryState.matchesAttempt(
            roomId: cleanRoom,
            runId: cleanRun,
            requestId: requestId,
            attemptSeq: attemptSeq
        )
        guard isSameRequest else {
            // Stale receipt for a superseded room/run: never emit toasts, cancel timers, or refresh unrelated rooms.
            return false
        }

        if resp.ok {
            let receiptRunId = resp.data?.objectValue?["run_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !receiptRunId.isEmpty && receiptRunId != cleanRun {
                if isCurrentAttempt {
                    runStopTimeoutTask?.cancel()
                    runStopTimeoutTask = nil
                    runStopRetryState = runStopRetryState.onCancelFailure(
                        roomId: cleanRoom,
                        runId: cleanRun,
                        requestId: requestId,
                        reason: .serverUnconfirmed,
                        attemptSeq: attemptSeq
                    )
                    let msg = TownL10n.string("run_stop_not_delivered", table: "StopRetry", language: languagePreference)
                    runWatchErrorByRunId[cleanRun] = msg
                    showToast(msg, isError: true)
                }
                return false
            }
            let status = resp.data?.objectValue?["status"]?.stringValue ?? "cancel_requested"
            let confirmedTerminal = resp.data?.objectValue?["confirmed_terminal"]?.boolValue ?? false
            let updated = runStopRetryState.onCancelAck(
                roomId: cleanRoom,
                runId: cleanRun,
                requestId: requestId,
                status: status,
                confirmedTerminal: confirmedTerminal,
                attemptSeq: attemptSeq
            )
            runStopRetryState = updated
            if updated.phase == .stopped {
                let knownOrdinal = mergedRoomRunStatuses(forRoomId: cleanRoom)
                    .first(where: { $0.runId == cleanRun })?.eventOrdinal ?? 0
                recordTerminalRun(runId: cleanRun, eventOrdinal: knownOrdinal)
                runStopTimeoutTask?.cancel()
                runStopTimeoutTask = nil
            }
            if updated.phase == .stopped || isCurrentAttempt {
                runWatchErrorByRunId.removeValue(forKey: cleanRun)
                showToast(TownL10n.string("runwatch_stop_requested_toast", language: languagePreference))
            }
            if refreshLive {
                await syncRunPresentation(roomId: cleanRoom, runId: cleanRun, workspace: workspace)
                guard workspace === currentWorkspace, capturedVisitEpoch == runStopVisitEpoch else { return true }
                await refreshAllScopes(scopes: ["core", "live", "rooms"])
            } else {
                await refreshRoomDetail(roomId: cleanRoom)
            }
            if workspace === currentWorkspace, capturedVisitEpoch == runStopVisitEpoch {
                reconcileRunStopRetryState(forRoomId: cleanRoom)
            }
            return true
        } else {
            if isCurrentAttempt {
                runStopTimeoutTask?.cancel()
                runStopTimeoutTask = nil
                let sanitized = CoreErrorSanitizer.sanitize(resp.message)
                runStopRetryState = runStopRetryState.onCancelFailure(
                    roomId: cleanRoom,
                    runId: cleanRun,
                    requestId: requestId,
                    reason: .serverUnconfirmed,
                    errorMessage: sanitized,
                    attemptSeq: attemptSeq
                )
                let fallbackMsg = TownL10n.string("run_stop_not_delivered", table: "StopRetry", language: languagePreference)
                let msg = sanitized ?? fallbackMsg
                runWatchErrorByRunId[cleanRun] = msg
                showToast(msg, isError: true)
            }
            return false
        }
    }

    private func startDemoStreamingReply(roomId: String, promptText: String) {
        demoStreamTasksByRoom[roomId]?.cancel()
        let scout = ActorRefDTO(id: "act_scout", tenantId: "ten_demo", kind: "agent", displayName: "Scout")
        let chunks: [String] = (1 ... 5).map { idx in
            TownL10n.string("ios_demo_stream_chunk_\(idx)", language: languagePreference)
        }

        let streamId = "msg_stream_\(UUID().uuidString.prefix(8))"
        let thinking = TownL10n.string("ios_demo_weekly_m2_thinking", language: languagePreference)
        demoStreamTasksByRoom[roomId] = Task { [weak self] in
            guard let self else { return }
            var acc = ""
            for chunk in chunks {
                if Task.isCancelled { return }
                acc += chunk
                self.streamingMessageByRoom[roomId] = MessageDTO(
                    id: streamId,
                    tenantId: "ten_demo",
                    roomId: roomId,
                    roomSeq: Int64(self.roomDetail(for: roomId).messages.count + 1),
                    author: scout,
                    rawMessage: acc,
                    createdAt: ISO8601DateFormatter().string(from: Date()),
                    thinkingSummary: thinking
                )
                try? await Task.sleep(for: .milliseconds(160))
            }
            guard !Task.isCancelled else { return }
            if let finalMsg = self.streamingMessageByRoom.removeValue(forKey: roomId) {
                self.demoLocalSentMessagesByRoom[roomId, default: []].append(finalMsg)
                await self.refreshRoomDetail(roomId: roomId)
            }
            self.demoStreamTasksByRoom.removeValue(forKey: roomId)
        }
    }

    // MARK: - Attachments Staging, Upload, Cancel, Retry & Media Fetch

    public func stageAndUploadAttachment(
        roomId: String,
        data: Data,
        rawFilename: String,
        mediaType: String
    ) async {
        guard attachmentWorkspace != nil else { return }
        let filename = sanitizeAttachmentFilename(rawFilename)
        guard !data.isEmpty else {
            showToast(TownL10n.string("chat_actions_upload_read_failed", language: languagePreference), isError: true)
            return
        }
        guard Int64(data.count) <= maxAttachmentUploadBytes else {
            showToast(TownL10n.string("chat_actions_upload_too_large", language: languagePreference), isError: true)
            return
        }

        let fm = FileManager.default
        let baseCache = coreCacheDirPath.isEmpty
            ? (fm.urls(for: .cachesDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory)
            : URL(fileURLWithPath: coreCacheDirPath, isDirectory: true)
        let uploadsDir = baseCache.appendingPathComponent("uploads", isDirectory: true)
        try? fm.createDirectory(at: uploadsDir, withIntermediateDirectories: true)
        let localId = UUID().uuidString
        let stagedURL = uploadsDir.appendingPathComponent("\(localId)-\(filename)")
        do {
            try data.write(to: stagedURL, options: .atomic)
        } catch {
            showToast(TownL10n.string("chat_actions_upload_read_failed", language: languagePreference), isError: true)
            return
        }

        let item = ComposerUploadItem(
            localId: localId,
            roomId: roomId,
            filename: filename,
            mediaType: mediaType,
            sizeBytes: Int64(data.count),
            stagedPath: stagedURL.path,
            status: .uploading
        )
        var list = pendingUploads(for: roomId)
        list.append(item)
        persistUploads(roomId: roomId, items: list)

        await performUpload(roomId: roomId, item: item)
    }

    public func retryUpload(roomId: String, localId: String) async {
        var list = pendingUploads(for: roomId)
        guard let idx = list.firstIndex(where: { $0.localId == localId }) else { return }
        list[idx].status = .uploading
        list[idx].errorMessage = nil
        let target = list[idx]
        persistUploads(roomId: roomId, items: list)
        await performUpload(roomId: roomId, item: target)
    }

    public func cancelOrRemoveUpload(roomId: String, localId: String) async {
        var list = pendingUploads(for: roomId)
        guard let idx = list.firstIndex(where: { $0.localId == localId }) else { return }
        guard let workspace = attachmentWorkspace else { return }
        let removed = list.remove(at: idx)
        persistUploads(roomId: roomId, items: list)

        if canUseWorkspaceNetwork, let uploadId = removed.uploadId, !uploadId.isEmpty {
            _ = await dispatchWorkspace(
                type: "rooms.cancelUpload",
                payload: .object([
                    "room_id": .string(roomId),
                    "upload_id": .string(uploadId),
                ]),
                workspace: workspace
            )
        }
        guard workspace === attachmentWorkspace else { return }
        try? FileManager.default.removeItem(atPath: removed.stagedPath)
    }

    private func performUpload(roomId: String, item: ComposerUploadItem) async {
        guard let workspace = attachmentWorkspace else { return }
        guard canUseWorkspaceNetwork else {
            var list = pendingUploads(for: roomId)
            guard let idx = list.firstIndex(where: { $0.localId == item.localId }) else { return }
            list[idx].status = .failed
            persistUploads(roomId: roomId, items: list)
            return
        }
        let resp = await dispatchWorkspace(
            type: "rooms.uploadAttachment",
            payload: .object([
                "room_id": .string(roomId),
                "path": .string(item.stagedPath),
                "filename": .string(item.filename),
                "media_type": .string(item.mediaType),
                "idempotency_key": .string(item.idempotencyKey),
            ]),
            workspace: workspace
        )
        guard workspace === attachmentWorkspace else { return }
        var list = pendingUploads(for: roomId)
        guard let idx = list.firstIndex(where: { $0.localId == item.localId }) else { return }
        if resp.ok, let decoded = try? resp.data?.decode(UploadAttachmentResponseDTO.self), !decoded.upload.id.isEmpty {
            list[idx].status = .uploaded
            list[idx].uploadId = decoded.upload.id
            list[idx].errorMessage = nil
        } else {
            list[idx].status = .failed
            list[idx].errorMessage = CoreErrorSanitizer.sanitize(resp.message)
                ?? TownL10n.string("chat_actions_upload_failed", language: languagePreference)
        }
        persistUploads(roomId: roomId, items: list)
    }

    // MARK: - Message Actions (Reactions, Pins, Forward, Thread, Automation)

    public func toggleMessageReaction(roomId: String, message: MessageDTO, reactionId: String) async {
        guard let workspace = currentWorkspace else { return }
        await toggleMessageReaction(roomId: roomId, message: message, reactionId: reactionId, workspace: workspace)
    }

    func toggleMessageReaction(roomId: String, message: MessageDTO, reactionId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        let isLocalDemo = core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId
        guard isLocalDemo || workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let actorId = core.currentActorId().isEmpty ? "act_alex" : core.currentActorId()
        let currentlyReacted = message.reactions.first { $0.reactionId == reactionId }?.isReactedBy(actorId) == true
        let add = !currentlyReacted

        if var detail = roomDetailsById[roomId],
           let idx = detail.messages.firstIndex(where: { $0.id == message.id })
        {
            detail.messages[idx].reactions = applyOptimisticReaction(
                detail.messages[idx].reactions,
                reactionId: reactionId,
                actorId: actorId,
                add: add
            )
            roomDetailsById[roomId] = detail
        }

        if isLocalDemo {
            return
        }

        let resp = await dispatchWorkspace(
            type: add ? "rooms.react" : "rooms.unreact",
            payload: .object([
                "room_id": .string(roomId),
                "message_id": .string(message.id),
                "reaction_id": .string(reactionId),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if !resp.ok {
            await refreshRoomDetail(roomId: roomId)
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            showToast(TownL10n.string("chat_actions_action_failed", language: languagePreference), isError: true)
        }
    }

    public func isMessagePinned(roomId: String, messageId: String) -> Bool {
        pinnedMessageIdsByRoom[roomId]?.contains(messageId) == true
    }

    public func refreshPinnedMessages(roomId: String) async {
        let generation = hubGeneration
        if core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId {
            if pinnedMessageIdsByRoom[roomId] == nil {
                pinnedMessageIdsByRoom[roomId] = [Wave3DemoFixtures.weeklyPinnedMessageId]
            }
            return
        }
        guard let workspace = currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let resp = await dispatchWorkspace(
            type: "rooms.listPins",
            payload: .object(["room_id": .string(roomId)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok, let decoded = try? resp.data?.decode(ListPinsResponseDTO.self) {
            pinnedMessageIdsByRoom[roomId] = Set(decoded.messages.map(\.id))
        }
    }

    public func togglePinMessage(roomId: String, messageId: String) async {
        guard let workspace = currentWorkspace else { return }
        await togglePinMessage(roomId: roomId, messageId: messageId, workspace: workspace)
    }

    func togglePinMessage(roomId: String, messageId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let nextPinned = !isMessagePinned(roomId: roomId, messageId: messageId)
        if nextPinned {
            pinnedMessageIdsByRoom[roomId, default: []].insert(messageId)
        } else {
            pinnedMessageIdsByRoom[roomId]?.remove(messageId)
        }
        let resp = await dispatchWorkspace(
            type: nextPinned ? "rooms.pinMessage" : "rooms.unpinMessage",
            payload: .object(["room_id": .string(roomId), "message_id": .string(messageId)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok || core.demoMode {
            showToast(TownL10n.string(nextPinned ? "chat_actions_pinned_toast" : "chat_actions_unpinned_toast", language: languagePreference))
        } else {
            await refreshPinnedMessages(roomId: roomId)
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            showToast(TownL10n.string("chat_actions_action_failed", language: languagePreference), isError: true)
        }
    }

    public func forwardMessage(fromRoomId: String, messageId: String, toRoom: RoomListItemDTO) async {
        guard let workspace = currentWorkspace else { return }
        await forwardMessage(fromRoomId: fromRoomId, messageId: messageId, toRoom: toRoom, workspace: workspace)
    }

    func forwardMessage(fromRoomId: String, messageId: String, toRoom: RoomListItemDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        if core.demoMode && fromRoomId == Wave3DemoFixtures.weeklyRoomId {
            if let source = roomDetail(for: fromRoomId).messages.first(where: { $0.id == messageId }) {
                let fwd = MessageDTO(
                    id: "msg_fwd_\(UUID().uuidString.prefix(8))",
                    tenantId: source.tenantId,
                    roomId: toRoom.id,
                    author: ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex"),
                    rawMessage: source.rawMessage,
                    attachments: source.attachments,
                    createdAt: ISO8601DateFormatter().string(from: Date())
                )
                demoLocalSentMessagesByRoom[toRoom.id, default: []].append(fwd)
                showToast(TownL10n.format("chat_actions_forwarded_toast", language: languagePreference, toRoom.name))
                return
            }
        }
        guard workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.forwardMessage",
            payload: .object([
                "room_id": .string(fromRoomId),
                "message_id": .string(messageId),
                "target_room_id": .string(toRoom.id),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.format("chat_actions_forwarded_toast", language: languagePreference, toRoom.name))
            await refreshAllScopes(scopes: ["rooms"])
        } else {
            showToast(TownL10n.string("chat_actions_action_failed", language: languagePreference), isError: true)
        }
    }

    public func openOrCreateThread(roomId: String, message: MessageDTO) async {
        guard let workspace = currentWorkspace else { return }
        await openOrCreateThread(roomId: roomId, message: message, workspace: workspace)
    }

    func openOrCreateThread(roomId: String, message: MessageDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        if let existingId = message.thread?.threadRoomId, !existingId.isEmpty {
            await openRoom(existingId)
            return
        }
        guard workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.openThread",
            payload: .object(["room_id": .string(roomId), "message_id": .string(message.id)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok, let opened = try? resp.data?.decode(OpenThreadResponseDTO.self), !opened.threadRoomId.isEmpty {
            await openRoom(opened.threadRoomId)
        } else if core.demoMode {
            let syntheticThreadId = "thread_\(message.id)"
            let root = MessageDTO(
                id: message.id,
                tenantId: message.tenantId,
                roomId: syntheticThreadId,
                roomSeq: 1,
                author: message.author,
                rawMessage: message.rawMessage,
                createdAt: message.createdAt
            )
            let parentName = roomsScope.rooms.first { $0.id == roomId }?.name ?? roomId
            let threadRoom = RoomListItemDTO(
                id: syntheticThreadId,
                tenantId: message.tenantId,
                kind: "thread",
                name: parentName,
                parentRoomId: roomId,
                rootMessageId: message.id
            )
            roomDetailsById[syntheticThreadId] = RoomDetailScopeDTO(
                roomId: syntheticThreadId,
                room: threadRoom,
                messages: [root],
                actorAvatars: roomsScope.actorAvatars
            )
            await openRoom(syntheticThreadId)
        } else {
            showToast(TownL10n.string("chat_actions_action_failed", language: languagePreference), isError: true)
        }
    }

    /// Creates an automation strictly from user-entered fields (NEVER message content or files).
    public func createAutomationFromChat(_ draft: ChatRoutineDraft) async -> Bool {
        guard let workspace = currentWorkspace else { return false }
        return await createAutomationFromChat(draft, workspace: workspace)
    }

    func createAutomationFromChat(_ draft: ChatRoutineDraft, workspace: WorkspaceLease) async -> Bool {
        guard workspace === currentWorkspace else { return false }
        guard draft.isValidForSubmission else { return false }
        guard !core.demoMode, core.online, core.isConnected, !lockController.isLocked,
              workspace.scope == nil || canUseWorkspaceNetwork else {
            showToast(
                TownL10n.string(core.demoMode ? "graphite_routine_demo" : "graphite_access", language: languagePreference)
            )
            return false
        }
        let generation = hubGeneration
        let cadencePayload: JSONValue = switch draft.cadence {
        case .manual:
            .object(["kind": .string("manual")])
        case .daily:
            .object(["kind": .string("daily"), "hour": .integer(9), "minute": .integer(0)])
        case .weekly:
            .object(["kind": .string("weekly"), "weekday": .integer(5), "hour": .integer(17), "minute": .integer(0)])
        }
        var payload: [String: JSONValue] = [
            "room_id": .string(draft.roomId),
            "name": .string(draft.name.trimmingCharacters(in: .whitespacesAndNewlines)),
            "instruction": .string(draft.instruction.trimmingCharacters(in: .whitespacesAndNewlines)),
            "cadence": cadencePayload,
        ]
        if let mentionId = draft.mentionActorId, !mentionId.isEmpty {
            payload["mention_actor_id"] = .string(mentionId)
        }
        let resp = await dispatchWorkspace(type: "work.routine.create", payload: .object(payload), workspace: workspace)
        guard generation == hubGeneration, workspace === currentWorkspace else { return false }
        if resp.ok {
            showToast(TownL10n.string("work_routines_toast_saved", language: languagePreference))
            return true
        }
        showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("chat_actions_action_failed", language: languagePreference), isError: true)
        return false
    }

    func saveRoutineFromChat(draft: RoutineFormDraft, workspace: WorkspaceLease) async -> RoutineRecordDTO? {
        guard workspace === currentWorkspace,
              core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return nil }
        let saved = await workController.saveRoutine(
            draft: draft,
            workspace: workspace,
            onWorkspaceChanged: { [weak self] in
                self?.retireWorkspaceIfCurrent(workspace)
            }
        )
        guard workspace === currentWorkspace else { return nil }
        return saved
    }

    func saveSnippetFromConversation(
        mode: String,
        targetHelperId: String?,
        newHelperName: String?,
        newHelperKind: HelperKind,
        title: String,
        content: String,
        citation: String,
        originRoomId: String,
        originMessageId: String,
        workspace: WorkspaceLease
    ) async -> Bool {
        guard workspace === currentWorkspace,
              core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return false }
        let ok = await helpersController.saveSnippetFromConversation(
            mode: mode,
            targetHelperId: targetHelperId,
            newHelperName: newHelperName,
            newHelperKind: newHelperKind,
            title: title,
            content: content,
            citation: citation,
            originRoomId: originRoomId,
            originMessageId: originMessageId,
            workspace: workspace,
            onWorkspaceChanged: { [weak self] in
                self?.retireWorkspaceIfCurrent(workspace)
            }
        )
        guard workspace === currentWorkspace else { return false }
        return ok
    }

    // MARK: - Rooms Home Actions (Create, Direct, Pin, Unread, Mute, Leave, Archive, Organize, Inspector)

    public func createGroupRoom(name: String, description: String, memberIds: [String]) async {
        guard let workspace = currentWorkspace else { return }
        await createGroupRoom(name: name, description: description, memberIds: memberIds, workspace: workspace)
    }

    func createGroupRoom(name: String, description: String, memberIds: [String], workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace,
              core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let resp = await dispatchWorkspace(
            type: "rooms.create",
            payload: .object([
                "name": .string(trimmed),
                "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)),
                "member_ids": .array(memberIds.map { .string($0) }),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok, let room = try? resp.data?.objectValue?["room"]?.decode(RoomListItemDTO.self) {
            await refreshAllScopes(scopes: ["core", "rooms"])
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            await openRoom(room.id)
        } else if core.demoMode {
            let selectedMembers = libraryScope.agents
                .filter { memberIds.contains($0.actor.id) }
                .map(\.actor)
            let created = RoomListItemDTO(
                id: "room_demo_\(UUID().uuidString.prefix(8))",
                tenantId: "ten_demo",
                kind: "group",
                name: trimmed,
                description: description.isEmpty ? nil : description,
                createdBy: ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex"),
                memberPreview: selectedMembers,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            demoExtraRooms.insert(created, at: 0)
            roomsScope = enrichedRoomsScope(roomsScope)
            await openRoom(created.id)
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("chat_actions_action_failed", language: languagePreference), isError: true)
        }
    }

    public func openDirectConversation(with peer: ActorRefDTO, botID: String? = nil) async {
        guard let workspace = currentWorkspace else { return }
        await openDirectConversation(with: peer, botID: botID, workspace: workspace)
    }

    func openDirectConversation(with peer: ActorRefDTO, botID: String? = nil, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        let generation = hubGeneration
        let tenant = core.tenantId ?? activeHostProfile?.tenantId ?? ""
        func allowed(_ id: String) -> Bool { id.isEmpty || tenant.isEmpty || id == tenant }
        func matches(_ room: RoomListItemDTO) -> Bool {
            guard room.isDirect, !room.isArchived, !room.isLeft, allowed(room.tenantId),
                  let other = room.directPeer else { return false }
            return other.id == peer.id && other.kind == peer.kind && allowed(other.tenantId)
        }
        guard !peer.id.isEmpty, allowed(peer.tenantId) else { return }
        if let existing = roomsScope.rooms.first(where: matches) {
            await openRoom(existing.id, botID: botID)
            return
        }
        guard !isEffectivelyOffline, core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let resp = await dispatchWorkspace(
            type: "rooms.openDirect",
            payload: .object(["peer_actor_id": .string(peer.id)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok, let room = try? resp.data?.objectValue?["room"]?.decode(RoomListItemDTO.self),
           room.isDirect, !room.id.isEmpty, !room.isArchived, !room.isLeft, allowed(room.tenantId),
           room.directPeer == nil || matches(room) {
            await refreshAllScopes(scopes: ["core", "rooms"])
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            // Older bridges may return the room without its direct peer. Confirm it in the refreshed list.
            guard matches(roomsScope.rooms.first { $0.id == room.id } ?? room) else {
                showToast(TownL10n.string("chat_direct_open_failed", language: languagePreference), isError: true)
                return
            }
            await openRoom(room.id, botID: botID)
        } else if core.demoMode {
            let created = RoomListItemDTO(
                id: "room_dm_\(peer.id)",
                tenantId: "ten_demo",
                kind: "direct",
                name: peer.displayName,
                directPeer: peer,
                memberPreview: [peer],
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            demoExtraRooms.insert(created, at: 0)
            roomsScope = enrichedRoomsScope(roomsScope)
            await openRoom(created.id, botID: botID)
        } else {
            showToast(TownL10n.string("chat_direct_open_failed", language: languagePreference), isError: true)
        }
    }

    public func toggleRoomPin(_ room: RoomListItemDTO) async {
        guard let workspace = currentWorkspace else { return }
        await toggleRoomPin(room, workspace: workspace)
    }

    func toggleRoomPin(_ room: RoomListItemDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let nextPinned = !room.isPinned
        let resp = await dispatchWorkspace(
            type: "rooms.togglePin",
            payload: .object(["room_id": .string(room.id), "pinned": .bool(nextPinned)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if let idx = roomsScope.rooms.firstIndex(where: { $0.id == room.id }) {
            roomsScope.rooms[idx].pinnedAt = nextPinned ? ISO8601DateFormatter().string(from: Date()) : nil
        }
        if resp.ok || core.demoMode {
            showToast(TownL10n.string(nextPinned ? "rooms_pinned_toast" : "rooms_unpinned_toast", language: languagePreference))
        }
        await refreshAllScopes(scopes: ["core", "rooms"])
    }

    public func toggleRoomUnread(_ room: RoomListItemDTO) async {
        guard let workspace = currentWorkspace else { return }
        await toggleRoomUnread(room, workspace: workspace)
    }

    func toggleRoomUnread(_ room: RoomListItemDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let prevUnread = room.unreadMessageCount
        if prevUnread > 0 {
            _ = await dispatchWorkspace(
                type: "rooms.markRead",
                payload: .object(["room_id": .string(room.id)]),
                workspace: workspace
            )
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            if let idx = roomsScope.rooms.firstIndex(where: { $0.id == room.id }) {
                roomsScope.rooms[idx].unreadMessageCount = 0
            }
            showToast(
                TownL10n.string("rooms_marked_read_toast", language: languagePreference),
                actionLabel: TownL10n.string("common_undo", language: languagePreference)
            ) { [weak self] in
                guard let self, generation == self.hubGeneration, workspace === self.currentWorkspace else { return }
                if let idx = self.roomsScope.rooms.firstIndex(where: { $0.id == room.id }) {
                    self.roomsScope.rooms[idx].unreadMessageCount = prevUnread
                }
                self.dismissToast()
            }
        } else {
            if let idx = roomsScope.rooms.firstIndex(where: { $0.id == room.id }) {
                roomsScope.rooms[idx].unreadMessageCount = 1
            }
            showToast(TownL10n.string("rooms_marked_unread_toast", language: languagePreference))
        }
        await refreshAllScopes(scopes: ["core", "rooms"])
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
    }

    public func markAllRoomsRead() async {
        guard let workspace = currentWorkspace else { return }
        await markAllRoomsRead(workspace: workspace)
    }

    func markAllRoomsRead(workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let prevCounts = Dictionary(
            uniqueKeysWithValues: roomsScope.rooms.filter { $0.unreadMessageCount > 0 }.map { ($0.id, $0.unreadMessageCount) }
        )
        _ = await dispatchWorkspace(type: "rooms.markAllRead", payload: .object([:]), workspace: workspace)
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        for idx in roomsScope.rooms.indices {
            roomsScope.rooms[idx].unreadMessageCount = 0
        }
        showToast(
            TownL10n.string("rooms_marked_all_read_toast", language: languagePreference),
            actionLabel: prevCounts.isEmpty ? nil : TownL10n.string("common_undo", language: languagePreference)
        ) { [weak self] in
            guard let self, generation == self.hubGeneration, workspace === self.currentWorkspace else { return }
            for (rid, count) in prevCounts {
                if let idx = self.roomsScope.rooms.firstIndex(where: { $0.id == rid }) {
                    self.roomsScope.rooms[idx].unreadMessageCount = count
                }
            }
            self.dismissToast()
        }
        await refreshAllScopes(scopes: ["core", "rooms"])
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
    }

    public func toggleRoomMute(_ room: RoomListItemDTO) {
        guard let workspace = currentWorkspace else { return }
        toggleRoomMute(room, workspace: workspace)
    }

    func toggleRoomMute(_ room: RoomListItemDTO, workspace: WorkspaceLease) {
        guard workspace === currentWorkspace else { return }
        if mutedRoomIds.contains(room.id) {
            mutedRoomIds.remove(room.id)
            showToast(TownL10n.string("ios_rooms_unmuted_toast", language: languagePreference))
        } else {
            mutedRoomIds.insert(room.id)
            showToast(TownL10n.string("ios_rooms_muted_toast", language: languagePreference))
        }
    }

    public func setRoomParticipation(_ room: RoomListItemDTO, status: String) async {
        guard let workspace = currentWorkspace else { return }
        await setRoomParticipation(room, status: status, workspace: workspace)
    }

    func setRoomParticipation(_ room: RoomListItemDTO, status: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        _ = await dispatchWorkspace(
            type: "rooms.setParticipation",
            payload: .object(["room_id": .string(room.id), "status": .string(status)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if let idx = roomsScope.rooms.firstIndex(where: { $0.id == room.id }) {
            roomsScope.rooms[idx].participation = status
        }
        if status == "left" {
            showToast(
                TownL10n.format("participation_left_toast", language: languagePreference, room.name),
                actionLabel: TownL10n.string("common_undo", language: languagePreference)
            ) { [weak self] in
                guard let self, generation == self.hubGeneration, workspace === self.currentWorkspace else { return }
                Task { await self.setRoomParticipation(room, status: "joined", workspace: workspace) }
            }
        } else {
            showToast(TownL10n.format("participation_rejoined_toast", language: languagePreference, room.name))
        }
        await refreshAllScopes(scopes: ["core", "rooms"])
    }

    public func setRoomArchive(_ room: RoomListItemDTO, archived: Bool) async {
        guard let workspace = currentWorkspace else { return }
        await setRoomArchive(room, archived: archived, workspace: workspace)
    }

    func setRoomArchive(_ room: RoomListItemDTO, archived: Bool, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.archive",
            payload: .object(["room_id": .string(room.id), "archived": .bool(archived)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if let idx = roomsScope.rooms.firstIndex(where: { $0.id == room.id }) {
            roomsScope.rooms[idx].archivedAt = archived ? ISO8601DateFormatter().string(from: Date()) : nil
        }
        if resp.ok || core.demoMode {
            showToast(
                TownL10n.format(archived ? "room_admin_toast_archived" : "room_admin_toast_restored", language: languagePreference, room.name)
            )
        }
        await refreshAllScopes(scopes: ["core", "rooms"])
    }

    public func setRoomSortMode(_ mode: RoomSortMode, unpinnedOrder: [String]) async {
        guard let workspace = currentWorkspace else { return }
        await setRoomSortMode(mode, unpinnedOrder: unpinnedOrder, workspace: workspace)
    }

    func setRoomSortMode(_ mode: RoomSortMode, unpinnedOrder: [String], workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        _ = await dispatchWorkspace(
            type: "rooms.setSortMode",
            payload: .object([
                "sort_mode": .string(mode.rawValue),
                "current_unpinned_order": .array(unpinnedOrder.map { .string($0) }),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        roomsScope.organization.sortMode = mode.rawValue
        await refreshAllScopes(scopes: ["rooms"])
    }

    public func createCustomSection(name: String, initialRoomId: String = "") async {
        guard let workspace = currentWorkspace else { return }
        await createCustomSection(name: name, initialRoomId: initialRoomId, workspace: workspace)
    }

    func createCustomSection(name: String, initialRoomId: String = "", workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.section.create",
            payload: .object([
                "name": .string(trimmed),
                "initial_room_id": .string(initialRoomId),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.format("room_admin_toast_section_created", language: languagePreference, trimmed))
        }
        await refreshAllScopes(scopes: ["rooms"])
    }

    public func deleteCustomSection(_ section: RoomCustomSectionDTO) async {
        guard let workspace = currentWorkspace else { return }
        await deleteCustomSection(section, workspace: workspace)
    }

    func deleteCustomSection(_ section: RoomCustomSectionDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.section.delete",
            payload: .object(["section_id": .string(section.id)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.format("room_admin_toast_section_deleted", language: languagePreference, section.name))
        }
        await refreshAllScopes(scopes: ["rooms"])
    }

    public func assignRoomToSection(roomId: String, sectionId: String, sectionName: String?) async {
        guard let workspace = currentWorkspace else { return }
        await assignRoomToSection(roomId: roomId, sectionId: sectionId, sectionName: sectionName, workspace: workspace)
    }

    func assignRoomToSection(roomId: String, sectionId: String, sectionName: String?, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.section.assign",
            payload: .object([
                "room_id": .string(roomId),
                "section_id": .string(sectionId),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            if let sectionName, !sectionName.isEmpty {
                showToast(TownL10n.format("room_admin_toast_moved_to_section", language: languagePreference, sectionName))
            } else {
                showToast(TownL10n.string("room_admin_toast_removed_from_section", language: languagePreference))
            }
        }
        await refreshAllScopes(scopes: ["rooms"])
    }

    public func toggleSectionCollapse(_ sectionId: String) async {
        guard let workspace = currentWorkspace else { return }
        await toggleSectionCollapse(sectionId, workspace: workspace)
    }

    func toggleSectionCollapse(_ sectionId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        _ = await dispatchWorkspace(
            type: "rooms.section.toggleCollapse",
            payload: .object(["section_id": .string(sectionId)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        let current = roomsScope.organization.collapsedSections[sectionId] == true
        roomsScope.organization.collapsedSections[sectionId] = !current
        await refreshAllScopes(scopes: ["rooms"])
    }

    // MARK: - Room Inspector

    public func loadRoomInspector(roomId: String) async {
        guard let workspace = currentWorkspace else { return }
        await loadRoomInspector(roomId: roomId, workspace: workspace)
    }

    func loadRoomInspector(roomId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        if core.demoMode && roomId == Wave3DemoFixtures.weeklyRoomId {
            let detail = roomDetail(for: roomId)
            let room = detail.room
            let members = (room?.memberPreview ?? []).map {
                RoomMemberDTO(roomId: roomId, actor: $0, role: "member")
            }
            let pinnedIds = pinnedMessageIdsByRoom[roomId] ?? [Wave3DemoFixtures.weeklyPinnedMessageId]
            let pins = detail.messages.filter { pinnedIds.contains($0.id) }
            roomInspectById[roomId] = RoomInspectDTO(
                roomId: roomId,
                room: room,
                members: members,
                pins: pins,
                documents: [
                    RoomDocumentSummaryDTO(
                        id: "doc_demo_report_pdf",
                        title: TownL10n.string("ios_demo_weekly_att_pdf", language: languagePreference),
                        filename: TownL10n.string("ios_demo_weekly_att_pdf", language: languagePreference),
                        mediaType: "application/pdf",
                        sizeBytes: 428_910
                    ),
                ],
                teamMd: TeamMdDocumentDTO(
                    collaboratePattern: "hub-and-spoke",
                    taskGoal: room?.description ?? "",
                    rawMarkdown: "## Charter\n\nKeep weekly updates concise, metric-backed, and easy to review.",
                    revision: 1
                ),
                shares: [],
                actorAvatars: roomsScope.actorAvatars
            )
            return
        }
        guard workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.inspect",
            payload: .object(["room_id": .string(roomId)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok, let inspect = try? resp.data?.decode(RoomInspectDTO.self) {
            roomInspectById[roomId] = inspect
        }
    }

    public func updateRoomMetadata(roomId: String, name: String, description: String) async {
        guard let workspace = currentWorkspace else { return }
        await updateRoomMetadata(roomId: roomId, name: name, description: description, workspace: workspace)
    }

    func updateRoomMetadata(roomId: String, name: String, description: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.update",
            payload: .object([
                "room_id": .string(roomId),
                "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines)),
                "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok || core.demoMode {
            if let idx = roomsScope.rooms.firstIndex(where: { $0.id == roomId }) {
                roomsScope.rooms[idx].name = name.trimmingCharacters(in: .whitespacesAndNewlines)
                roomsScope.rooms[idx].description = description.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            showToast(TownL10n.string("room_admin_toast_saved", language: languagePreference))
        }
        await loadRoomInspector(roomId: roomId, workspace: workspace)
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        await refreshAllScopes(scopes: ["rooms"])
    }

    public func createRoomShare(roomId: String) async -> String? {
        guard let workspace = currentWorkspace else { return nil }
        return await createRoomShare(roomId: roomId, workspace: workspace)
    }

    func createRoomShare(roomId: String, workspace: WorkspaceLease) async -> String? {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return nil }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.createShare",
            payload: .object(["room_id": .string(roomId)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return nil }
        if resp.ok {
            showToast(TownL10n.string("room_admin_toast_share_created", language: languagePreference))
            await loadRoomInspector(roomId: roomId, workspace: workspace)
            guard generation == hubGeneration, workspace === currentWorkspace else { return nil }
            return resp.data?.objectValue?["share_url"]?.stringValue
        }
        return nil
    }

    public func revokeRoomShare(roomId: String, shareId: String) async {
        guard let workspace = currentWorkspace else { return }
        await revokeRoomShare(roomId: roomId, shareId: shareId, workspace: workspace)
    }

    func revokeRoomShare(roomId: String, shareId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.revokeShare",
            payload: .object(["room_id": .string(roomId), "share_id": .string(shareId)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("room_admin_toast_share_revoked", language: languagePreference))
            await loadRoomInspector(roomId: roomId, workspace: workspace)
        }
    }

    // MARK: - Wave 9 Closing Parity Actions (Members, Section Rename/Move, Context Telemetry, Local Jury)

    public func addRoomMember(roomId: String, actorId: String) async {
        guard let workspace = currentWorkspace else { return }
        await addRoomMember(roomId: roomId, actorId: actorId, workspace: workspace)
    }

    func addRoomMember(roomId: String, actorId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let cleanActor = actorId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanActor.isEmpty else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.addMember",
            payload: .object(["room_id": .string(roomId), "actor_id": .string(cleanActor)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok || core.demoMode {
            await loadRoomInspector(roomId: roomId, workspace: workspace)
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            await refreshAllScopes(scopes: ["rooms"])
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            showToast(TownL10n.string("room_admin_toast_saved", language: languagePreference))
        }
    }

    public func removeRoomMember(roomId: String, actorId: String) async {
        guard let workspace = currentWorkspace else { return }
        await removeRoomMember(roomId: roomId, actorId: actorId, workspace: workspace)
    }

    func removeRoomMember(roomId: String, actorId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let cleanActor = actorId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanActor.isEmpty else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.removeMember",
            payload: .object(["room_id": .string(roomId), "actor_id": .string(cleanActor)]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok || core.demoMode {
            await loadRoomInspector(roomId: roomId, workspace: workspace)
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            await refreshAllScopes(scopes: ["rooms"])
            guard generation == hubGeneration, workspace === currentWorkspace else { return }
            showToast(TownL10n.string("room_admin_toast_saved", language: languagePreference))
        }
    }

    public func renameCustomSection(_ section: RoomCustomSectionDTO, newName: String) async {
        guard let workspace = currentWorkspace else { return }
        await renameCustomSection(section, newName: newName, workspace: workspace)
    }

    func renameCustomSection(_ section: RoomCustomSectionDTO, newName: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let clean = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.section.rename",
            payload: .object([
                "section_id": .string(section.id),
                "name": .string(clean),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            await refreshAllScopes(scopes: ["rooms"])
        }
    }

    public func moveCustomSection(_ section: RoomCustomSectionDTO, direction: Int) async {
        guard let workspace = currentWorkspace else { return }
        await moveCustomSection(section, direction: direction, workspace: workspace)
    }

    func moveCustomSection(_ section: RoomCustomSectionDTO, direction: Int, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.section.move",
            payload: .object([
                "section_id": .string(section.id),
                "direction": .integer(Int64(direction)),
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return }
        if resp.ok {
            await refreshAllScopes(scopes: ["rooms"])
        }
    }

    public func fetchRoomContextTelemetry(roomId: String) async -> RoomContextTelemetryResponseDTO? {
        guard let workspace = currentWorkspace else { return nil }
        return await fetchRoomContextTelemetry(roomId: roomId, workspace: workspace)
    }

    func fetchRoomContextTelemetry(roomId: String, workspace: WorkspaceLease) async -> RoomContextTelemetryResponseDTO? {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return nil }
        let resp = await dispatchWorkspace(
            type: "rooms.contextTelemetry",
            payload: .object(["room_id": .string(roomId)]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return nil }
        if resp.ok, let decoded = try? resp.data?.decode(RoomContextTelemetryResponseDTO.self) {
            return decoded
        }
        return nil
    }

    public func fetchLocalJuryGuard() async -> JuryMemoryGuardStatusDTO? {
        guard let workspace = currentWorkspace else { return nil }
        return await fetchLocalJuryGuard(workspace: workspace)
    }

    func fetchLocalJuryGuard(workspace: WorkspaceLease) async -> JuryMemoryGuardStatusDTO? {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return nil }
        let resp = await dispatchWorkspace(type: "rooms.juryGuard", payload: .object([:]), workspace: workspace)
        guard workspace === currentWorkspace, resp.ok else { return nil }
        return try? resp.data?.decode(JuryMemoryGuardStatusDTO.self)
    }

    public func runLocalJuryDebate(roomId: String, topic: String) async -> LocalArenaDebateResponseDTO? {
        guard let workspace = currentWorkspace else { return nil }
        return await runLocalJuryDebate(roomId: roomId, topic: topic, workspace: workspace)
    }

    func runLocalJuryDebate(roomId: String, topic: String, workspace: WorkspaceLease) async -> LocalArenaDebateResponseDTO? {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return nil }
        let cleanTopic = topic.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTopic.isEmpty else { return nil }
        let resp = await dispatchWorkspace(
            type: "rooms.juryDebate",
            payload: .object([
                "room_id": .string(roomId),
                "topic": .string(cleanTopic),
                "rounds": .integer(2),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return nil }
        guard resp.ok else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? "Jury debate failed", isError: true)
            return nil
        }
        return try? resp.data?.decode(LocalArenaDebateResponseDTO.self)
    }

    @discardableResult
    public func postLocalJuryVerdict(roomId: String, verdictCard: JuryVerdictCardDTO) async -> Bool {
        guard let workspace = currentWorkspace else { return false }
        return await postLocalJuryVerdict(roomId: roomId, verdictCard: verdictCard, workspace: workspace)
    }

    @discardableResult
    func postLocalJuryVerdict(roomId: String, verdictCard: JuryVerdictCardDTO, workspace: WorkspaceLease) async -> Bool {
        guard workspace === currentWorkspace, workspace.scope == nil || canUseWorkspaceNetwork else { return false }
        guard let encoded = try? JSONValue.from(verdictCard) else { return false }
        let generation = hubGeneration
        let resp = await dispatchWorkspace(
            type: "rooms.juryVerdict",
            payload: .object([
                "room_id": .string(roomId),
                "verdict_card": encoded,
            ]),
            workspace: workspace
        )
        guard generation == hubGeneration, workspace === currentWorkspace else { return false }
        if resp.ok || core.demoMode {
            showToast(TownL10n.string("ios_w9_jury_posted_toast", language: languagePreference))
            await refreshRoomDetail(roomId: roomId, loadFromServer: true)
            return true
        }
        showToast(CoreErrorSanitizer.sanitize(resp.message) ?? "Failed to post verdict", isError: true)
        return false
    }
}
