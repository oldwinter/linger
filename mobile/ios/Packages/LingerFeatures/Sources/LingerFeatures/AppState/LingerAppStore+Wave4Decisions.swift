import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import UIKit

extension LingerAppStore {
    // MARK: - Device-Scoped Review Draft Key

    public func reviewDraftKey(roomId: String, card: DecisionCardDTO) -> DecisionReviewDraftKey {
        let scope = core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
        let deviceId = UIDevice.current.identifierForVendor?.uuidString ?? "ios-device"
        return DecisionReviewDraftKey(
            deviceId: deviceId,
            scope: scope,
            roomId: roomId,
            decisionId: card.decisionId,
            version: card.version,
            digest: card.payloadDigest
        )
    }

    public func isLocalDemoDecisionRoom(_ roomId: String) -> Bool {
        core.demoMode && (roomId == Wave3DemoFixtures.weeklyRoomId || roomId == Wave4DemoFixtures.galleryRoomId)
    }

    // MARK: - Full Decision Card Submission (All 14+1 Kinds + Outbound No-Auto-Resend Guard)

    /// Submits any decision card action via real Go `LingerCore.xcframework` (`rooms.decideCard`),
    /// enforcing:
    /// - Fail-closed `DecisionSubmission.sanitizedFor(...)` validation
    /// - Single-flight `OutboundAttempt` no-auto-resend lock for outbound `connector_write` drafts
    /// - Authoritative delivery status extraction (`Delivered` / `Failed` / `Outcome Unknown` / `Not sent`)
    /// - Calm, jargon-free localized errors on unauthorized, expired, stale digest, or offline states
    public func submitDecision(
        roomId: String,
        card: DecisionCardDTO,
        submission: DecisionSubmission
    ) async -> (ok: Bool, error: String?) {
        guard let workspace = currentWorkspace else { return (false, nil) }
        return await submitDecision(roomId: roomId, card: card, submission: submission, workspace: workspace)
    }

