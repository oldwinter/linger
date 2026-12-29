import Foundation
import LingerCoreBridge
import LingerDomain

extension LingerAppStore {
    public func stageReplyQuote(roomId: String, message: MessageDTO) {
        guard let workspace = currentWorkspace else { return }
        stageReplyQuote(roomId: roomId, message: message, workspace: workspace)
    }

    func stageReplyQuote(roomId: String, message: MessageDTO, workspace: WorkspaceLease) {
        guard workspace === currentWorkspace else { return }
        let cleanMsgId = message.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanMsgId.isEmpty else { return }
        if retractedMessageIdsByRoom[roomId]?.contains(cleanMsgId) == true {
            return
        }
        let quoteText = RetractedQuoteGuard.formatInlineQuote(
            authorName: message.author.displayName,
            rawMessage: message.displayText
        )
        let currentDraft = draftText(for: roomId)
        let nextDraft = RetractedQuoteGuard.prependQuoteToDraft(currentDraft: currentDraft, quoteText: quoteText)
        let provenance = InlineQuoteProvenance(messageId: cleanMsgId, text: quoteText)
        let combined = [provenance] + (inlineQuotesByRoom[roomId] ?? [])
        inlineQuotesByRoom[roomId] = RetractedQuoteGuard.filterActiveInlineQuotes(body: nextDraft, quotes: combined)
        draftReplies[roomId] = message
        retractedNoticesByRoom.removeValue(forKey: roomId)
        updateDraft(roomId: roomId, text: nextDraft, workspace: workspace)
    }

    public func clearReplyQuote(roomId: String) {
        guard let workspace = currentWorkspace else { return }
        clearReplyQuote(roomId: roomId, workspace: workspace)
    }

    func clearReplyQuote(roomId: String, workspace: WorkspaceLease) {
        guard workspace === currentWorkspace else { return }
        let previousReply = draftReplies.removeValue(forKey: roomId)
        guard let replyId = previousReply?.id, !replyId.isEmpty else {
            draftRevision &+= 1
            return
        }
        let currentDraft = draftText(for: roomId)
        let cleaned = RetractedQuoteGuard.cleanQuotePrefixes(
            body: currentDraft,
            quotes: inlineQuotesByRoom[roomId] ?? [],
            withdrawnIds: [replyId]
        )
        if cleaned.keptQuotes.isEmpty {
            inlineQuotesByRoom.removeValue(forKey: roomId)
        } else {
            inlineQuotesByRoom[roomId] = cleaned.keptQuotes
        }
        updateDraft(roomId: roomId, text: cleaned.body, workspace: workspace)
    }

    public func dismissRetractedQuoteNotice(roomId: String) {
        retractedNoticesByRoom.removeValue(forKey: roomId)
    }

    public func retractLocalMessage(roomId: String, messageId: String) async {
        guard let workspace = currentWorkspace else { return }
        await retractLocalMessage(roomId: roomId, messageId: messageId, workspace: workspace)
    }

    func retractLocalMessage(roomId: String, messageId: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanMsg = messageId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoom.isEmpty, !cleanMsg.isEmpty else { return }
        applyRetractedMessagesLocally(roomId: cleanRoom, withdrawnIds: [cleanMsg])
        _ = await dispatchWorkspace(
            type: "rooms.retractMessage",
            payload: .object([
                "room_id": .string(cleanRoom),
                "message_id": .string(cleanMsg),
            ]),
            workspace: workspace
        )
    }

    internal func handleMessageRetractedEvent(_ rawData: JSONValue?) {
        guard let rawData, let dto = try? rawData.decode(RetractedMessageEventDTO.self) else {
            return
        }
        guard RetractedQuoteGuard.matchesWorkspaceEvent(
            event: dto,
            currentScope: core.workspaceScope,
            currentGeneration: core.workspaceGeneration,
            isDemoMode: core.demoMode
        ) else {
            return
        }
        applyRetractedMessagesLocally(
            roomId: dto.roomId,
            withdrawnIds: Set(dto.messageIds),
            event: dto
        )
    }

    internal func reconcileRoomDetailRetractions(
        roomId: String,
        previousMessages: [MessageDTO],
        nextDetail: RoomDetailScopeDTO
    ) {
        let detected = RetractedQuoteGuard.detectWithdrawnMessageIds(
            previousMessages: previousMessages,
            nextMessages: nextDetail.messages,
            nextHasMore: nextDetail.hasMore,
            explicitRetractedIds: Set(nextDetail.retractedMessageIds)
        )
        let alreadyKnown = retractedMessageIdsByRoom[roomId] ?? []
        guard !detected.subtracting(alreadyKnown).isEmpty else { return }
        applyRetractedMessagesLocally(roomId: roomId, withdrawnIds: detected)
    }

