import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import PhotosUI
import SwiftUI
import UIKit

public struct RoomChatView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let roomId: String
    public let showBackButton: Bool
    public let onBackOverride: (() -> Void)?

    let botID: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AccessibilityFocusState private var countFocused: Bool
    @State private var drawerOpen = false
    @State private var draftText: String = ""
    @State private var scrollState = ChatScrollState()
    @State private var hasInitialScrolled = false
    @State private var lastSeenMessageCount = 0
    @State private var replyTarget: MessageDTO?
    @State private var showTargetComputerPicker = false
    @State private var pendingTargetComputerSwitch: PendingTargetComputerSwitch?
    @State private var actionTarget: ScopedWorkspaceTarget<MessageDTO>?
    @State private var excerptTarget: ScopedWorkspaceTarget<MessageDTO>?
    @State private var forwardTarget: ScopedWorkspaceTarget<MessageDTO>?
    @State private var routineTarget: ScopedWorkspaceTarget<MessageDTO>?
    @State private var lightboxItem: AttachmentContent?
    @State private var shareFile: AttachmentContent?
    @State private var pickerWorkspace: WorkspaceLease?
    @State private var attachSheetWorkspace: WorkspaceLease?
    @State private var showPhotoPicker = false
    @State private var selectedPhotoItem: PhotosPickerItem?
    @State private var showDocumentPicker = false
    @State private var skillPickerWorkspace: WorkspaceLease?
    @State private var skillPickerInitialQuery = ""
    @State private var inspectorWorkspace: WorkspaceLease?
    @State private var contextTelemetryWorkspace: WorkspaceLease?
    @State private var localJuryWorkspace: WorkspaceLease?
    @State private var instantReplayWorkspace: WorkspaceLease?
    @State private var leaveConfirmTarget: RoomLeaveConfirmation?
    @State private var expandedThinkingIds: Set<String> = []
    @State private var highlightedMessageId: String?
    @State private var htmlPreviewTarget: ScopedWorkspaceTarget<HtmlPreviewTarget>?
    @State private var saveSnippetTarget: ScopedWorkspaceTarget<MessageDTO>?

    private struct RoomLoad: Equatable {
        let room: String
        let workspace: UUID?
    }

    public init(
        store: LingerAppStore,
        roomId: String,
        showBackButton: Bool = true,
        onBackOverride: (() -> Void)? = nil,
        botID: String? = nil
    ) {
        self.store = store
        self.roomId = roomId
        self.showBackButton = showBackButton
        self.onBackOverride = onBackOverride
        self.botID = botID
    }

    private var detail: RoomDetailScopeDTO {
        store.roomDetail(for: roomId)
    }

    private var room: RoomListItemDTO? {
        detail.room ?? store.roomsScope.rooms.first { $0.id == roomId }
    }

    private var currentActorId: String {
        let id = store.core.currentActorId()
        return id.isEmpty && store.core.demoMode ? "act_alex" : id
    }

    private var messagesWithStream: [MessageDTO] {
        var list = detail.messages
        if let streaming = store.streamingMessageByRoom[roomId],
           !list.contains(where: { $0.id == streaming.id })
        {
            list.append(streaming)
        }
        return list
    }

    private var isThreadView: Bool {
        if let room { return !(room.parentRoomId?.isEmpty ?? true) || room.isThread }
        return store.hub.pending.contains { $0.roomId == roomId && !($0.parentRoomId?.isEmpty ?? true) }
    }

    private var parentRoomName: String? {
        guard let pid = room?.parentRoomId, !pid.isEmpty else { return nil }
        return store.roomsScope.rooms.first { $0.id == pid }?.name ?? pid
    }

    private var mentionableMembers: [ActorRefDTO] {
        var combined: [ActorRefDTO] = []
        if let members = room?.memberPreview {
            combined.append(contentsOf: members)
        }
        if let peer = room?.directPeer, !combined.contains(where: { $0.id == peer.id }) {
            combined.append(peer)
        }
        return combined.filter { !$0.displayName.isEmpty && $0.id != currentActorId }
    }

    private var currentBot: HubBot? {
        let hub = store.hub
        if let botID {
            return hub.bots.first {
                $0.id == botID && ($0.mainRoomID == roomId || $0.rooms.contains { $0.id == roomId }
                    || $0.requests.contains { $0.roomId == roomId } || $0.activeRuns.contains { $0.roomId == roomId })
            }
        }
        if let peer = room?.directPeer { return hub.bot(for: peer, in: roomId) }
        if let single = hub.bot(in: roomId) { return single }
        let requesting = hub.waitingBots.filter { $0.requests.contains { $0.roomId == roomId } }
        return requesting.count == 1 ? requesting.first : nil
    }

    private func openTabs(for bot: HubBot) -> [RoomListItemDTO] {
        let closed = store.closedSessions[bot.id, default: []]
        return bot.rooms.filter { $0.id == roomId || !closed.contains($0.id) }
    }

    private func setDrawer(_ open: Bool) {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.21)) { drawerOpen = open }
        if !open { countFocused = true }
    }

    private func workspaceSheetBinding<Value>(
        _ target: Binding<ScopedWorkspaceTarget<Value>?>
    ) -> Binding<ScopedWorkspaceTarget<Value>?> {
        Binding(
            get: {
                guard let current = target.wrappedValue, current.isCurrent(in: store) else { return nil }
                return current
            },
            set: { target.wrappedValue = $0 }
        )
    }

    private func workspaceLeaseBinding(
        _ lease: Binding<WorkspaceLease?>
    ) -> Binding<WorkspaceLease?> {
        Binding(
            get: {
                guard let current = lease.wrappedValue, current === store.currentWorkspace else { return nil }
                return current
            },
            set: { lease.wrappedValue = $0 }
        )
    }

    public var body: some View {
        let workspace = store.attachmentWorkspace
        let currentWorkspace = store.currentWorkspace
        VStack(spacing: 0) {
            chatHeader(workspace: currentWorkspace)
            if !store.effectiveOnline {
                offlineNoticeStrip
            }

            if isThreadView, let pid = room?.parentRoomId, let pName = parentRoomName {
                threadParentBanner(parentId: pid, parentName: pName, workspace: currentWorkspace)
            }

            if let bannerRun = store.chatBannerRun(forRoomId: roomId) {
                RunWatchChatBanner(
                    run: bannerRun,
                    botName: store.hub.bot(for: bannerRun, in: roomId)?.name,
                    busy: store.runWatchBusyByRunId[bannerRun.id] == true,
                    onOpenRunWatch: {
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        store.openRunWatchFromChat(roomId: roomId, runId: bannerRun.id)
                    },
                    onResume: {
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        Task {
                            await store.resumeInterruptedRun(roomId: roomId, runId: bannerRun.id, workspace: currentWorkspace)
                        }
                    }
                )
            } else if store.isStreamingOrRunning(roomId: roomId) {
                activeRunProgressBanner(workspace: currentWorkspace)
            } else if let run = LiveRunsOrdering.roomSummary(detail.runStatuses, roomId: roomId) {
                let name = store.hub.bot(for: run, in: roomId)?.name ?? run.agent.displayName
                runSummary(run, agent: sanitizeCliActionSingleLine(name, maxScalars: 80))
                    .padding(.horizontal, 16).padding(.vertical, 6)
            }

            timelineArea(workspace: currentWorkspace)

            if room?.isArchived == true {
                readOnlyNoticeBanner(
                    text: TownL10n.string("chat_actions_archived_banner", language: language),
                    actionTitle: TownL10n.string("room_admin_inspector_open_action", language: language)
                ) {
                    guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                    inspectorWorkspace = currentWorkspace
                }
            } else if room?.isLeft == true, let rm = room {
                readOnlyNoticeBanner(
                    text: TownL10n.string("chat_actions_left_banner", language: language),
                    actionTitle: TownL10n.string("participation_swipe_rejoin", language: language)
                ) {
                    guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                    Task { await store.setRoomParticipation(rm, status: "joined", workspace: currentWorkspace) }
                }
            } else {
                ChatComposerView(
                    store: store,
                    roomId: roomId,
                    room: room,
                    mentionableMembers: mentionableMembers,
                    skills: store.libraryScope.skillManifests,
                    uploads: store.pendingUploads(for: roomId),
                    replyTarget: replyTarget,
                    retractedNotice: store.retractedNoticesByRoom[roomId],
                    targetComputers: store.targetComputers,
                    selectedTargetComputerId: store.selectedTargetComputerId(for: roomId),
                    targetComputerProblem: store.targetComputerProblem(for: roomId),
                    targetComputerNoticeDismissed: store.targetComputerNoticeDismissedByRoom.contains(roomId),
                    isStreaming: store.isStreamingOrRunning(roomId: roomId),
                    draft: $draftText,
                    onDraftChange: {
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        store.updateDraft(roomId: roomId, text: $0, workspace: currentWorkspace)
                    },
                    onClearReply: {
                        replyTarget = nil
                        if let currentWorkspace, currentWorkspace === store.currentWorkspace {
                            store.clearReplyQuote(roomId: roomId, workspace: currentWorkspace)
                            draftText = store.draftText(for: roomId)
                        }
                    },
                    onDismissRetractedNotice: {
                        store.dismissRetractedQuoteNotice(roomId: roomId)
                    },
                    onOpenTargetComputerPicker: {
                        if let currentWorkspace, currentWorkspace === store.currentWorkspace {
                            Task { await store.refreshTargetComputers(workspace: currentWorkspace) }
                        }
                        showTargetComputerPicker = true
                    },
                    onDismissTargetComputerNotice: {
                        store.dismissTargetComputerNotice(roomId: roomId)
                    },
                    onRetryTargetComputer: {
                        if let currentWorkspace, currentWorkspace === store.currentWorkspace {
                            Task { await store.revalidateTargetComputerOutbox(roomId: roomId, workspace: currentWorkspace) }
                        }
                    },
                    onOpenAttach: {
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        pickerWorkspace = workspace
                        attachSheetWorkspace = currentWorkspace
                    },
                    onOpenSkillPicker: { q in
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        skillPickerInitialQuery = q
                        skillPickerWorkspace = currentWorkspace
                    },
                    onCancelOrRemoveUpload: { localId in
                        Task {
                            guard let workspace, workspace === store.attachmentWorkspace else { return }
                            await store.cancelOrRemoveUpload(roomId: roomId, localId: localId)
                        }
                    },
                    onRetryUpload: { localId in
                        Task {
                            guard let workspace, workspace === store.attachmentWorkspace else { return }
                            await store.retryUpload(roomId: roomId, localId: localId)
                        }
                    },
                    onSend: {
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        if store.targetComputerProblem(for: roomId) != nil {
                            Task { await store.refreshTargetComputers(workspace: currentWorkspace) }
                            return
                        }
                        let textToSend = draftText
                        let replyId = replyTarget?.id
                        draftText = ""
                        replyTarget = nil
                        scrollState.jumpToLatest()
                        Task {
                            guard currentWorkspace === store.currentWorkspace else { return }
                            await store.sendMessage(roomId: roomId, text: textToSend, replyToId: replyId, workspace: currentWorkspace)
                            guard currentWorkspace === store.currentWorkspace else { return }
                            draftText = store.draftText(for: roomId)
                            replyTarget = store.draftReplies[roomId]
                        }
                    },
                    onStopGenerating: {
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        let capturedRunId = store.activeStopTargetRun(forRoomId: roomId)?.runId
                        let capturedEpoch = store.runStopVisitEpoch
                        Task {
                            await store.stopGenerating(
                                roomId: roomId,
                                targetRunId: capturedRunId,
                                expectedRequestId: nil,
                                visitEpoch: capturedEpoch,
                                workspace: currentWorkspace
                            )
                        }
                    },
                    onStopTarget: { targetRunId, expectedRequestId, visitEpoch in
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        Task {
                            await store.stopGenerating(
                                roomId: roomId,
                                targetRunId: targetRunId,
                                expectedRequestId: expectedRequestId,
                                visitEpoch: visitEpoch,
                                workspace: currentWorkspace
                            )
                        }
                    },
                    onStartVoice: {
                        guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
                        Task { await store.startVoiceCall(roomId: roomId, workspace: currentWorkspace) }
                    }
                )
            }
        }
        .background(colors.canvasChat.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .accessibilityHidden(drawerOpen)
        .overlay {
            if drawerOpen, currentWorkspace != nil, let bot = currentBot {
                SessionDrawer(store: store, bot: bot, rooms: openTabs(for: bot), current: roomId) {
                    setDrawer(false)
                }
            }
        }
        .onChange(of: currentBot?.id) { _, _ in if drawerOpen { setDrawer(false) } }
        .onChange(of: replyTarget?.id) { _, _ in
            if replyTarget == nil || store.currentWorkspace != nil {
                store.draftReplies[roomId] = replyTarget
            }
        }
        .targetComputerPresentations(
            store: store,
            roomId: roomId,
            draftText: draftText,
            replyTarget: replyTarget,
            showPicker: $showTargetComputerPicker,
            pendingSwitch: $pendingTargetComputerSwitch
        )
        .onAppear {
            replyTarget = store.draftReplies[roomId]
            draftText = store.draftText(for: roomId)
            store.reconcileRunStopRetryState(forRoomId: roomId)
        }
        .onDisappear {
            store.leaveRunStopSurface(roomId: roomId)
        }
        .onChange(of: store.activeStopTargetRun(forRoomId: roomId)?.runId) { _, _ in
            store.reconcileRunStopRetryState(forRoomId: roomId)
        }
        .onChange(of: store.draftRevision) { _, _ in
            let latest = store.draftText(for: roomId)
            if latest != draftText {
                draftText = latest
            }
            let latestReply = store.draftReplies[roomId]
            if latestReply?.id != replyTarget?.id {
                replyTarget = latestReply
            }
            let retracted = store.retractedMessageIdsByRoom[roomId] ?? []
            if !retracted.isEmpty {
                if let target = actionTarget, retracted.contains(target.value.id) { actionTarget = nil }
                if let target = excerptTarget, retracted.contains(target.value.id) { excerptTarget = nil }
                if let target = forwardTarget, retracted.contains(target.value.id) { forwardTarget = nil }
                if let target = routineTarget, retracted.contains(target.value.id) { routineTarget = nil }
                if let target = saveSnippetTarget, retracted.contains(target.value.id) { saveSnippetTarget = nil }
            }
        }
        .task(id: RoomLoad(room: roomId, workspace: currentWorkspace?.id)) {
            draftText = store.draftText(for: roomId)
            guard let currentWorkspace, currentWorkspace === store.currentWorkspace else { return }
            await store.refreshRoomDetail(roomId: roomId, loadFromServer: false)
            guard currentWorkspace === store.currentWorkspace, !Task.isCancelled else { return }
            await store.refreshPinnedMessages(roomId: roomId)
            guard currentWorkspace === store.currentWorkspace, !Task.isCancelled else { return }
            applyDebugChatLaunchHooks()
        }
        .onChange(of: currentWorkspace?.id) { _, _ in
            drawerOpen = false
            leaveConfirmTarget = nil
            replyTarget = nil
            showTargetComputerPicker = false
            pendingTargetComputerSwitch = nil
            actionTarget = nil
            excerptTarget = nil
            forwardTarget = nil
            routineTarget = nil
            saveSnippetTarget = nil
            htmlPreviewTarget = nil
            attachSheetWorkspace = nil
            skillPickerWorkspace = nil
            inspectorWorkspace = nil
            contextTelemetryWorkspace = nil
            localJuryWorkspace = nil
            instantReplayWorkspace = nil
        }
        .onChange(of: workspace?.id) { _, _ in
            lightboxItem = nil
            shareFile = nil
            pickerWorkspace = nil
            attachSheetWorkspace = nil
            showPhotoPicker = false
            selectedPhotoItem = nil
            showDocumentPicker = false
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $selectedPhotoItem, matching: .images)
        .onChange(of: selectedPhotoItem) { _, newItem in
            guard let newItem, let pickerWorkspace, pickerWorkspace === store.attachmentWorkspace else { return }
            selectedPhotoItem = nil
            Task {
                let data = try? await newItem.loadTransferable(type: Data.self)
                guard pickerWorkspace === store.attachmentWorkspace else { return }
                if let data {
                    let filename = "photo-\(Int(Date().timeIntervalSince1970)).jpg"
                    await store.stageAndUploadAttachment(
                        roomId: roomId,
                        data: data,
                        rawFilename: filename,
                        mediaType: "image/jpeg"
                    )
                } else {
                    store.showToast(TownL10n.string("chat_actions_upload_read_failed", language: language), isError: true)
                }
            }
        }
        .sheet(isPresented: $showDocumentPicker) {
            DocumentPickerSheet { [pickerWorkspace] data, filename, mime in
                Task {
                    guard let pickerWorkspace, pickerWorkspace === store.attachmentWorkspace else { return }
                    await store.stageAndUploadAttachment(
                        roomId: roomId,
                        data: data,
                        rawFilename: filename,
                        mediaType: mime
                    )
                }
            }
        }
        .sheet(item: workspaceLeaseBinding($attachSheetWorkspace)) { sheetWorkspace in
            ComposerAttachSheet(
                store: store,
                room: room,
                skills: store.libraryScope.skillManifests,
                onInsertMention: { name in
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    let updated = MentionPickerLogic.insertMention(into: draftText, displayName: name)
                    draftText = updated
                    store.updateDraft(roomId: roomId, text: updated, workspace: sheetWorkspace)
                },
                onInsertSkill: { skill in
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    let updated = SkillPickerLogic.insertSkill(into: draftText, skill: skill)
                    draftText = updated
                    store.updateDraft(roomId: roomId, text: updated, workspace: sheetWorkspace)
                },
                onOpenSkillPicker: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    skillPickerInitialQuery = ""
                    skillPickerWorkspace = sheetWorkspace
                },
                onPickPhoto: {
                    guard sheetWorkspace === store.currentWorkspace,
                          pickerWorkspace != nil,
                          pickerWorkspace === store.attachmentWorkspace else { return }
                    showPhotoPicker = true
                },
                onPickFile: {
                    guard sheetWorkspace === store.currentWorkspace,
                          pickerWorkspace != nil,
                          pickerWorkspace === store.attachmentWorkspace else { return }
                    showDocumentPicker = true
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceLeaseBinding($skillPickerWorkspace)) { sheetWorkspace in
            SkillPickerSheet(skills: store.libraryScope.skillManifests, initialQuery: skillPickerInitialQuery) { skill in
                guard sheetWorkspace === store.currentWorkspace else { return }
                let activeQ = SkillPickerLogic.findActiveSlashQuery(in: draftText)
                let updated = SkillPickerLogic.insertSkill(into: draftText, skill: skill, activeQuery: activeQ)
                draftText = updated
                store.updateDraft(roomId: roomId, text: updated, workspace: sheetWorkspace)
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceSheetBinding($actionTarget)) { target in
            let msg = target.value
            let sheetWorkspace = target.workspace
            let isOwn = !currentActorId.isEmpty && msg.author.id == currentActorId
            MessageActionsSheet(
                message: msg,
                currentActorId: currentActorId,
                isPinned: store.isMessagePinned(roomId: roomId, messageId: msg.id),
                isThreadView: isThreadView,
                isOwnMessage: isOwn,
                canDraftRoutine: msg.canStartRoutine(room: room, actorId: currentActorId),
                onReact: { reactionId in
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    Task { await store.toggleMessageReaction(roomId: roomId, message: msg, reactionId: reactionId, workspace: sheetWorkspace) }
                },
                onReplyQuote: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    store.stageReplyQuote(roomId: roomId, message: msg, workspace: sheetWorkspace)
                    replyTarget = store.draftReplies[roomId]
                    draftText = store.draftText(for: roomId)
                },
                onReplyInThread: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    Task { await store.openOrCreateThread(roomId: roomId, message: msg, workspace: sheetWorkspace) }
                },
                onTogglePin: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    Task { await store.togglePinMessage(roomId: roomId, messageId: msg.id, workspace: sheetWorkspace) }
                },
                onForward: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    forwardTarget = ScopedWorkspaceTarget(value: msg, workspace: sheetWorkspace)
                },
                onDraftRoutine: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    routineTarget = ScopedWorkspaceTarget(value: msg, workspace: sheetWorkspace)
                },
                onSaveToHelper: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    saveSnippetTarget = ScopedWorkspaceTarget(value: msg, workspace: sheetWorkspace)
                },
                onPinAsLiveCard: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    Task { await store.pinMessageAsCard(roomId: roomId, message: msg, workspace: sheetWorkspace) }
                },
                onCreateCommuteCard: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    store.openCommuteCreatorFromMessage(roomId: roomId, message: msg, workspace: sheetWorkspace)
                },
                onCopyFull: {
                    Self.copyMessageTextIfCurrent(msg.displayText, workspace: sheetWorkspace, in: store, language: language)
                },
                onCopyExcerpt: {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    excerptTarget = ScopedWorkspaceTarget(value: msg, workspace: sheetWorkspace)
                },
                onEditResend: isOwn ? {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    draftText = msg.displayText
                    store.updateDraft(roomId: roomId, text: msg.displayText, workspace: sheetWorkspace)
                    if msg.sendFailed {
                        store.removeLocalMessage(roomId: roomId, messageId: msg.id, workspace: sheetWorkspace)
                    }
                } : nil,
                onDeleteLocal: msg.sendFailed ? {
                    guard sheetWorkspace === store.currentWorkspace else { return }
                    store.removeLocalMessage(roomId: roomId, messageId: msg.id, workspace: sheetWorkspace)
                } : nil
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceSheetBinding($excerptTarget)) { target in
            MessageExcerptCopySheet(text: target.value.displayText) {
                guard target.workspace === store.currentWorkspace else { return }
                store.showToast(TownL10n.string("common_copied", language: language))
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceSheetBinding($forwardTarget)) { target in
            let msg = target.value
            let sheetWorkspace = target.workspace
            ForwardRoomPickerSheet(store: store, currentRoomId: roomId) { dest in
                guard sheetWorkspace === store.currentWorkspace else { return }
                Task { await store.forwardMessage(fromRoomId: roomId, messageId: msg.id, toRoom: dest, workspace: sheetWorkspace) }
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceSheetBinding($routineTarget)) { target in
            if let rm = room, target.isCurrent(in: store) {
                // HARD REDLINE: passes ONLY room, NEVER message text or attachment content!
                ChatRoutineSheet(store: store, room: rm, workspace: target.workspace)
                    .environment(\.townColors, colors)
                    .environment(\.townLanguage, language)
            }
        }
        #if DEBUG
        .onChange(of: store.debugRoutineMessageId) { _, next in
            guard let next else { return }
            store.debugRoutineMessageId = nil
            if next == "__dismiss__" {
                routineTarget = nil
            } else if let msg = messagesWithStream.first(where: { $0.id == next }),
                      let currentWorkspace = store.currentWorkspace
            {
                routineTarget = ScopedWorkspaceTarget(value: msg, workspace: currentWorkspace)
            }
        }
        #endif
        .sheet(item: workspaceSheetBinding($saveSnippetTarget)) { target in
            let msg = target.value
            SaveSnippetToHelperSheet(
                store: store,
                roomId: roomId,
                messageId: msg.id,
                snippetText: msg.displayText,
                defaultCitation: room?.name ?? "",
                workspace: target.workspace
            ) {
                saveSnippetTarget = nil
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceLeaseBinding($inspectorWorkspace)) { sheetWorkspace in
            RoomInspectorView(store: store, roomId: roomId, workspace: sheetWorkspace) { targetMessageId in
                guard sheetWorkspace === store.currentWorkspace else { return }
                store.requestMessageFocus(roomId: roomId, messageId: targetMessageId)
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceLeaseBinding($contextTelemetryWorkspace)) { sheetWorkspace in
            RoomContextTelemetrySheet(store: store, roomId: roomId, workspace: sheetWorkspace)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceLeaseBinding($localJuryWorkspace)) { sheetWorkspace in
            LocalJurySheet(store: store, roomId: roomId, workspace: sheetWorkspace)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .sheet(item: workspaceLeaseBinding($instantReplayWorkspace)) { sheetWorkspace in
            InstantReplaySheet(store: store, roomId: roomId, workspace: sheetWorkspace)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .fullScreenCover(item: $lightboxItem) { content in
            if content.workspace === store.attachmentWorkspace {
                ImageLightboxView(store: store, content: content) {
                    store.showToast(TownL10n.string("ios_lightbox_saved_toast", language: language))
                }
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(item: $shareFile) { content in
            if content.workspace === store.attachmentWorkspace {
                ActivityShareSheet(content: content)
            }
        }
        .sheet(item: workspaceSheetBinding($htmlPreviewTarget)) { target in
            SandboxedHTMLPreviewSheet(target: target.value) {
                htmlPreviewTarget = nil
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.mailCanvasDocumentId != nil
                        && store.mailCanvasWorkspace != nil
                        && store.mailCanvasWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.closeMailCanvas() } }
            )
        ) {
            if let docId = store.mailCanvasDocumentId,
               let sheetWorkspace = store.mailCanvasWorkspace,
               sheetWorkspace === store.currentWorkspace
            {
                MailCanvasReviewSheet(
                    documentId: docId,
                    mail: store.mailCanvasState,
                    loading: store.mailCanvasLoading,
                    busy: store.mailCanvasBusy,
                    error: store.mailCanvasError,
                    onRetry: {
                        guard sheetWorkspace === store.currentWorkspace else { return }
                        Task { await store.openMailCanvas(documentId: docId, workspace: sheetWorkspace) }
                    },
                    onSend: {
                        guard sheetWorkspace === store.currentWorkspace else { return }
                        Task { await store.sendActiveMailCanvas(workspace: sheetWorkspace) }
                    },
                    onDecline: {
                        guard sheetWorkspace === store.currentWorkspace else { return }
                        Task { await store.declineActiveMailCanvas(workspace: sheetWorkspace) }
                    },
                    onDismiss: { store.closeMailCanvas() }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .confirmationDialog(
            TownL10n.format("participation_leave_title", language: language, leaveConfirmTarget?.room.name ?? ""),
            isPresented: Binding(
                get: {
                    guard let target = leaveConfirmTarget else { return false }
                    return target.isCurrent(in: store)
                },
                set: { if !$0 { leaveConfirmTarget = nil } }
            ),
            titleVisibility: .visible,
            presenting: leaveConfirmTarget
        ) { target in
            Button(TownL10n.string("participation_leave_confirm", language: language), role: .destructive) {
                leaveConfirmTarget = nil
                guard target.isCurrent(in: store) else { return }
                Task { await target.confirm(in: store) }
            }
            Button(TownL10n.string("common_cancel", language: language), role: .cancel) {
                leaveConfirmTarget = nil
            }
        } message: { _ in
            Text(TownL10n.string("participation_leave_body", language: language))
        }
    }

    // MARK: - Header & Banners

    private func chatHeader(workspace: WorkspaceLease?) -> some View {
        let bot = currentBot
        let tabs = bot.map { openTabs(for: $0) } ?? []
        let hasTabs = !tabs.isEmpty && onBackOverride == nil
        let fallback = TownL10n.string(isThreadView ? "chat_actions_thread_title" : "rooms_title", language: language)
        let roomName = room?.name.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let title = roomName.isEmpty ? fallback : roomName
        return VStack(spacing: 0) {
            HStack(spacing: 0) {
                if showBackButton {
                    HubBackButton(onBack: onBackOverride,
                                  labelKey: store.activeTab == .live ? "ios_live_return_live_a11y" : "chat_back_a11y",
                                  drawerOpen: drawerOpen)
                }
                Button {
                    guard let workspace, workspace === store.currentWorkspace else { return }
                    inspectorWorkspace = workspace
                } label: {
                    VStack(spacing: 2) {
                        Text(bot?.name ?? title)
                            .font(TownTypography.subScreenTitle)
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        let status = store.hubStatus(roomId)
                        Text(bot == nil || room?.isDirect == true ? status : [title, status].joined(separator: " · "))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .frame(maxWidth: .infinity, minHeight: TownSpacing.touchTarget)
                    .padding(.leading, hasTabs ? 32 : 0)
                    .contentShape(Rectangle())
                }.buttonStyle(.plain)
                chatMenu(workspace: workspace)
                if hasTabs {
                    Button { setDrawer(true) } label: {
                        Text(tabs.count.formatted())
                            .font(TownTypography.badge.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(colors.ink)
                            .frame(minWidth: 24, minHeight: 24)
                            .padding(.horizontal, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .stroke(colors.borderStrong, lineWidth: 0.75)
                                    )
                            )
                            .frame(minWidth: TownSpacing.touchTarget, minHeight: TownSpacing.touchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityFocused($countFocused)
                    .accessibilityIdentifier("chat.sessions")
                    .accessibilityLabel(store.hubText("sessions"))
                    .accessibilityValue(tabs.count.formatted())
                }
            }
            .foregroundStyle(colors.ink)
            .padding(.horizontal, 5)
            .padding(.vertical, 3)
            .background(colors.canvasChat)
            TownHairline(color: colors.dividerInset)
        }
    }

    private func chatMenu(workspace: WorkspaceLease?) -> some View {
            Menu {
                Button {
                    guard let workspace, workspace === store.currentWorkspace else { return }
                    inspectorWorkspace = workspace
                } label: {
                    Label(TownL10n.string("room_admin_inspector_open_action", language: language), systemImage: "info.circle")
                }

                Button {
                    store.toggleInterfaceMode()
                } label: {
                    Label(
                        TownL10n.string(
                            store.layoutPolicy.isEveryday ? "mode_switch_to_engineering" : "mode_switch_to_everyday",
                            language: language
                        ),
                        systemImage: store.layoutPolicy.isEveryday ? "wrench.and.screwdriver" : "sparkles"
                    )
                }

                if store.layoutPolicy.showContextTelemetryMenu {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        contextTelemetryWorkspace = workspace
                    } label: {
                        Label(TownL10n.string("ios_w9_room_context_title", language: language), systemImage: "gauge.medium")
                    }
                }

                if store.experimentalFeaturesSession.isEffectiveEnabled(.localJury, simpleMode: store.isSimpleMode) || store.core.demoMode {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        localJuryWorkspace = workspace
                    } label: {
                        Label(TownL10n.string("ios_w9_jury_title", language: language), systemImage: "scale.3d")
                    }
                }

                if store.experimentalFeaturesSession.isEffectiveEnabled(.instantReplay, simpleMode: store.isSimpleMode) || store.core.demoMode {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        instantReplayWorkspace = workspace
                    } label: {
                        Label(TownL10n.string("ios_w9_replay_menu_title", language: language), systemImage: "arrow.counterclockwise.circle")
                    }
                }

                Button {
                    guard let workspace, workspace === store.currentWorkspace else { return }
                    Task { await store.startVoiceCall(roomId: roomId, workspace: workspace) }
                } label: {
                    Label(TownL10n.string("chat_options_voice", language: language), systemImage: "waveform")
                }

                if let rm = room {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.toggleRoomPin(rm, workspace: workspace) }
                    } label: {
                        Label(
                            TownL10n.string(rm.isPinned ? "chat_options_unpin" : "chat_options_pin", language: language),
                            systemImage: rm.isPinned ? "pin.slash" : "pin"
                        )
                    }

                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.markRoomRead(rm.id, workspace: workspace) }
                    } label: {
                        Label(TownL10n.string("chat_options_mark_read", language: language), systemImage: "checkmark.circle")
                    }

                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        store.toggleRoomMute(rm, workspace: workspace)
                    } label: {
                        let muted = store.mutedRoomIds.contains(rm.id)
                        Label(
                            TownL10n.string(muted ? "ios_rooms_unmute_action" : "ios_rooms_mute_action", language: language),
                            systemImage: muted ? "bell" : "bell.slash"
                        )
                    }

                    Divider()

                    Button(role: rm.isLeft ? nil : .destructive) {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        if rm.isLeft {
                            Task { await store.setRoomParticipation(rm, status: "joined", workspace: workspace) }
                        } else {
                            leaveConfirmTarget = RoomLeaveConfirmation(room: rm, workspace: workspace)
                        }
                    } label: {
                        Label(
                            TownL10n.string(rm.isLeft ? "participation_rejoin_action" : "participation_leave_action", language: language),
                            systemImage: rm.isLeft ? "arrow.uturn.left" : "rectangle.portrait.and.arrow.right"
                        )
                    }
                }
            } label: {
                TownIcon(.townMoreHoriz, size: 20, tint: colors.ink)
                    .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(TownL10n.string("chat_more_a11y", language: language))
    }

    private var offlineNoticeStrip: some View {
        HStack(spacing: 8) {
            Circle().fill(colors.dangerDot).frame(width: 7, height: 7)
            Text(TownL10n.string("ios_chat_offline_bar", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkSecondary)
                .lineLimit(2)
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(colors.dangerSoft)
    }

    private func threadParentBanner(parentId: String, parentName: String, workspace: WorkspaceLease?) -> some View {
        Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            Task { await store.openRoom(parentId) }
        } label: {
            HStack(spacing: 8) {
                TownIcon(.townRooms, size: 14, tint: colors.inkMuted)
                Text(TownL10n.format("chat_actions_thread_in", language: language, parentName))
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                TownIcon(.townChevronRight, size: 13, tint: colors.inkSubtle)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)
            .background(colors.canvas)
        }
        .buttonStyle(.plain)
    }

    private func activeRunProgressBanner(workspace: WorkspaceLease?) -> some View {
        let hub = store.hub
        let activeRun = store.activeStopTargetRun(forRoomId: roomId)
        let activeName: String
        if let author = store.streamingMessageByRoom[roomId]?.author {
            activeName = hub.bot(for: author, in: roomId)?.name ?? author.displayName
        } else if let run = activeRun {
            activeName = hub.bot(for: run, in: roomId)?.name ?? run.agent.displayName
        } else {
            activeName = TownL10n.string("common_default_agent", language: language)
        }
        let matchedStop = activeRun.flatMap { run in
            store.runStopRetryState.matchesRun(roomId: roomId, runId: run.runId) ? store.runStopRetryState : nil
        }
        let stopPhase = matchedStop?.phase ?? .idle
        let stopLabel: String = {
            switch stopPhase {
            case .stopping:
                return TownL10n.string("run_stop_stopping", table: "StopRetry", language: language)
            case .retryRequired:
                return TownL10n.string("run_stop_retry_action", table: "StopRetry", language: language)
            case .idle, .stopped:
                return TownL10n.string("ios_chat_stop_label", language: language)
            }
        }()
        let capturedRunId = activeRun?.runId
        let capturedRequestId = stopPhase == .retryRequired ? matchedStop?.requestId : nil
        let capturedVisitEpoch = store.runStopVisitEpoch
        return VStack(spacing: 0) {
            HStack(spacing: 8) {
                Circle()
                    .fill(colors.warn)
                    .frame(width: 7, height: 7)
                Text(TownL10n.format("ios_chat_streaming_status", language: language, activeName))
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Button {
                    guard stopPhase != .stopping, let workspace, workspace === store.currentWorkspace else { return }
                    Task {
                        await store.stopGenerating(
                            roomId: roomId,
                            targetRunId: capturedRunId,
                            expectedRequestId: capturedRequestId,
                            visitEpoch: capturedVisitEpoch,
                            workspace: workspace
                        )
                    }
                } label: {
                    Text(stopLabel)
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(stopPhase == .retryRequired ? colors.onFill : colors.danger)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(stopPhase == .retryRequired ? colors.danger : colors.dangerSoft))
                        .frame(minHeight: TownSpacing.touchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(stopPhase == .stopping)
            }
            .padding(.horizontal, 16)
            .background(colors.surface)
            TownHairline(color: colors.dividerInset)
        }
    }

    private func readOnlyNoticeBanner(text: String, actionTitle: String, onAction: @escaping () -> Void) -> some View {
        HStack(spacing: 10) {
            Text(text)
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
            Spacer(minLength: 4)
            Button(action: onAction) {
                Text(actionTitle)
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.info)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(colors.canvas)
    }

    // MARK: - Timeline Stream, Pagination, Anchor Highlight & Jump-to-Latest

    private func runSummary(_ run: RoomRunStatusDTO, agent: String? = nil) -> some View {
        let code = run.status.isEmpty && run.failure != nil ? "failed" : run.status
        let status = liveRunStatusLabel(code, language: language)
        let elapsed = run.finishedAt.flatMap { TownTimestampFormatter.parseISO8601($0) }.flatMap {
            RunElapsed.label(for: run.createdAt, language: language, now: $0)
        }
        let parts = [agent, status, elapsed, run.usage?.model].compactMap { $0 }.filter { !$0.isEmpty }
        return Label(parts.joined(separator: " · "), systemImage: code == "failed" ? "exclamationmark.circle" : "clock")
            .font(.caption).foregroundStyle(colors.hubHint)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func timelineArea(workspace: WorkspaceLease?) -> some View {
        let hub = store.hub
        let history = detail.runStatuses.filter {
            $0.roomId == roomId && !$0.isActive && $0.explicitMessageSource != nil
        }
        let runs = Dictionary(grouping: history, by: { $0.explicitMessageSource?.messageId ?? "" })
        let messages = messagesWithStream
        let justNow = TownL10n.string("common_just_now", language: language)
        let messageMap = Dictionary(uniqueKeysWithValues: messages.map { ($0.id, $0) })

        return ScrollViewReader { proxy in
            ZStack(alignment: .bottom) {
                if messages.isEmpty {
                    VStack(spacing: 12) {
                        Spacer()
                        TownIcon(.townRooms, size: 32, tint: colors.inkSubtle)
                        Text(TownL10n.string("chat_empty_room", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 32)
                        Spacer()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            if detail.hasMore {
                                loadEarlierControl(firstMessageId: messages.first?.id, workspace: workspace, proxy: proxy)
                            }

                            ForEach(Array(messages.enumerated()), id: \.element.id) { index, msg in
                                let prev = index > 0 ? messages[index - 1] : nil
                                let next = index + 1 < messages.count ? messages[index + 1] : nil
                                let isDivider = shouldShowTimeDivider(
                                    index: index,
                                    prev: prev,
                                    current: msg,
                                    justNowLabel: justNow
                                )
                                let sameAuthorAsPrev = !isDivider
                                    && prev != nil
                                    && !msg.author.id.isEmpty
                                    && prev?.author.id == msg.author.id
                                    && prev?.author.kind == msg.author.kind
                                    && prev?.author.tenantId == msg.author.tenantId
                                    && prev?.card == nil
                                    && msg.card == nil
                                let isOwn = !currentActorId.isEmpty && msg.author.id == currentActorId
                                let nextStartsDivider = next != nil && shouldShowTimeDivider(
                                    index: index + 1,
                                    prev: msg,
                                    current: next!,
                                    justNowLabel: justNow
                                )
                                let showOwnTimestamp = next == nil
                                    || nextStartsDivider
                                    || next?.author.id != msg.author.id
                                    || next?.card != nil
                                let isHighlighted = highlightedMessageId == msg.id
                                let quoted = msg.replyToMessageId.flatMap { messageMap[$0] }

                                VStack(alignment: .leading, spacing: 6) {
                                    if isHighlighted {
                                        HStack(spacing: 6) {
                                            TownIcon(.townPin, size: 12, tint: colors.info)
                                            Text(TownL10n.string("graphite_located", language: language))
                                                .font(TownTypography.badge.weight(.medium))
                                                .foregroundStyle(colors.inkSecondary)
                                        }
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(
                                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                                .fill(colors.attentionSurface)
                                        )
                                    }

                                    if let actionReceipt = store.actionReceipt(for: msg) {
                                        ActionReceiptView(
                                            summary: actionReceipt,
                                            initiallyExpanded: store.debugExpandAnswerReceipts
                                        ) { targetRoomId, targetMessageId in
                                            if targetRoomId == roomId {
                                                store.requestMessageFocus(roomId: roomId, messageId: targetMessageId)
                                            } else {
                                                Task { await store.openRoom(targetRoomId, focusMessageId: targetMessageId) }
                                            }
                                        }
                                    } else if let card = msg.card, let answerReceipt = card.answerReceipt(viewerId: store.effectiveActorIdForDecisions) {
                                        AnswerReceiptBubbleView(
                                            messageId: msg.id,
                                            receipt: answerReceipt,
                                            initiallyExpanded: store.debugExpandAnswerReceipts
                                        )
                                    } else if let card = msg.card {
                                        inlineDecisionRow(message: msg, card: card, justNow: justNow, hub: hub, workspace: workspace)
                                    } else if isOwn {
                                        ownMessageRow(
                                            hub: hub,
                                            message: msg,
                                            quoted: quoted,
                                            showTimestamp: showOwnTimestamp,
                                            justNow: justNow,
                                            workspace: workspace,
                                            proxy: proxy
                                        )
                                    } else {
                                        peerMessageRow(
                                            hub: hub,
                                            message: msg,
                                            quoted: quoted,
                                            groupedWithPrevious: sameAuthorAsPrev,
                                            justNow: justNow,
                                            workspace: workspace,
                                            proxy: proxy
                                        )
                                    }
                                    ForEach(runs[msg.id] ?? []) { run in
                                        runSummary(run)
                                    }
                                }
                                .padding(.top, TownChatRhythm.topSpacing(isFirst: index == 0, groupedWithPrevious: sameAuthorAsPrev))
                                .padding(.vertical, isHighlighted ? 4 : 0)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                        .fill(isHighlighted ? colors.attentionSurface.opacity(0.55) : Color.clear)
                                        .padding(.horizontal, -6)
                                )
                                .id(msg.id)
                            }

                            // Dedicated bottom sentinel strictly controlling Jump-to-Latest visibility & target.
                            Color.clear
                                .frame(height: 1)
                                .id(ChatScrollState.bottomAnchorID)
                                .onAppear {
                                    scrollState.setAtBottom(true)
                                }
                                .onDisappear {
                                    if hasInitialScrolled {
                                        scrollState.setAtBottom(false)
                                    }
                                }
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 16)
                        .padding(.bottom, 16)
                    }
                    .scrollDismissesKeyboard(.interactively)
                }

                // Jump-to-latest pill: IMMEDIATELY hidden when at bottom; strictly scrolls down to bottom anchor.
                if scrollState.showsJumpToLatest {
                    Button {
                        let target = scrollState.jumpToLatest()
                        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.22)) {
                            proxy.scrollTo(target, anchor: .bottom)
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if scrollState.unseenBelowCount > 0 {
                                Text(TownL10n.format("chat_actions_new_messages_count", language: language, Int64(scrollState.unseenBelowCount)))
                                    .font(TownTypography.badge.weight(.semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(colors.ink)
                            }
                            TownIcon(.townChevronDown, size: 15, tint: colors.ink)
                        }
                        .padding(.horizontal, scrollState.unseenBelowCount > 0 ? 14 : 11)
                        .frame(height: 36)
                        .background(
                            Capsule()
                                .fill(colors.surfaceElevated)
                                .overlay(Capsule().stroke(colors.borderStrong, lineWidth: colors.isDark ? 0.75 : 0.5))
                                .shadow(color: Color.black.opacity(colors.isDark ? 0.0 : 0.10), radius: 6, x: 0, y: 2)
                        )
                        .frame(minWidth: TownSpacing.touchTarget, minHeight: TownSpacing.touchTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .sensoryFeedback(.selection, trigger: scrollState.isAtBottom)
                    .padding(.bottom, 8)
                    .accessibilityLabel(TownL10n.string("chat_actions_scroll_to_bottom_a11y", language: language))
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.92)))
                }
            }
            .onAppear {
                handleTimelineUpdate(messages: messages, proxy: proxy)
            }
            .onChange(of: messages.count) { _, _ in
                handleTimelineUpdate(messages: messages, proxy: proxy)
            }
            .onChange(of: store.streamingMessageByRoom[roomId]?.rawMessage) { _, _ in
                if scrollState.isAtBottom {
                    proxy.scrollTo(ChatScrollState.bottomAnchorID, anchor: .bottom)
                }
            }
            .onChange(of: store.focusCoordinator.activeRequest) { _, _ in
                consumeFocusIfNeeded(messages: messages, proxy: proxy)
            }
            .onChange(of: store.debugScrollUpTrigger) { _, _ in
                if let firstId = messages.first?.id {
                    scrollState.setAtBottom(false)
                    scrollState.observeMessages(count: messages.count, appendedDelta: 2)
                    withAnimation(.easeInOut(duration: 0.35)) {
                        proxy.scrollTo(firstId, anchor: .top)
                    }
                }
            }
            .onChange(of: store.debugJumpToLatestTrigger) { _, _ in
                let target = scrollState.jumpToLatest()
                withAnimation(.easeOut(duration: 0.32)) {
                    proxy.scrollTo(target, anchor: .bottom)
                }
            }
        }
    }

    private func loadEarlierControl(firstMessageId: String?, workspace: WorkspaceLease?, proxy: ScrollViewProxy) -> some View {
        let loading = store.isLoadingEarlierByRoom[roomId] == true
        return HStack {
            Spacer()
            Button {
                let anchorId = firstMessageId
                guard let workspace, workspace === store.currentWorkspace else { return }
                Task {
                    await store.loadEarlierMessages(roomId: roomId, workspace: workspace)
                    guard workspace === store.currentWorkspace else { return }
                    if let anchorId {
                        // Keep viewport anchored at the previously topmost message after prepending older history.
                        proxy.scrollTo(anchorId, anchor: .top)
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    if loading {
                        ProgressView().scaleEffect(0.75)
                    }
                    Text(TownL10n.string(loading ? "ios_chat_loading_earlier" : "ios_chat_load_earlier", language: language))
                        .font(TownTypography.badge.weight(.medium))
                        .foregroundStyle(colors.inkSecondary)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(
                    Capsule()
                        .fill(colors.muted)
                        .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
                )
            }
            .buttonStyle(.plain)
            .disabled(loading)
            Spacer()
        }
        .padding(.bottom, 6)
    }

    private func handleTimelineUpdate(messages: [MessageDTO], proxy: ScrollViewProxy) {
        if consumeFocusIfNeeded(messages: messages, proxy: proxy) {
            return
        }
        if store.debugScrollUpOnLaunch, let firstId = messages.first?.id {
            store.debugScrollUpOnLaunch = false
            hasInitialScrolled = true
            lastSeenMessageCount = messages.count
            scrollState.observeMessages(count: messages.count, appendedDelta: 0)
            scrollState.setAtBottom(false)
            scrollState.observeMessages(count: messages.count, appendedDelta: 2)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                proxy.scrollTo(firstId, anchor: .top)
            }
            return
        }
        guard !messages.isEmpty else {
            lastSeenMessageCount = 0
            scrollState.observeMessages(count: 0, appendedDelta: 0)
            return
        }
        if !hasInitialScrolled {
            hasInitialScrolled = true
            lastSeenMessageCount = messages.count
            scrollState.observeMessages(count: messages.count, appendedDelta: 0)
            scrollState.setAtBottom(true)
            DispatchQueue.main.async {
                proxy.scrollTo(ChatScrollState.bottomAnchorID, anchor: .bottom)
            }
            return
        }
        let delta = max(0, messages.count - lastSeenMessageCount)
        lastSeenMessageCount = messages.count
        scrollState.observeMessages(count: messages.count, appendedDelta: delta)
        if delta > 0 && scrollState.isAtBottom {
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.20)) {
                proxy.scrollTo(ChatScrollState.bottomAnchorID, anchor: .bottom)
            }
        }
    }

    @discardableResult
    private func consumeFocusIfNeeded(messages: [MessageDTO], proxy: ScrollViewProxy) -> Bool {
        guard let target = store.focusCoordinator.consumeIfPending(roomId: roomId, messages: messages) else {
            return false
        }
        hasInitialScrolled = true
        lastSeenMessageCount = messages.count
        scrollState.observeMessages(count: messages.count, appendedDelta: 0)
        highlightedMessageId = target.messageId
        let isLastMessage = messages.last?.id == target.messageId
        let scrollAnchor: UnitPoint = isLastMessage ? .bottom : .top
        if isLastMessage {
            scrollState.setAtBottom(true)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.28)) {
                proxy.scrollTo(isLastMessage ? ChatScrollState.bottomAnchorID : target.messageId, anchor: scrollAnchor)
            }
        }
        return true
    }

    // MARK: - Message Rows

    private func peerMessageRow(
        hub: BotHub,
        message: MessageDTO,
        quoted: MessageDTO?,
        groupedWithPrevious: Bool,
        justNow: String,
        workspace: WorkspaceLease?,
        proxy: ScrollViewProxy
    ) -> some View {
        let speaker = hub.bot(for: message.author, in: roomId)
        return VStack(alignment: .leading, spacing: 5) {
            if !groupedWithPrevious {
                HStack(spacing: 6) {
                    HubAuthorAvatar(store: store, actor: message.author, bot: speaker, size: 22)
                    Text(speaker?.name ?? message.author.displayName)
                        .font(TownTypography.meta.weight(.medium))
                        .foregroundStyle(colors.inkSecondary)
                    if !message.createdAt.isEmpty {
                        Text(TownTimestampFormatter.formatCompact(message.createdAt, justNowLabel: justNow))
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkSubtle)
                    }
                }
            }

            if let summary = message.thinkingSummary, !summary.isEmpty {
                thinkingDisclosure(messageId: message.id, summary: summary)
            }

            VStack(alignment: .leading, spacing: 6) {
                if let quoted {
                    quotedMessageBar(quoted, hub: hub, ink: colors.inkSecondary, muted: colors.inkMuted, proxy: proxy)
                }
                if !message.displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    TownMarkdownView(
                        markdown: message.displayText,
                        style: .peer(colors: colors),
                        mentions: message.mentionTokens,
                        onCopyCode: { _ in
                            store.showToast(TownL10n.string("common_copied", language: language))
                        }
                    )
                }
                attachments(for: message, ink: colors.ink, muted: colors.inkMuted, background: colors.muted)
                MessageDecisionSurfacesView(
                    message: message,
                    onOpenMailCanvas: { docId in
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.openMailCanvas(documentId: docId, workspace: workspace) }
                    },
                    onOpenHtmlPreview: { target in
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        htmlPreviewTarget = ScopedWorkspaceTarget(value: target, workspace: workspace)
                    }
                )
            }
            .padding(.vertical, 2)
            .contextMenu {
                messageContextMenuItems(for: message, isOwn: false, workspace: workspace)
            }
            .onLongPressGesture {
                guard let workspace, workspace === store.currentWorkspace else { return }
                actionTarget = ScopedWorkspaceTarget(value: message, workspace: workspace)
            }

            reactionsAndThreadRow(message: message, isOwn: false, workspace: workspace)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func ownMessageRow(
        hub: BotHub,
        message: MessageDTO,
        quoted: MessageDTO?,
        showTimestamp: Bool,
        justNow: String,
        workspace: WorkspaceLease?,
        proxy: ScrollViewProxy
    ) -> some View {
        let bubbleBg = colors.bubbleOwn
        let bubbleInk = colors.bubbleOwnInk

        return HStack {
            Spacer(minLength: 44)
            VStack(alignment: .trailing, spacing: 4) {
                if !message.targetComputerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    MessageTargetComputerBadgeView(
                        computerId: message.targetComputerId,
                        computers: store.targetComputers
                    )
                }
                VStack(alignment: .leading, spacing: 6) {
                    if let quoted {
                        quotedMessageBar(quoted, hub: hub, ink: bubbleInk, muted: bubbleInk.opacity(0.76), proxy: proxy)
                    }
                    if !message.displayText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        TownMarkdownView(
                            markdown: message.displayText,
                            style: .own(colors: colors),
                            mentions: message.mentionTokens,
                            onCopyCode: { _ in
                                store.showToast(TownL10n.string("common_copied", language: language))
                            }
                        )
                    }
                    attachments(for: message, ink: bubbleInk, muted: bubbleInk.opacity(0.78), background: bubbleInk.opacity(0.12))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.bubbleOwn, style: .continuous)
                        .fill(bubbleBg)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.bubbleOwn, style: .continuous)
                                .stroke(colors.bubbleOwnBorder, lineWidth: 0.5)
                        )
                )
                .contextMenu {
                    messageContextMenuItems(for: message, isOwn: true, workspace: workspace)
                }
                .onLongPressGesture {
                    guard let workspace, workspace === store.currentWorkspace else { return }
                    actionTarget = ScopedWorkspaceTarget(value: message, workspace: workspace)
                }

                if message.sendFailed {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task {
                            await store.retryFailedMessage(roomId: roomId, message: message, workspace: workspace)
                        }
                    } label: {
                        HStack(spacing: 4) {
                            TownIcon(.townAlert, size: 12, tint: colors.danger)
                            Text(TownL10n.string("ios_chat_send_failed", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.danger)
                        }
                    }
                    .buttonStyle(.plain)
                }

                reactionsAndThreadRow(message: message, isOwn: true, workspace: workspace)

                if showTimestamp && !message.createdAt.isEmpty {
                    Text(TownTimestampFormatter.formatCompact(message.createdAt, justNowLabel: justNow))
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSubtle)
                        .padding(.trailing, 2)
                }
            }
        }
    }

    private func inlineDecisionRow(message: MessageDTO, card: DecisionCardDTO, justNow: String, hub: BotHub, workspace: WorkspaceLease?) -> some View {
        let speaker = hub.bot(for: message.author, in: roomId)
        let scope = store.core.identityScopeKey(nativeCoreActive: store.diagnostics.isNativeActive)
        let attempt = OutboundAttempt(scope: scope, roomId: roomId, decisionId: card.decisionId, version: card.version)
        return HStack(alignment: .top, spacing: 10) {
            HubAuthorAvatar(store: store, actor: message.author, bot: speaker, size: 32)
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text(speaker?.name ?? message.author.displayName)
                        .font(TownTypography.meta.weight(.medium))
                        .foregroundStyle(colors.inkSecondary)
                    if !message.createdAt.isEmpty {
                        Text(TownTimestampFormatter.formatCompact(message.createdAt, justNowLabel: justNow))
                            .font(.system(size: 11))
                            .monospacedDigit()
                            .foregroundStyle(colors.inkSubtle)
                    }
                }

                DecisionCardView(
                    roomId: roomId,
                    card: card,
                    currentActorId: store.effectiveActorIdForDecisions,
                    requesterBotName: hub.bot(for: card.requester, in: roomId)?.name,
                    online: store.effectiveOnline,
                    defaultExpanded: false,
                    hidePendingStatusBadge: false,
                    forceStackButtons: store.debugForceStackDecisionButtons,
                    deliveryOutcomeOverride: store.outboundDeliveryTracker.outcomesByDecisionId[card.decisionId],
                    isOutboundAttemptLocked: store.outboundDeliveryTracker.isAttemptLocked(attempt),
                    reviewDraftKey: store.reviewDraftKey(roomId: roomId, card: card),
                    scopedDrafts: store.isolation.scopedDrafts,
                    draftRevision: store.draftRevision,
                    loadConnections: {
                        guard let workspace, workspace === store.currentWorkspace else { return [] }
                        return await store.fetchExternalConnections(workspace: workspace)
                    },
                    screenshotWorkspace: store.attachmentOwner(roomId: roomId, message: message),
                    fetchScreenshot: { decisionId, force, workspace in
                        await store.fetchDecisionScreenshot(decisionId: decisionId, forceRefresh: force, workspace: workspace)
                    },
                    onVerifyDelivery: {
                        store.showToast(TownL10n.string("ios_draft_verify_delivery_toast", language: language))
                    },
                    onJumpToSource: { sourceLabel in
                        if roomId == Wave3DemoFixtures.weeklyRoomId {
                            let targetId = sourceLabel.contains("PDF") || sourceLabel.contains(".pdf")
                                ? Wave3DemoFixtures.weeklyReplyMessageId
                                : Wave3DemoFixtures.weeklySummaryMessageId
                            store.requestMessageFocus(roomId: roomId, messageId: targetId)
                        }
                    },
                    onSubmit: { submission in
                        guard let workspace, workspace === store.currentWorkspace else { return (false, nil) }
                        return await store.submitDecision(roomId: roomId, card: card, submission: submission, workspace: workspace)
                    }
                )
            }
        }
    }

    private func thinkingDisclosure(messageId: String, summary: String) -> some View {
        let expanded = expandedThinkingIds.contains(messageId)
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    if expanded {
                        expandedThinkingIds.remove(messageId)
                    } else {
                        expandedThinkingIds.insert(messageId)
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    TownIcon(.townSparkles, size: 12, tint: colors.inkMuted)
                    Text(TownL10n.string("ios_chat_thinking_title", language: language))
                        .font(TownTypography.badge.weight(.medium))
                        .foregroundStyle(colors.inkMuted)
                    TownIcon(expanded ? .townChevronUp : .townChevronDown, size: 11, tint: colors.inkSubtle)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(Capsule().fill(colors.muted))
            }
            .buttonStyle(.plain)

            if expanded {
                Text(summary)
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(colors.canvas)
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.5)
                            )
                    )
            }
        }
    }

    private func quotedMessageBar(
        _ quoted: MessageDTO,
        hub: BotHub,
        ink: Color,
        muted: Color,
        proxy: ScrollViewProxy
    ) -> some View {
        Button {
            store.requestMessageFocus(roomId: roomId, messageId: quoted.id)
            _ = consumeFocusIfNeeded(messages: messagesWithStream, proxy: proxy)
        } label: {
            HStack(spacing: 7) {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(muted.opacity(0.65))
                    .frame(width: 2.5, height: 24)
                VStack(alignment: .leading, spacing: 1) {
                    Text(hub.bot(for: quoted.author, in: roomId)?.name ?? quoted.author.displayName)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ink)
                        .lineLimit(1)
                    Text(MarkdownParser.stripMarkdownPreview(quoted.displayText))
                        .font(.system(size: 11.5))
                        .foregroundStyle(muted)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(ink.opacity(0.06))
            )
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func reactionsAndThreadRow(message: MessageDTO, isOwn: Bool, workspace: WorkspaceLease?) -> some View {
        let showThread = !isThreadView && (message.thread?.replyCount ?? 0) > 0 && !(message.thread?.threadRoomId.isEmpty ?? true)
        if !message.reactions.isEmpty || showThread {
            HStack(spacing: 6) {
                if isOwn { Spacer(minLength: 0) }
                ForEach(message.reactions) { reaction in
                    let reacted = reaction.isReactedBy(currentActorId)
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.toggleMessageReaction(roomId: roomId, message: message, reactionId: reaction.reactionId, workspace: workspace) }
                    } label: {
                        HStack(spacing: 4) {
                            Text(ReactionCatalog.displayEmoji(for: reaction.reactionId))
                                .font(.system(size: 13))
                            Text("\(reaction.count)")
                                .font(TownTypography.badge.weight(reacted ? .semibold : .medium))
                                .monospacedDigit()
                                .foregroundStyle(reacted ? colors.ink : colors.inkSecondary)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(reacted ? colors.mutedHover : colors.muted)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .stroke(reacted ? colors.ink.opacity(0.42) : colors.borderHairline, lineWidth: reacted ? 1 : 0.75)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                }

                if showThread, let thread = message.thread {
                    Button {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.openRoom(thread.threadRoomId) }
                    } label: {
                        HStack(spacing: 4) {
                            TownIcon(.townRooms, size: 12, tint: colors.inkSecondary)
                            Text(thread.replyCount == 1
                                ? TownL10n.string("chat_actions_thread_reply_one", language: language)
                                : TownL10n.format("chat_actions_thread_replies", language: language, thread.replyCount))
                                .font(TownTypography.badge.weight(.medium))
                                .monospacedDigit()
                                .foregroundStyle(colors.ink)
                            TownIcon(.townChevronRight, size: 11, tint: colors.inkSubtle)
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(colors.muted)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                }
                if !isOwn { Spacer(minLength: 0) }
            }
        }
    }

    @discardableResult
    static func copyMessageTextIfCurrent(
        _ text: String,
        workspace: WorkspaceLease?,
        in store: LingerAppStore,
        language: AppLanguagePreference,
        writePasteboard: (String) -> Void = { UIPasteboard.general.string = $0 }
    ) -> Bool {
        guard let workspace, workspace === store.currentWorkspace else { return false }
        writePasteboard(text)
        store.showToast(TownL10n.string("common_copied", language: language))
        return true
    }

    @ViewBuilder
    private func messageContextMenuItems(for message: MessageDTO, isOwn: Bool, workspace: WorkspaceLease?) -> some View {
        Button {
            Self.copyMessageTextIfCurrent(message.displayText, workspace: workspace, in: store, language: language)
        } label: {
            Label(TownL10n.string("chat_actions_copy_text", language: language), systemImage: "doc.on.doc")
        }

        Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            excerptTarget = ScopedWorkspaceTarget(value: message, workspace: workspace)
        } label: {
            Label(TownL10n.string("ios_chat_copy_excerpt", language: language), systemImage: "text.cursor")
        }

        Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            store.stageReplyQuote(roomId: roomId, message: message, workspace: workspace)
            replyTarget = store.draftReplies[roomId]
            draftText = store.draftText(for: roomId)
        } label: {
            Label(TownL10n.string("ios_chat_reply_action", language: language), systemImage: "arrowshape.turn.up.left")
        }

        if !isThreadView {
            Button {
                guard let workspace, workspace === store.currentWorkspace else { return }
                Task { await store.openOrCreateThread(roomId: roomId, message: message, workspace: workspace) }
            } label: {
                Label(TownL10n.string("chat_actions_reply_thread", language: language), systemImage: "bubble.left.and.bubble.right")
            }
        }

        Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            Task { await store.togglePinMessage(roomId: roomId, messageId: message.id, workspace: workspace) }
        } label: {
            let pinned = store.isMessagePinned(roomId: roomId, messageId: message.id)
            Label(
                TownL10n.string(pinned ? "chat_actions_unpin_message" : "chat_actions_pin_message", language: language),
                systemImage: pinned ? "pin.slash" : "pin"
            )
        }

        Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            forwardTarget = ScopedWorkspaceTarget(value: message, workspace: workspace)
        } label: {
            Label(TownL10n.string("chat_actions_forward_message", language: language), systemImage: "arrowshape.turn.up.forward")
        }

        if message.canStartRoutine(room: room, actorId: currentActorId) {
            Button {
                guard let workspace, workspace === store.currentWorkspace else { return }
                routineTarget = ScopedWorkspaceTarget(value: message, workspace: workspace)
            } label: {
                Label(TownL10n.string("graphite_routine", language: language), systemImage: "clock.arrow.2.circlepath")
            }
        }

        if isOwn {
            Button {
                guard let workspace, workspace === store.currentWorkspace else { return }
                draftText = message.displayText
                store.updateDraft(roomId: roomId, text: message.displayText, workspace: workspace)
            } label: {
                Label(TownL10n.string("ios_chat_edit_resend", language: language), systemImage: "pencil")
            }
        }

        Button {
            guard let workspace, workspace === store.currentWorkspace else { return }
            actionTarget = ScopedWorkspaceTarget(value: message, workspace: workspace)
        } label: {
            Label(TownL10n.string("chat_actions_sheet_title", language: language), systemImage: "ellipsis.circle")
        }
    }

    // MARK: - Helpers

    @ViewBuilder
    private func attachments(for message: MessageDTO, ink: Color, muted: Color, background: Color) -> some View {
        if !message.attachments.isEmpty, let workspace = store.attachmentOwner(roomId: roomId, message: message) {
            MessageAttachmentsView(
                store: store, workspace: workspace, attachments: message.attachments,
                target: message.targetComputerId,
                onSwitch: {
                    guard workspace === store.attachmentWorkspace else { return }
                    Task { await store.refreshTargetComputers(workspace: workspace) }
                    showTargetComputerPicker = true
                },
                ink: ink, muted: muted, tileBackground: background,
                onOpenLightbox: { lightboxItem = $0 },
                onShareAttachment: { attachment in
                    Task {
                        let bytes = await store.attachmentData(attachment, workspace: workspace)
                        guard workspace === store.attachmentWorkspace, !Task.isCancelled else { return }
                        if let bytes {
                            shareFile = AttachmentContent(attachment: attachment, workspace: workspace, data: bytes)
                        } else {
                            store.showToast(TownL10n.string("chat_actions_share_failed", language: language), isError: true)
                        }
                    }
                }
            )
            .id(workspace.id)
        }
    }

    private func applyDebugChatLaunchHooks() {
        #if DEBUG
        if store.debugOpenLightboxOnLaunch {
            store.debugOpenLightboxOnLaunch = false
            if let message = messagesWithStream.first(where: { $0.attachments.contains(where: \.isImage) }),
               let attachment = message.attachments.first(where: \.isImage),
               let workspace = store.attachmentOwner(roomId: roomId, message: message) {
                Task {
                    guard let data = await store.attachmentData(attachment, workspace: workspace),
                          workspace === store.attachmentWorkspace else { return }
                    lightboxItem = AttachmentContent(attachment: attachment, workspace: workspace, data: data)
                }
            }
        }
        if let targetId = store.debugActionsMessageId {
            store.debugActionsMessageId = nil
            if let msg = messagesWithStream.first(where: { $0.id == targetId }),
               let currentWorkspace = store.currentWorkspace
            {
                actionTarget = ScopedWorkspaceTarget(value: msg, workspace: currentWorkspace)
            }
        }
        if let targetId = store.debugRoutineMessageId {
            store.debugRoutineMessageId = nil
            if let msg = messagesWithStream.first(where: { $0.id == targetId }),
               let currentWorkspace = store.currentWorkspace
            {
                routineTarget = ScopedWorkspaceTarget(value: msg, workspace: currentWorkspace)
            }
        }
        if store.debugOpenInspectorOnLaunch {
            store.debugOpenInspectorOnLaunch = false
            if let currentWorkspace = store.currentWorkspace {
                inspectorWorkspace = currentWorkspace
            }
        }
        #endif
    }
}