    func submitDecision(
        roomId: String,
        card: DecisionCardDTO,
        submission: DecisionSubmission,
        workspace: WorkspaceLease
    ) async -> (ok: Bool, error: String?) {
        guard workspace === currentWorkspace else { return (false, nil) }
        let generation = hubGeneration
        let actorId = effectiveActorIdForDecisions
        let decoded = card.decodeTyped()
        guard let sanitized = submission.sanitizedFor(decoded: decoded, currentActorId: actorId) else {
            let reason = CoreErrorSanitizer.friendlyDecisionMessage(
                code: decoded.isExpired() ? "EXPIRED" : (decoded.canDecideOwner(currentActorId: actorId) ? "PAYLOAD_DIGEST_MISMATCH" : "FORBIDDEN"),
                rawMessage: nil,
                language: languagePreference
            )
            return (false, reason)
        }

        // Local synthetic demo rooms (Weekly Report & 14+1 Gallery) run deterministic in-app state machine.
        if isLocalDemoDecisionRoom(roomId) {
            return await submitLocalDemoDecision(roomId: roomId, card: card, submission: sanitized)
        }

        // Outbound connector_write drafts enforce strict OutboundAttempt & no-auto-resend guard.
        if sanitized.outbound || sanitized.editedBody != nil || sanitized.expectedDigest != nil {
            let scope = core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
            let attempt = OutboundAttempt(
                scope: scope,
                roomId: roomId,
                decisionId: card.decisionId,
                version: sanitized.expectedVersion
            )

            // In real connected mode, verify attempt validity against live scope and room state.
            if !core.demoMode {
                let valid = attempt.isValid(
                    currentScope: scope,
                    biometricLocked: lockController.isLocked,
                    online: effectiveOnline,
                    isConnected: core.isConnected,
                    rooms: roomsScope.rooms,
                    activeRoomDetail: roomDetailsById[roomId],
                    pendingDecisions: liveScope.pendingDecisions,
                    submission: sanitized
                )
                if !valid || (workspace.scope != nil && !canUseWorkspaceNetwork) {
                    let msg = TownL10n.string(effectiveOnline ? "graphite_draft_stale" : "ios_draft_offline_no_send", language: languagePreference)
                    showToast(msg, isError: true)
                    return (false, msg)
                }
            } else if !effectiveOnline {
                let msg = TownL10n.string("ios_draft_offline_no_send", language: languagePreference)
                showToast(msg, isError: true)
                return (false, msg)
            }

            // HARD REDLINE: Never automatically resend the same outbound attempt once started.
            guard outboundDeliveryTracker.beginAttempt(attempt) else {
                outboundDeliveryTracker.recordOutcome(.outcomeUnknown, forDecisionId: card.decisionId)
                let msg = TownL10n.string("graphite_draft_unknown", language: languagePreference)
                showToast(msg, isError: true)
                return (false, msg)
            }

            let payload = sanitized.toCoreBridgePayload(roomId: roomId, decisionId: card.decisionId)
            let resp = await dispatchWorkspace(type: "rooms.decideCard", payload: payload, workspace: workspace)
            guard generation == hubGeneration, workspace === currentWorkspace else { return (false, nil) }

            // Ensure identity scope didn't switch while request was in flight.
            let afterScope = core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
            guard afterScope.boundaryKey == scope.boundaryKey else {
                return (false, nil)
            }

            await refreshAllScopes(scopes: ["core", "rooms", "live"])
            guard generation == hubGeneration, workspace === currentWorkspace else { return (false, nil) }
            await refreshRoomDetail(roomId: roomId)
            guard generation == hubGeneration, workspace === currentWorkspace else { return (false, nil) }

            if resp.code == "PAYLOAD_DIGEST_MISMATCH" || resp.code == "VERSION_CONFLICT" {
                outboundDeliveryTracker.cancelUnlaunchedAttempt(attempt)
                let msg = TownL10n.string("graphite_draft_stale", language: languagePreference)
                showToast(msg, isError: true)
                return (false, msg)
            }

            let status = resp.connectorDeliveryStatus(roomId: roomId, decisionId: card.decisionId)
            let outcome = OutboundDeliveryOutcome.from(status: status)
            outboundDeliveryTracker.recordOutcome(outcome, forDecisionId: card.decisionId)

            let text = TownL10n.string(outcome.labelKey, language: languagePreference)
            let completed = outcome == .delivered || outcome == .cancelled
            showToast(text, isError: !completed)
            return (completed, completed ? nil : text)
        }

        guard workspace.scope == nil || canUseWorkspaceNetwork else { return (false, nil) }
        // Non-outbound decision card submission via real Go CoreBridge.
        let payload = sanitized.toCoreBridgePayload(roomId: roomId, decisionId: card.decisionId)
        let resp = await dispatchWorkspace(type: "rooms.decideCard", payload: payload, workspace: workspace)
        guard generation == hubGeneration, workspace === currentWorkspace else { return (false, nil) }
        if resp.ok {
            await refreshAllScopes(scopes: ["core", "rooms", "live"])
            guard generation == hubGeneration, workspace === currentWorkspace else { return (false, nil) }
            await refreshRoomDetail(roomId: roomId)
            guard generation == hubGeneration, workspace === currentWorkspace else { return (false, nil) }
            let isDeny = sanitized.decision == DecisionVerb.deny || sanitized.decision == DecisionVerb.skipped
            showToast(TownL10n.string(isDeny ? "chat_approval_skipped_toast" : "chat_approval_approved_toast", language: languagePreference))
            return (true, nil)
        }
        let errMsg = CoreErrorSanitizer.friendlyDecisionMessage(
            code: resp.code,
            rawMessage: resp.message,
            language: languagePreference
        )
        showToast(errMsg, isError: true)
        return (false, errMsg)
    }

    private func submitLocalDemoDecision(
        roomId: String,
        card: DecisionCardDTO,
        submission: DecisionSubmission
    ) async -> (ok: Bool, error: String?) {
        let scope = core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive)
        if submission.outbound {
            guard effectiveOnline else {
                let msg = TownL10n.string("ios_draft_offline_no_send", language: languagePreference)
                showToast(msg, isError: true)
                return (false, msg)
            }
            let attempt = OutboundAttempt(
                scope: scope,
                roomId: roomId,
                decisionId: card.decisionId,
                version: submission.expectedVersion
            )
            guard outboundDeliveryTracker.beginAttempt(attempt) else {
                outboundDeliveryTracker.recordOutcome(.outcomeUnknown, forDecisionId: card.decisionId)
                let msg = TownL10n.string("graphite_draft_unknown", language: languagePreference)
                showToast(msg, isError: true)
                return (false, msg)
            }
        }