    internal func applyRetractedMessagesLocally(
        roomId: String,
        withdrawnIds: Set<String>,
        event: RetractedMessageEventDTO? = nil
    ) {
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanIds = Set(withdrawnIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        guard !cleanRoom.isEmpty, !cleanIds.isEmpty else { return }
        if let event, !RetractedQuoteGuard.matchesWorkspaceEvent(
            event: event,
            currentScope: core.workspaceScope,
            currentGeneration: core.workspaceGeneration,
            isDemoMode: core.demoMode
        ) {
            return
        }

        let merged = (retractedMessageIdsByRoom[cleanRoom] ?? []).union(cleanIds)
        retractedMessageIdsByRoom[cleanRoom] = merged

        let currentDraft = draftText(for: cleanRoom)
        let currentReply = draftReplies[cleanRoom]
        let currentQuotes = inlineQuotesByRoom[cleanRoom] ?? []
        let reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft: currentDraft,
            replyTarget: currentReply,
            inlineQuotes: currentQuotes,
            withdrawnIds: merged
        )
        let nextDraft: String
        if reconciled.draftChanged {
            nextDraft = reconciled.nextDraft
        } else if let event, event.draftCleared {
            nextDraft = event.draftText
        } else {
            nextDraft = currentDraft
        }
        let draftWasCleaned = reconciled.draftChanged || (event?.draftCleared == true && nextDraft != currentDraft)
        let replyWasCleared = reconciled.replyCleared || (event?.draftReplyCleared == true)

        if reconciled.nextInlineQuotes.isEmpty {
            inlineQuotesByRoom.removeValue(forKey: cleanRoom)
        } else {
            inlineQuotesByRoom[cleanRoom] = reconciled.nextInlineQuotes
        }
        if replyWasCleared {
            draftReplies.removeValue(forKey: cleanRoom)
        }
        if draftWasCleaned && currentWorkspace != nil {
            let key = draftStorageKey(for: cleanRoom)
            isolation.scopedDrafts.edit(key: key, text: nextDraft)
        }

        if let pins = pinnedMessageIdsByRoom[cleanRoom] {
            pinnedMessageIdsByRoom[cleanRoom] = RetractedQuoteGuard.scrubPinnedIds(pins, withdrawnIds: merged)
        }
        if var inspect = roomInspectById[cleanRoom] {
            inspect.pins = RetractedQuoteGuard.scrubRoomMessages(inspect.pins, withdrawnIds: merged)
            roomInspectById[cleanRoom] = inspect
        }
        if let localSent = demoLocalSentMessagesByRoom[cleanRoom] {
            demoLocalSentMessagesByRoom[cleanRoom] = RetractedQuoteGuard.scrubRoomMessages(localSent, withdrawnIds: merged)
        }
        if var detail = roomDetailsById[cleanRoom] {
            detail.messages = RetractedQuoteGuard.scrubRoomMessages(detail.messages, withdrawnIds: merged)
            if draftWasCleaned {
                detail.draft = nextDraft
            }
            if replyWasCleared {
                detail.draftReplyToId = ""
            }
            detail.retractedMessageIds = Array(Set(detail.retractedMessageIds).union(merged)).sorted()
            roomDetailsById[cleanRoom] = detail
        }
        if let idx = roomsScope.rooms.firstIndex(where: { $0.id == cleanRoom }),
           let latestId = roomsScope.rooms[idx].latestMessage?.id,
           merged.contains(latestId)
        {
            if let last = roomDetailsById[cleanRoom]?.messages.last {
                roomsScope.rooms[idx].latestMessage = LatestMessageSummaryDTO(
                    id: last.id,
                    roomSeq: last.roomSeq,
                    rawMessage: last.rawMessage,
                    messageKind: last.messageKind,
                    author: last.author,
                    createdAt: last.createdAt
                )
            } else {
                roomsScope.rooms[idx].latestMessage = nil
            }
        }

        if let kind = RetractedQuoteGuard.resolveNoticeKind(
            event: event,
            localDraftChanged: draftWasCleaned,
            localReplyCleared: replyWasCleared
        ) {
            retractedNoticesByRoom[cleanRoom] = RetractedQuoteNoticeState(
                roomId: cleanRoom,
                kind: kind,
                retractedMessageIds: merged
            )
        }

        draftRevision &+= 1
    }
}