        var updated = card
        let actor = ActorRefDTO(id: effectiveActorIdForDecisions, tenantId: "ten_demo", kind: "human", displayName: "Alex")
        let nextStatus: String
        if submission.outbound {
            nextStatus = submission.decision == DecisionVerb.deny ? "denied" : "succeeded"
            let outcome = OutboundDeliveryOutcome.from(status: nextStatus)
            outboundDeliveryTracker.recordOutcome(outcome, forDecisionId: card.decisionId)
        } else if card.kind == "question" && submission.decision == DecisionVerb.submit {
            nextStatus = "answered"
        } else {
            switch submission.decision {
            case DecisionVerb.approve: nextStatus = "approved"
            case DecisionVerb.deny: nextStatus = "denied"
            case DecisionVerb.connected: nextStatus = "connected"
            case DecisionVerb.done: nextStatus = "done"
            case DecisionVerb.skipped: nextStatus = "skipped"
            default: nextStatus = submission.decision
            }
        }

        updated.status = nextStatus
        updated.outcome = nextStatus
        updated.decidedBy = actor
        updated.decidedAt = ISO8601DateFormatter().string(from: Date())

        // Preserve answers and comments for Question -> AnswerReceiptBubbleView transition!
        if card.kind == "question" && submission.decision == DecisionVerb.submit {
            var ansMap: [String: JSONValue] = [:]
            for (qId, val) in submission.answers {
                switch val {
                case .single(let s): ansMap[qId] = .string(s)
                case .multi(let arr): ansMap[qId] = .array(arr.map { .string($0) })
                }
            }
            var body: [String: JSONValue] = [
                "decision": .string(DecisionVerb.submit),
                "answers": .object(ansMap),
            ]
            if let comment = submission.comment, !comment.isEmpty {
                body["comment"] = .string(comment)
            }
            updated.answer = .object(body)
        }

        demoResolvedDecisionCards[card.decisionId] = updated
        if var detail = roomDetailsById[roomId] {
            for idx in detail.messages.indices where detail.messages[idx].card?.decisionId == card.decisionId {
                detail.messages[idx].card = updated
            }
            roomDetailsById[roomId] = detail
        }
        roomsScope.pendingDecisions.removeAll { $0.card.decisionId == card.decisionId }
        liveScope = enrichWave5LiveScope(
            LiveScopeDTO(
                activeRuns: liveScope.activeRuns,
                runningTasks: liveScope.runningTasks,
                pendingDecisions: liveScope.pendingDecisions.filter { $0.card.decisionId != card.decisionId },
                snoozedDecisions: liveScope.snoozedDecisions,
                blockedTerminals: liveScope.blockedTerminals,
                snoozedTerminals: liveScope.snoozedTerminals,
                waitingWorkItems: liveScope.waitingWorkItems,
                snoozedWorkItems: liveScope.snoozedWorkItems,
                computers: liveScope.computers,
                localModels: liveScope.localModels,
                modelSource: liveScope.modelSource,
                actorAvatars: liveScope.actorAvatars,
                needsYouAvailable: liveScope.needsYouAvailable,
                needsYouCounts: liveScope.needsYouCounts
            )
        )

        if submission.outbound {
            let outcome = OutboundDeliveryOutcome.from(status: nextStatus)
            showToast(TownL10n.string(outcome.labelKey, language: languagePreference))
        } else {
            let isDeny = submission.decision == DecisionVerb.deny || submission.decision == DecisionVerb.skipped
            showToast(TownL10n.string(isDeny ? "chat_approval_skipped_toast" : "chat_approval_approved_toast", language: languagePreference))
        }
        return (true, nil)
    }

    var decisionTenantId: String? {
        core.identityScopeKey(nativeCoreActive: diagnostics.isNativeActive).tenantId
    }

    public var effectiveActorIdForDecisions: String {
        guard simulatedActiveHostOverride == nil else { return "" }
        if core.demoMode { return core.currentActorId() }
        // Never take the first actor from a different tenant while the core reconnects.
        guard let tenant = decisionTenantId else { return "" }
        return core.identity?.actors.first { $0.tenantId == tenant }?.id ?? ""
    }

    // MARK: - Supporting CoreBridge Decision Actions

    public func fetchExternalConnections() async -> [ExternalConnectionDTO] {
        guard let workspace = currentWorkspace else { return [] }
        return await fetchExternalConnections(workspace: workspace)
    }

    func fetchExternalConnections(workspace: WorkspaceLease) async -> [ExternalConnectionDTO] {
        guard workspace === currentWorkspace else { return [] }
        if core.demoMode {
            return [
                ExternalConnectionDTO(id: "conn_demo_gmail", provider: "gmail", status: "connected", identityLabel: "alex@linger.dev"),
                ExternalConnectionDTO(id: "conn_demo_slack", provider: "slack", status: "connected", identityLabel: "Acme HQ"),
                ExternalConnectionDTO(id: "conn_demo_github", provider: "github", status: "connected", identityLabel: "oldwinter"),
            ]
        }
        guard workspace.scope == nil || canUseWorkspaceNetwork else { return [] }
        let resp = await dispatchWorkspace(type: "settings.integrations.get", payload: .object([:]), workspace: workspace)
        guard workspace === currentWorkspace else { return [] }
        guard resp.ok, let decoded = try? resp.data?.decode(SettingsIntegrationsResponseDTO.self) else {
            return []
        }
        return decoded.connections
    }

    func fetchDecisionScreenshot(decisionId: String, forceRefresh: Bool, workspace: WorkspaceLease) async -> Data? {
        guard !decisionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return await mediaData(type: "decisions.screenshot", key: "decision_id", value: decisionId,
                               workspace: workspace, forceRefresh: forceRefresh)
    }

    // MARK: - Mail Canvas Actions (mail.get / mail.send / mail.decline)

    public func openMailCanvas(documentId: String) async {
        guard let workspace = currentWorkspace else { return }
        await openMailCanvas(documentId: documentId, workspace: workspace)
    }

    func openMailCanvas(documentId: String, workspace: WorkspaceLease) async {
        let docId = documentId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !docId.isEmpty, workspace === currentWorkspace,
              workspace.scope == nil || canUseWorkspaceNetwork else { return }
        mailCanvasRequestSequence &+= 1
        let sequence = mailCanvasRequestSequence
        mailCanvasWorkspace = workspace
        mailCanvasDocumentId = docId
        mailCanvasState = nil
        mailCanvasError = nil
        mailCanvasLoading = true
        mailCanvasBusy = false

        let resp = await dispatchWorkspace(
            type: "mail.get",
            payload: .object(["document_id": .string(docId)]),
            workspace: workspace
        )
        guard mailCanvasRequestSequence == sequence,
              mailCanvasDocumentId == docId,
              mailCanvasWorkspace === workspace,
              workspace === currentWorkspace else { return }
        mailCanvasLoading = false
        if resp.ok, let result = try? resp.data?.decode(MailCanvasResultDTO.self) {
            mailCanvasState = result.mail
        } else {
            mailCanvasError = CoreErrorSanitizer.friendlyDecisionMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func sendActiveMailCanvas() async {
        guard let workspace = mailCanvasWorkspace, workspace === currentWorkspace else { return }
        await sendActiveMailCanvas(workspace: workspace)
    }

    func sendActiveMailCanvas(workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace,
              mailCanvasWorkspace === workspace,
              let docId = mailCanvasDocumentId,
              let mail = mailCanvasState,
              !mailCanvasBusy,
              !mail.sourceDigest.isEmpty,
              workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let sequence = mailCanvasRequestSequence
        mailCanvasBusy = true
        mailCanvasError = nil
        let resp = await dispatchWorkspace(
            type: "mail.send",
            payload: .object([
                "document_id": .string(docId),
                "source_digest": .string(mail.sourceDigest),
                "request_id": .string("mail_\(UUID().uuidString.prefix(12))"),
            ]),
            workspace: workspace
        )
        guard mailCanvasRequestSequence == sequence,
              mailCanvasDocumentId == docId,
              mailCanvasWorkspace === workspace,
              workspace === currentWorkspace else { return }
        mailCanvasBusy = false
        if resp.ok, let result = try? resp.data?.decode(MailCanvasResultDTO.self) {
            mailCanvasState = result.mail
            showToast(TownL10n.string("decisions_mail_sent_toast", language: languagePreference))
        } else {
            mailCanvasError = CoreErrorSanitizer.friendlyDecisionMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func declineActiveMailCanvas() async {
        guard let workspace = mailCanvasWorkspace, workspace === currentWorkspace else { return }
        await declineActiveMailCanvas(workspace: workspace)
    }

    func declineActiveMailCanvas(workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace,
              mailCanvasWorkspace === workspace,
              let docId = mailCanvasDocumentId,
              !mailCanvasBusy,
              workspace.scope == nil || canUseWorkspaceNetwork else { return }
        let sequence = mailCanvasRequestSequence
        mailCanvasBusy = true
        mailCanvasError = nil
        let resp = await dispatchWorkspace(
            type: "mail.decline",
            payload: .object(["document_id": .string(docId)]),
            workspace: workspace
        )
        guard mailCanvasRequestSequence == sequence,
              mailCanvasDocumentId == docId,
              mailCanvasWorkspace === workspace,
              workspace === currentWorkspace else { return }
        mailCanvasBusy = false
        if resp.ok, let result = try? resp.data?.decode(MailCanvasResultDTO.self) {
            mailCanvasState = result.mail
            showToast(TownL10n.string("decisions_mail_declined_toast", language: languagePreference))
        } else {
            mailCanvasError = CoreErrorSanitizer.friendlyDecisionMessage(
                code: resp.code,
                rawMessage: resp.message,
                language: languagePreference
            )
        }
    }

    public func closeMailCanvas() {
        mailCanvasRequestSequence &+= 1
        mailCanvasWorkspace = nil
        mailCanvasDocumentId = nil
        mailCanvasState = nil
        mailCanvasError = nil
        mailCanvasLoading = false
        mailCanvasBusy = false
    }

    // MARK: - Action Receipt Resolution

    public func actionReceipt(for message: MessageDTO) -> ActionReceiptSummary? {
        if core.demoMode && message.id == Wave4DemoFixtures.actionReceiptMessageId {
            return Wave4DemoFixtures.makeWeeklyActionReceipt(language: languagePreference)
        }
        guard message.messageKind.lowercased() == "action_receipt" else { return nil }
        let headline = message.displayText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !headline.isEmpty else { return nil }
        return ActionReceiptSummary(
            id: message.id,
            deliveryOutcome: .delivered,
            headline: headline,
            sources: message.replyToMessageId.map {
                [ActionReceiptSourceRef(label: TownL10n.string("graphite_source", language: languagePreference), roomId: message.roomId, messageId: $0)]
            } ?? []
        )
    }

    // MARK: - Wave 4 Debug Launch Routes (Simulator QA & Screenshots)

    internal func applyWave4DebugLaunchConfiguration() async {
        #if DEBUG
        if launchConfig.wave4Destination != .none {
            // Keep composer clean across Wave 4 verification routes so no prior locale draft carries over.
            updateDraft(roomId: Wave3DemoFixtures.weeklyRoomId, text: "")
        }
        switch launchConfig.wave4Destination {
        case .none:
            break
        case .weeklyDraft:
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(Wave3DemoFixtures.weeklyRoomId, focusMessageId: Wave4DemoFixtures.weeklyDraftMessageId)

        case .weeklyDraftEdited:
            route = .main(.rooms)
            activeTab = .rooms
            let card = Wave4DemoFixtures.makeWeeklyDraftCard(language: languagePreference)
            let key = reviewDraftKey(roomId: Wave3DemoFixtures.weeklyRoomId, card: card)
            let updatedBody = TownL10n.string("ios_demo_w4_weekly_draft_edited_body", language: languagePreference)
            isolation.scopedDrafts.saveReviewDraft(
                DecisionReviewDraft(
                    isEditing: false,
                    isArmedForConfirmation: true,
                    revisedBody: updatedBody,
                    revisedTo: ["exec-team@linger.dev", "mobile-lead@linger.dev"],
                    revisedCc: ["product-ops@linger.dev"],
                    revisedBcc: ["weekly-archive@linger.dev"]
                ),
                for: key
            )
            await openRoom(Wave3DemoFixtures.weeklyRoomId, focusMessageId: Wave4DemoFixtures.weeklyDraftMessageId)

        case .unknownOutcome:
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(Wave3DemoFixtures.weeklyRoomId, focusMessageId: Wave4DemoFixtures.unknownOutcomeMessageId)

        case .gallery:
            route = .main(.rooms)
            activeTab = .rooms
            await openRoom(Wave4DemoFixtures.galleryRoomId)

        case .receipts:
            route = .main(.rooms)
            activeTab = .rooms
            debugExpandAnswerReceipts = true
            await openRoom(Wave3DemoFixtures.weeklyRoomId, focusMessageId: Wave4DemoFixtures.selfReceiptMessageId)

        case .narrowActionStack:
            route = .main(.rooms)
            activeTab = .rooms
            debugForceStackDecisionButtons = true
            await openRoom(Wave3DemoFixtures.weeklyRoomId, focusMessageId: Wave4DemoFixtures.weeklyDraftMessageId)
        }
        #endif
    }
}
