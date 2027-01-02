import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

/// Full native SwiftUI Decision Card renderer covering all 14 official TeamHub decision kinds
/// plus fail-closed `unknown` fallback (100% parity with Android `DecisionCardViews.kt` & Scheme A):
/// - Distinct Pending, Resolved, Expired, Unauthorized/Stale, and Read-Only visual states
/// - Zero duplicate "Pending" badges when embedded inside an already-grouped pending section
/// - Automatic button folding into stacked independent rows on narrow screens or large Dynamic Type
/// - Live expiry countdown timer + foreground resume clock re-evaluation
public struct DecisionCardView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.scenePhase) private var scenePhase

    public let roomId: String
    public let card: DecisionCardDTO
    private let requesterBotName: String?
    public let currentActorId: String
    public let online: Bool
    public let defaultExpanded: Bool
    public let hidePendingStatusBadge: Bool
    public let forceStackButtons: Bool
    public let deliveryOutcomeOverride: OutboundDeliveryOutcome?
    public let isOutboundAttemptLocked: Bool
    public let reviewDraftKey: DecisionReviewDraftKey
    public let scopedDrafts: ScopedDraftsStore
    public let draftRevision: UInt64
    public let loadConnections: () async -> [ExternalConnectionDTO]
    public let screenshotWorkspace: WorkspaceLease?
    public let fetchScreenshot: (String, Bool, WorkspaceLease) async -> Data?
    public let onVerifyDelivery: () -> Void
    public let onJumpToSource: ((String) -> Void)?
    public let onSubmit: (DecisionSubmission) async -> (ok: Bool, error: String?)

    @State private var now: Date = Date()
    @State private var busyAction: String?
    @State private var inlineError: String?
    @State private var armedTwoStep: ArmedTwoStepAction?

    private struct ArmedTwoStepAction: Equatable {
        let actionKey: String
        let submission: DecisionSubmission
        let title: String
    }

    public init(
        roomId: String,
        card: DecisionCardDTO,
        currentActorId: String,
        requesterBotName: String? = nil,
        online: Bool = true,
        defaultExpanded: Bool = false,
        hidePendingStatusBadge: Bool = false,
        forceStackButtons: Bool = false,
        deliveryOutcomeOverride: OutboundDeliveryOutcome? = nil,
        isOutboundAttemptLocked: Bool = false,
        reviewDraftKey: DecisionReviewDraftKey,
        scopedDrafts: ScopedDraftsStore,
        draftRevision: UInt64 = 0,
        loadConnections: @escaping () async -> [ExternalConnectionDTO],
        screenshotWorkspace: WorkspaceLease?,
        fetchScreenshot: @escaping (String, Bool, WorkspaceLease) async -> Data?,
        onVerifyDelivery: @escaping () -> Void = {},
        onJumpToSource: ((String) -> Void)? = nil,
        onSubmit: @escaping (DecisionSubmission) async -> (ok: Bool, error: String?)
    ) {
        self.roomId = roomId
        self.card = card
        self.requesterBotName = requesterBotName
        self.currentActorId = currentActorId
        self.online = online
        self.defaultExpanded = defaultExpanded
        self.hidePendingStatusBadge = hidePendingStatusBadge
        self.forceStackButtons = forceStackButtons
        self.deliveryOutcomeOverride = deliveryOutcomeOverride
        self.isOutboundAttemptLocked = isOutboundAttemptLocked
        self.reviewDraftKey = reviewDraftKey
        self.scopedDrafts = scopedDrafts
        self.draftRevision = draftRevision
        self.loadConnections = loadConnections
        self.screenshotWorkspace = screenshotWorkspace
        self.fetchScreenshot = fetchScreenshot
        self.onVerifyDelivery = onVerifyDelivery
        self.onJumpToSource = onJumpToSource
        self.onSubmit = onSubmit
    }

    private var decoded: DecodedDecisionCard {
        card.decodeTyped()
    }

    private var effectiveStatus: String {
        decoded.effectiveStatus(now: now)
    }

    private var isPending: Bool {
        decoded.isPending(now: now)
    }

    private var canApprove: Bool {
        decoded.canApprove(currentActorId: currentActorId, now: now)
    }

    private var expiredByClock: Bool {
        decoded.isExpiredByClock(now: now)
    }

    private var isCliAction: Bool {
        decoded.kind == .cliActionConfirmation
    }

    private var displayTitle: String {
        decisionCardDisplayTitle(decoded: decoded, language: language)
    }

    private var busy: Bool {
        busyAction != nil
    }

    private var showStatusBadge: Bool {
        if hidePendingStatusBadge && isPending {
            return false
        }
        return true
    }

    public var body: some View {
        let dec = decoded
        VStack(alignment: .leading, spacing: 9) {
            // Header: kind eyebrow + single status badge
            HStack(alignment: .center, spacing: 8) {
                Text(TownL10n.string(dec.kind.labelKey, language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if showStatusBadge {
                    DecisionStatusBadge(status: effectiveStatus)
                }
            }

            // Title & requester metadata (Tier C NEVER renders untrusted card.title or card.intent)
            VStack(alignment: .leading, spacing: 3) {
                Text(displayTitle)
                    .font(TownTypography.cardTitle)
                    .foregroundStyle(colors.ink)
                    .fixedSize(horizontal: false, vertical: true)

                let actorName = decisionRequesterName(decoded: dec, botName: requesterBotName)
                if !actorName.isEmpty {
                    let reqPrefix = TownL10n.format("decisions_requested_by", language: language, actorName)
                    let intentPart: String = {
                        guard !isCliAction else { return "" }
                        if let key = decisionIntentLabelKey(card.intent) {
                            let localized = TownL10n.string(key, language: language)
                            return localized == card.title ? "" : localized
                        }
                        let raw = card.intent?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        return (raw.isEmpty || raw == card.title) ? "" : raw
                    }()
                    Text(intentPart.isEmpty ? reqPrefix : "\(reqPrefix) · \(intentPart)")
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(3)
                }
            }

            // Kind-specific body for all 14 official kinds + 1 fail-closed unknown fallback
            kindBody(dec)

            if !isCliAction && expiredByClock {
                DecisionAlertBanner(
                    text: TownL10n.string("decisions_cli_expired_notice", language: language),
                    isDanger: true
                )
            }

            if let err = inlineError, !err.isEmpty {
                DecisionAlertBanner(text: err, isDanger: true)
            }

            if !isPending, let outcome = card.outcome, !outcome.isEmpty {
                // Skip duplicate outcome footnote when ConnectorWrite outbound already renders delivery banner
                let isOutboundCard: Bool = {
                    if case .connectorWrite(let cw) = dec.payload, cw.isOutboundMessage { return true }
                    return false
                }()
                if !isOutboundCard {
                    let label = resolveOutcomeLabelKey(outcome).map { TownL10n.string($0, language: language) } ?? outcome
                    Text(TownL10n.format("decisions_outcome", language: language, label))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: colors.isDark ? 0.75 : 0.5)
                )
        )
        .onChange(of: scenePhase) { _, next in
            if next == .active {
                now = Date()
            }
        }
        .onChange(of: isPending) { _, stillPending in
            if !stillPending { armedTwoStep = nil }
        }
        .onChange(of: canApprove) { _, allowed in
            if !allowed { armedTwoStep = nil }
        }
        .task(id: "\(card.decisionId):\(card.version):\(card.status):\(card.expiresAt ?? "")") {
            while !Task.isCancelled {
                let current = Date()
                now = current
                guard let delaySec = decoded.nextExpirationTickDelaySeconds(now: current) else { break }
                let ns = UInt64(max(0.05, delaySec) * 1_000_000_000)
                try? await Task.sleep(nanoseconds: ns)
            }
        }
    }

    @ViewBuilder
    private func kindBody(_ dec: DecodedDecisionCard) -> some View {
        switch dec.payload {
        case .runtimePermission(let payload):
            RuntimePermissionBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                defaultExpanded: defaultExpanded,
                forceStackButtons: forceStackButtons,
                screenshotWorkspace: screenshotWorkspace,
                fetchScreenshot: fetchScreenshot,
                onDispatch: dispatchSubmission
            )
            .id(card.decisionId)

        case .connectorWrite(let payload):
            ConnectorWriteReviewView(
                roomId: roomId,
                actorId: currentActorId,
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                online: online,
                deliveryOutcomeOverride: deliveryOutcomeOverride,
                isAttemptLocked: isOutboundAttemptLocked,
                defaultExpanded: defaultExpanded,
                forceStackButtons: forceStackButtons,
                reviewDraftKey: reviewDraftKey,
                scopedDrafts: scopedDrafts,
                draftRevision: draftRevision,
                onVerifyDelivery: onVerifyDelivery,
                onJumpToSource: onJumpToSource,
                onDispatch: dispatchSubmission
            )

        case .question(let payload):
            QuestionCardBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                onDispatch: dispatchSubmission
            )

        case .agentChange(let payload):
            AgentChangeBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                defaultExpanded: defaultExpanded,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .roomCreation(let payload):
            RoomCreationBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .connectionAuth(let payload):
            ConnectionAuthDecisionView(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                loadConnections: loadConnections,
                onDispatch: dispatchSubmission
            )

        case .providerKey(let payload):
            ProviderKeyBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .searchKey(let payload):
            SearchKeyBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .browserConnection(let payload):
            BrowserConnectionBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .computerPermission(let payload):
            ComputerPermissionBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                defaultExpanded: defaultExpanded,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .profileSetupApps(let payload):
            ProfileSetupAppsBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .profileSetupSources:
            ProfileSetupSourcesBody(
                card: card,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .externalAccessRequest(let payload):
            ExternalAccessRequestBody(
                card: card,
                payload: payload,
                pending: isPending && dec.renderable,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: dispatchSubmission
            )

        case .cliActionConfirmation(let payload):
            CliActionConfirmationBody(
                decoded: dec,
                payload: payload,
                displayTitle: displayTitle,
                currentActorId: currentActorId,
                now: now,
                pending: isPending,
                busy: busy,
                busyAction: busyAction,
                defaultExpanded: defaultExpanded,
                forceStackButtons: forceStackButtons,
                armedTitle: armedTwoStep?.title,
                onArmTwoStep: { actionKey, submission in
                    armedTwoStep = ArmedTwoStepAction(actionKey: actionKey, submission: submission, title: displayTitle)
                },
                onCancelTwoStep: {
                    armedTwoStep = nil
                },
                onConfirmTwoStep: {
                    guard let armed = armedTwoStep else { return }
                    dispatchSubmission(armed.actionKey, armed.submission)
                },
                onDispatch: dispatchSubmission
            )
            .id(card.decisionId)

        case .unknown(let unknownPayload):
            // Fail-closed fallback: never renders an Approve CTA; clear summary + safe Deny when pending.
            VStack(alignment: .leading, spacing: 8) {
                if !unknownPayload.rawKind.isEmpty {
                    TownBadge(label: unknownPayload.rawKind, dotColor: colors.dangerDot)
                }
                DecisionAlertBanner(
                    text: TownL10n.string("decisions_unsupported_payload", language: language),
                    isDanger: true
                )
                if isPending {
                    TownSecondaryButton(
                        label: TownL10n.string(busyAction == DecisionVerb.deny ? "decisions_denying" : "decisions_deny", language: language),
                        loading: busy && busyAction == DecisionVerb.deny,
                        enabled: !busy
                    ) {
                        dispatchSubmission(
                            DecisionVerb.deny,
                            DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: card.version)
                        )
                    }
                }
            }
        }
    }

    private func dispatchSubmission(_ actionKey: String, _ rawSubmission: DecisionSubmission) {
        guard busyAction == nil else { return }
        let submitNow = Date()
        guard let sanitized = rawSubmission.sanitizedFor(decoded: decoded, currentActorId: currentActorId, now: submitNow) else {
            now = submitNow
            armedTwoStep = nil
            return
        }
        armedTwoStep = nil
        inlineError = nil
        busyAction = actionKey
        Task {
            let result = await onSubmit(sanitized)
            busyAction = nil
            if !result.ok, let err = result.error, !err.isEmpty {
                inlineError = err
            }
        }
    }
}

// MARK: - 1. Runtime Permission Body

private struct RuntimePermissionBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.interfaceLayoutPolicy) private var layoutPolicy

    let card: DecisionCardDTO
    let payload: RuntimePermissionPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let defaultExpanded: Bool
    let forceStackButtons: Bool
    let screenshotWorkspace: WorkspaceLease?
    let fetchScreenshot: (String, Bool, WorkspaceLease) async -> Data?
    let onDispatch: (String, DecisionSubmission) -> Void

    @State private var expanded: Bool

    init(
        card: DecisionCardDTO,
        payload: RuntimePermissionPayload,
        pending: Bool,
        busy: Bool,
        busyAction: String?,
        defaultExpanded: Bool,
        forceStackButtons: Bool,
        screenshotWorkspace: WorkspaceLease?,
        fetchScreenshot: @escaping (String, Bool, WorkspaceLease) async -> Data?,
        onDispatch: @escaping (String, DecisionSubmission) -> Void
    ) {
        self.card = card
        self.payload = payload
        self.pending = pending
        self.busy = busy
        self.busyAction = busyAction
        self.defaultExpanded = defaultExpanded
        self.forceStackButtons = forceStackButtons
        self.screenshotWorkspace = screenshotWorkspace
        self.fetchScreenshot = fetchScreenshot
        self.onDispatch = onDispatch
        self._expanded = State(initialValue: defaultExpanded)
    }

    var body: some View {
        let simplify = layoutPolicy.simplifyApprovalCards
        let everyday = payload.everydayDetails
        let appLabel = payload.computerApp.map { $0.appName.isEmpty ? $0.bundleId : $0.appName } ?? ""
        let everydayAppLabel = payload.computerApp?.appName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        VStack(alignment: .leading, spacing: 8) {
            if simplify {
                if !everydayAppLabel.isEmpty {
                    TownFlowLayout(spacing: 6, lineSpacing: 6) {
                        TownBadge(
                            label: TownL10n.format("decisions_computer_app_target", language: language, everydayAppLabel),
                            dotColor: colors.infoDot
                        )
                    }
                }
            } else if !payload.tool.isEmpty || !payload.kind.isEmpty || !appLabel.isEmpty {
                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    if !payload.tool.isEmpty {
                        TownBadge(label: TownL10n.format("decisions_tool_label", language: language, payload.tool))
                    }
                    if !payload.kind.isEmpty {
                        TownBadge(label: payload.kind)
                    }
                    if !appLabel.isEmpty {
                        TownBadge(
                            label: TownL10n.format("decisions_computer_app_target", language: language, appLabel),
                            dotColor: colors.infoDot
                        )
                    }
                }
            }

            if let page = payload.page, !page.url.isEmpty {
                let target = (page.targetName?.isEmpty == false) ? "\(page.targetName!) (\(page.url))" : page.url
                Text(TownL10n.format("decisions_target_label", language: language, target))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(2)
            }

            if simplify {
                let summaryKey = everyday.isFileChangeSummary
                    ? "mode_approval_file_change_summary"
                    : "mode_approval_run_action_summary"
                Text(TownL10n.string(summaryKey, language: language))
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
            } else if !payload.input.isEmpty {
                HStack(spacing: 8) {
                    Text(payload.input)
                        .font(TownTypography.code)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let cwd = payload.cwd, !cwd.isEmpty {
                        Text(cwd)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
            }

            if simplify ? everyday.hasTechnicalDetails : payload.hasExpandableDetails {
                DecisionDetailsToggleRow(
                    label: simplify
                        ? TownL10n.string(expanded ? "mode_approval_hide_details" : "mode_approval_view_details", language: language)
                        : TownL10n.string("decisions_details", language: language),
                    expanded: expanded
                ) {
                    withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() }
                }

                if expanded {
                    VStack(alignment: .leading, spacing: 8) {
                        if simplify && !everyday.tool.isEmpty {
                            TownBadge(label: TownL10n.format("decisions_tool_label", language: language, everyday.tool))
                        }
                        if simplify ? everyday.hasCommandOrCwdBox : (!everyday.input.isEmpty && (everyday.input.contains("\n") || everyday.input.count > 48)) {
                            VStack(alignment: .leading, spacing: 4) {
                                if !everyday.input.isEmpty {
                                    Text(everyday.input)
                                        .font(TownTypography.code)
                                        .foregroundStyle(colors.ink)
                                }
                                if simplify && !everyday.cwd.isEmpty {
                                    Text(everyday.cwd)
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(colors.inkMuted)
                                }
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
                        }
                        if !everyday.patch.isEmpty {
                            DecisionDiffPlate(diff: everyday.patch)
                        }
                        if let script = payload.script, everyday.hasScript {
                            DecisionScriptPlate(path: script.path, sha256: script.sha256, body: script.body)
                        }
                        if !everyday.rationale.isEmpty {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(TownL10n.string("decisions_rationale_label", language: language))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                                Text(everyday.rationale)
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
            }

            if let shot = payload.screenshot, let workspace = screenshotWorkspace {
                DecisionScreenshotPreview(card: card, workspace: workspace, fetch: fetchScreenshot)
                    .id(DecisionScreenshotKey(workspace: workspace.id, decisionId: card.decisionId,
                                              version: card.version, digest: card.payloadDigest, url: shot.url))
            }

            ApproveDenyActionBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                approveLabel: TownL10n.string("decisions_approve", language: language),
                denyLabel: TownL10n.string("decisions_deny", language: language),
                requireDenyReason: false,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )

            if pending, let compApp = payload.computerApp, !compApp.bundleId.isEmpty {
                TownAdaptiveActionBar(forceStack: forceStackButtons) {
                    TownSecondaryButton(
                        label: TownL10n.string(busyAction == "approve_task" ? "decisions_approving" : "decisions_scope_task", language: language),
                        loading: busy && busyAction == "approve_task",
                        enabled: !busy
                    ) {
                        onDispatch(
                            "approve_task",
                            DecisionSubmission(
                                decision: DecisionVerb.approve,
                                expectedVersion: card.version,
                                approvalScope: "task"
                            )
                        )
                    }
                } primary: {
                    if compApp.canRemember && !compApp.computerId.isEmpty {
                        TownSecondaryButton(
                            label: TownL10n.string(busyAction == "approve_always" ? "decisions_approving" : "decisions_scope_always", language: language),
                            loading: busy && busyAction == "approve_always",
                            enabled: !busy
                        ) {
                            onDispatch(
                                "approve_always",
                                DecisionSubmission(
                                    decision: DecisionVerb.approve,
                                    expectedVersion: card.version,
                                    approvalScope: "always"
                                )
                            )
                        }
                    } else {
                        EmptyView()
                    }
                }
            }
        }
    }
}

private struct DecisionScreenshotKey: Hashable {
    let workspace: UUID
    let decisionId: String
    let version: Int64
    let digest: String?
    let url: String
}

// Keep image and presentation state separate from the approval controls.
private struct DecisionScreenshotPreview: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let workspace: WorkspaceLease
    let fetch: (String, Bool, WorkspaceLease) async -> Data?

    @State private var screenshotImage: UIImage?
    @State private var screenshotFailed = false
    @State private var showScreenshotLightbox = false
    @State private var attempt = 0

    var body: some View {
        Group {
            if workspace.isCurrent, let image = screenshotImage {
                Button {
                    guard workspace.isCurrent else { return }
                    showScreenshotLightbox = true
                } label: {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: .infinity, maxHeight: 180)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("decisions_inspect_screenshot", language: language))
            } else {
                Button {
                    if screenshotFailed {
                        attempt &+= 1
                    }
                } label: {
                    HStack(spacing: 8) {
                        if screenshotFailed {
                            TownIcon(.townImage, size: 16, tint: colors.inkMuted)
                            Text(TownL10n.string("decisions_screenshot_failed", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            ProgressView().controlSize(.small).tint(colors.inkMuted)
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .frame(height: 96)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(colors.muted)
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                }
                .buttonStyle(.plain)
            }
        }
        .task(id: attempt) {
            guard workspace.isCurrent else { return }
            screenshotFailed = false
            let bytes = await fetch(card.decisionId, attempt > 0, workspace)
            guard !Task.isCancelled, workspace.isCurrent else { return }
            screenshotImage = bytes.flatMap { UIImage(data: $0) }
            screenshotFailed = screenshotImage == nil
        }
        .fullScreenCover(isPresented: $showScreenshotLightbox) {
            if workspace.isCurrent, let image = screenshotImage {
                DecisionScreenshotLightbox(
                    title: card.title.isEmpty
                        ? TownL10n.string("decisions_inspect_screenshot", language: language)
                        : card.title,
                    image: image
                ) {
                    showScreenshotLightbox = false
                }
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .onChange(of: workspace.isCurrent) { _, current in
            if !current {
                screenshotImage = nil
                showScreenshotLightbox = false
            }
        }
    }
}

private struct DecisionScreenshotLightbox: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let title: String
    let image: UIImage
    let onDismiss: () -> Void

    @State private var scale: CGFloat = 1.0

    var body: some View {
        NavigationStack {
            GeometryReader { geo in
                ScrollView([.horizontal, .vertical], showsIndicators: false) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(width: geo.size.width * scale)
                        .gesture(
                            MagnificationGesture()
                                .onChanged { value in
                                    scale = min(max(1.0, value), 4.0)
                                }
                        )
                        .onTapGesture(count: 2) {
                            withAnimation { scale = scale > 1.2 ? 1.0 : 2.2 }
                        }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(Color.black.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .foregroundStyle(.white)
                }
            }
        }
    }
}

// MARK: - 3. Question Body (Single-Select, Multi-Select, Free-Text & Supplemental Note)

private struct QuestionCardBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: QuestionPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let onDispatch: (String, DecisionSubmission) -> Void

    @State private var singleChoices: [String: String] = [:]
    @State private var multiChoices: [String: Set<String>] = [:]
    @State private var textAnswers: [String: String] = [:]

    private var allAnswered: Bool {
        guard !payload.questions.isEmpty else { return false }
        return payload.questions.allSatisfy { q in
            let txt = (textAnswers[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !txt.isEmpty { return true }
            if q.isMultiSelect {
                return !(multiChoices[q.id] ?? []).isEmpty
            }
            return !(singleChoices[q.id]?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(payload.questions) { q in
                VStack(alignment: .leading, spacing: 6) {
                    if !q.prompt.isEmpty {
                        Text(q.prompt)
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !q.options.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(q.options) { opt in
                                let selected = q.isMultiSelect
                                    ? (multiChoices[q.id]?.contains(opt.id) ?? false)
                                    : (singleChoices[q.id] == opt.id)
                                Button {
                                    guard pending && !busy else { return }
                                    if q.isMultiSelect {
                                        var set = multiChoices[q.id] ?? []
                                        if set.contains(opt.id) {
                                            set.remove(opt.id)
                                        } else {
                                            set.insert(opt.id)
                                        }
                                        multiChoices[q.id] = set
                                    } else {
                                        singleChoices[q.id] = opt.id
                                    }
                                } label: {
                                    HStack(spacing: 10) {
                                        ZStack {
                                            if q.isMultiSelect {
                                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                                    .fill(selected ? colors.ink : Color.clear)
                                                    .overlay(
                                                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                                                            .stroke(selected ? colors.ink : colors.inkSubtle, lineWidth: 1.25)
                                                    )
                                                    .frame(width: 18, height: 18)
                                            } else {
                                                Circle()
                                                    .fill(selected ? colors.ink : Color.clear)
                                                    .overlay(
                                                        Circle()
                                                            .stroke(selected ? colors.ink : colors.inkSubtle, lineWidth: 1.25)
                                                    )
                                                    .frame(width: 18, height: 18)
                                            }
                                            if selected {
                                                TownIcon(.townCheck, size: 11, tint: colors.onPrimary)
                                            }
                                        }
                                        Text(opt.label)
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.ink)
                                            .multilineTextAlignment(.leading)
                                        Spacer(minLength: 0)
                                    }
                                    .frame(minHeight: TownSpacing.touchTarget)
                                    .padding(.horizontal, 6)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(!pending || busy)
                            }
                        }
                        .padding(6)
                        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(colors.muted))
                    }

                    if pending {
                        TownLabeledTextField(
                            placeholder: TownL10n.string("decisions_question_placeholder", language: language),
                            text: Binding(
                                get: { textAnswers[q.id] ?? "" },
                                set: { textAnswers[q.id] = $0 }
                            ),
                            autocapitalization: .sentences,
                            enabled: !busy
                        )
                    }
                }
            }

            if pending {
                TownPrimaryButton(
                    label: TownL10n.string(busyAction == DecisionVerb.submit ? "decisions_question_submitting" : "decisions_question_submit", language: language),
                    loading: busy && busyAction == DecisionVerb.submit,
                    enabled: !busy && allAnswered
                ) {
                    var answers: [String: DecisionAnswerSubmission] = [:]
                    var notes: [String] = []
                    for q in payload.questions {
                        let txt = (textAnswers[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        if q.isMultiSelect {
                            var values = (multiChoices[q.id] ?? []).sorted()
                            if !txt.isEmpty && !values.contains(txt) {
                                values.append(txt)
                            }
                            answers[q.id] = .multi(values)
                        } else {
                            let sel = (singleChoices[q.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                            if !sel.isEmpty {
                                answers[q.id] = .single(sel)
                                if !txt.isEmpty {
                                    notes.append(payload.questions.count > 1 ? "\(q.prompt): \(txt)" : txt)
                                }
                            } else if !txt.isEmpty {
                                answers[q.id] = .single(txt)
                            }
                        }
                    }
                    onDispatch(
                        DecisionVerb.submit,
                        DecisionSubmission(
                            decision: DecisionVerb.submit,
                            expectedVersion: card.version,
                            comment: notes.isEmpty ? nil : notes.joined(separator: "\n"),
                            answers: answers
                        )
                    )
                }
            }
        }
    }
}

// MARK: - 4. Agent Change Body

private struct AgentChangeBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: AgentChangePayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let defaultExpanded: Bool
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    @State private var expanded: Bool

    init(
        card: DecisionCardDTO,
        payload: AgentChangePayload,
        pending: Bool,
        busy: Bool,
        busyAction: String?,
        defaultExpanded: Bool,
        forceStackButtons: Bool,
        onDispatch: @escaping (String, DecisionSubmission) -> Void
    ) {
        self.card = card
        self.payload = payload
        self.pending = pending
        self.busy = busy
        self.busyAction = busyAction
        self.defaultExpanded = defaultExpanded
        self.forceStackButtons = forceStackButtons
        self.onDispatch = onDispatch
        self._expanded = State(initialValue: defaultExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            if !payload.agentName.isEmpty {
                Text(TownL10n.format("decisions_agent_label", language: language, payload.agentName, agentActionLabel(payload.action)))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
            }
            if !payload.changes.isEmpty {
                let countLabel = payload.changes.count == 1
                    ? TownL10n.string("decisions_changes_one", language: language)
                    : TownL10n.format("decisions_changes_count", language: language, Int64(payload.changes.count))
                let fieldsSummary = payload.changes.map { humanizeField($0.field) }.filter { !$0.isEmpty }.joined(separator: ", ")
                Text(fieldsSummary.isEmpty ? countLabel : "\(countLabel) · \(fieldsSummary)")
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)

                DecisionDetailsToggleRow(
                    label: TownL10n.string("decisions_details", language: language),
                    expanded: expanded
                ) {
                    withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() }
                }

                if expanded {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(payload.changes) { ch in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(humanizeField(ch.field))
                                    .font(TownTypography.badge.weight(.semibold))
                                    .foregroundStyle(colors.inkMuted)
                                if let before = ch.before, !before.isEmpty {
                                    Text("- \(before)")
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.danger)
                                }
                                Text("+ \(ch.after)")
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.successText)
                            }
                            .padding(9)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
                        }
                    }
                }
            }
            ApproveDenyActionBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                approveLabel: TownL10n.string("decisions_approve_change", language: language),
                denyLabel: TownL10n.string("decisions_deny", language: language),
                requireDenyReason: false,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )
        }
    }

    private func agentActionLabel(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "create": return TownL10n.string("decisions_agent_action_create", language: language)
        case "update": return TownL10n.string("decisions_agent_action_update", language: language)
        case "delete": return TownL10n.string("decisions_agent_action_delete", language: language)
        case "enable": return TownL10n.string("decisions_agent_action_enable", language: language)
        case "disable": return TownL10n.string("decisions_agent_action_disable", language: language)
        default: return raw
        }
    }
}

// MARK: - 5. Room Creation Body (Mandatory Deny Reason)

private struct RoomCreationBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: RoomCreationPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !payload.name.isEmpty {
                Text(TownL10n.format("decisions_new_room", language: language, payload.name))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
            }
            if let desc = payload.description, !desc.isEmpty {
                Text(desc)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            }
            if !payload.memberIds.isEmpty {
                Text(TownL10n.format("decisions_initial_members", language: language, Int64(payload.memberIds.count)))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
            }
            ApproveDenyActionBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                approveLabel: TownL10n.string("decisions_create_room", language: language),
                denyLabel: TownL10n.string("decisions_deny", language: language),
                requireDenyReason: payload.requiresDenyReason,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )
        }
    }
}

// MARK: - 7. Provider Key, 8. Search Key, 9. Browser Connection, 10. Computer Permission

private struct ProviderKeyBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: ProviderKeyPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    var body: some View {
        let appKey = (payload.appKey?.isEmpty == false)
            ? formatConnectorDisplayName(payload.appKey!)
            : TownL10n.string("decisions_connected_apps_default", language: language)
        VStack(alignment: .leading, spacing: 8) {
            Text(TownL10n.format("decisions_provider_key_hint", language: language, appKey))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
            SettingsOrDeclineBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )
        }
    }
}

private struct SearchKeyBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: SearchKeyPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(TownL10n.format("decisions_search_key_hint", language: language, payload.backend, payload.reason))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
            SettingsOrDeclineBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )
        }
    }
}

private struct BrowserConnectionBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: BrowserConnectionPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(TownL10n.format("decisions_browser_hint", language: language, payload.computerId))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
            SettingsOrDeclineBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                secondaryActionLabel: TownL10n.string(busyAction == DecisionVerb.skipped ? "decisions_saving" : "decisions_browser_use_builtin", language: language),
                secondaryActionLoading: busy && busyAction == DecisionVerb.skipped,
                onSecondaryAction: {
                    onDispatch(
                        DecisionVerb.skipped,
                        DecisionSubmission(decision: DecisionVerb.skipped, expectedVersion: card.version)
                    )
                },
                onDispatch: onDispatch
            )
        }
    }
}

private struct ComputerPermissionBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: ComputerPermissionPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let defaultExpanded: Bool
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    @State private var expanded: Bool

    init(
        card: DecisionCardDTO,
        payload: ComputerPermissionPayload,
        pending: Bool,
        busy: Bool,
        busyAction: String?,
        defaultExpanded: Bool,
        forceStackButtons: Bool,
        onDispatch: @escaping (String, DecisionSubmission) -> Void
    ) {
        self.card = card
        self.payload = payload
        self.pending = pending
        self.busy = busy
        self.busyAction = busyAction
        self.defaultExpanded = defaultExpanded
        self.forceStackButtons = forceStackButtons
        self.onDispatch = onDispatch
        self._expanded = State(initialValue: defaultExpanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !payload.subject.isEmpty || !payload.permissions.isEmpty {
                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    if !payload.subject.isEmpty {
                        TownBadge(label: payload.subject, dotColor: colors.infoDot)
                    }
                    ForEach(payload.permissions, id: \.self) { perm in
                        TownBadge(label: systemPermissionLabel(perm), dotColor: colors.warn)
                    }
                }
            }
            if let reason = payload.reason, !reason.isEmpty {
                Text(reason)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            }
            if let cmd = payload.legacyCommand, !cmd.isEmpty {
                Text(cmd)
                    .font(TownTypography.code)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
            }
            let hasLongCmd = (payload.legacyCommand?.contains("\n") == true) || ((payload.legacyCommand?.count ?? 0) > 48)
            if hasLongCmd || !(payload.legacyDiff?.isEmpty ?? true) {
                DecisionDetailsToggleRow(
                    label: TownL10n.string("decisions_details", language: language),
                    expanded: expanded
                ) {
                    withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() }
                }
                if expanded {
                    VStack(alignment: .leading, spacing: 8) {
                        if hasLongCmd, let cmd = payload.legacyCommand {
                            Text(cmd)
                                .font(TownTypography.code)
                                .foregroundStyle(colors.ink)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
                        }
                        if let diff = payload.legacyDiff, !diff.isEmpty {
                            DecisionDiffPlate(diff: diff)
                        }
                    }
                }
            }
            SettingsOrDeclineBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )
        }
    }

    private func systemPermissionLabel(_ id: String) -> String {
        switch id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "screen_recording": return TownL10n.string("decisions_perm_screen_recording", language: language)
        case "accessibility": return TownL10n.string("decisions_perm_accessibility", language: language)
        case "microphone": return TownL10n.string("decisions_perm_microphone", language: language)
        case "camera": return TownL10n.string("decisions_perm_camera", language: language)
        case "automation": return TownL10n.string("decisions_perm_automation", language: language)
        case "full_disk_access": return TownL10n.string("decisions_perm_full_disk_access", language: language)
        case "input_monitoring": return TownL10n.string("decisions_perm_input_monitoring", language: language)
        default: return id
        }
    }
}

// MARK: - 11. Profile Setup Apps & 12. Profile Setup Sources

private struct ProfileSetupAppsBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let payload: ProfileSetupAppsPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !payload.apps.isEmpty {
                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(payload.apps, id: \.self) { appKey in
                        TownBadge(label: formatConnectorDisplayName(appKey))
                    }
                }
            }
            if pending {
                TownAdaptiveActionBar(forceStack: forceStackButtons) {
                    TownSecondaryButton(
                        label: TownL10n.string("decisions_skip", language: language),
                        loading: busy && busyAction == DecisionVerb.skipped,
                        enabled: !busy
                    ) {
                        onDispatch(
                            DecisionVerb.skipped,
                            DecisionSubmission(decision: DecisionVerb.skipped, expectedVersion: card.version)
                        )
                    }
                } primary: {
                    TownPrimaryButton(
                        label: TownL10n.string(busyAction == DecisionVerb.connected ? "decisions_saving" : "decisions_connected_btn", language: language),
                        loading: busy && busyAction == DecisionVerb.connected,
                        enabled: !busy
                    ) {
                        onDispatch(
                            DecisionVerb.connected,
                            DecisionSubmission(decision: DecisionVerb.connected, expectedVersion: card.version)
                        )
                    }
                }
            }
        }
    }
}

private struct ProfileSetupSourcesBody: View {
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    @State private var linksInput = ""

    var body: some View {
        if pending {
            VStack(alignment: .leading, spacing: 8) {
                TownLabeledTextField(
                    label: TownL10n.string("decisions_share_links_label", language: language),
                    placeholder: TownL10n.string("decisions_share_links_placeholder", language: language),
                    text: $linksInput,
                    keyboardType: .URL,
                    enabled: !busy
                )
                TownAdaptiveActionBar(forceStack: forceStackButtons) {
                    TownSecondaryButton(
                        label: TownL10n.string("decisions_skip", language: language),
                        loading: busy && busyAction == DecisionVerb.skipped,
                        enabled: !busy
                    ) {
                        onDispatch(
                            DecisionVerb.skipped,
                            DecisionSubmission(decision: DecisionVerb.skipped, expectedVersion: card.version)
                        )
                    }
                } primary: {
                    TownPrimaryButton(
                        label: TownL10n.string(busyAction == DecisionVerb.done ? "decisions_saving" : "decisions_done", language: language),
                        loading: busy && busyAction == DecisionVerb.done,
                        enabled: !busy
                    ) {
                        let links = linksInput
                            .split(separator: ",")
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .filter { !$0.isEmpty }
                        onDispatch(
                            DecisionVerb.done,
                            DecisionSubmission(
                                decision: DecisionVerb.done,
                                expectedVersion: card.version,
                                links: links
                            )
                        )
                    }
                }
            }
        }
    }
}

// MARK: - 13. External Access Request Body

private struct ExternalAccessRequestBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.openURL) private var openURL

    let card: DecisionCardDTO
    let payload: ExternalAccessRequestPayload
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    let onDispatch: (String, DecisionSubmission) -> Void

    var body: some View {
        let providerLabel = externalProviderLabel(payload.provider)
        let pillWorkspace = payload.workspaceName.isEmpty ? payload.workspaceId : payload.workspaceName
        let agentName: String = {
            if !payload.agentDisplayName.isEmpty { return payload.agentDisplayName }
            if let req = card.requester?.displayName, !req.isEmpty { return req }
            return payload.agentActorId
        }()

        VStack(alignment: .leading, spacing: 8) {
            if !providerLabel.isEmpty || !pillWorkspace.isEmpty {
                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    if !providerLabel.isEmpty {
                        TownBadge(label: providerLabel, dotColor: colors.infoDot)
                    }
                    if !pillWorkspace.isEmpty {
                        TownBadge(label: pillWorkspace)
                    }
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                if !payload.requesterDisplay.isEmpty {
                    Text(TownL10n.format("decisions_external_requester", language: language, payload.requesterDisplay))
                        .font(TownTypography.meta.weight(.medium))
                        .foregroundStyle(colors.ink)
                }
                if !payload.workspaceDisplay.isEmpty {
                    Text(TownL10n.format("decisions_external_workspace", language: language, payload.workspaceDisplay))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                if !agentName.isEmpty {
                    Text(TownL10n.format("decisions_external_agent", language: language, agentName))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                if !payload.threadDisplay.isEmpty {
                    Text(TownL10n.format("decisions_external_thread", language: language, payload.threadDisplay))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
            }

            if !payload.messagePreview.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    Text(TownL10n.string("decisions_external_preview_label", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkSubtle)
                    Text(payload.messagePreview)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )
            }

            if !payload.externalUrl.isEmpty, let url = URL(string: payload.externalUrl) {
                TownSecondaryButton(
                    label: TownL10n.string("decisions_external_open_source", language: language),
                    leadingIcon: .townGlobe
                ) {
                    openURL(url)
                }
            }

            if !agentName.isEmpty {
                Text(TownL10n.format("decisions_external_security_note", language: language, agentName))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkSubtle)
                    .fixedSize(horizontal: false, vertical: true)
            }

            ApproveDenyActionBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                approveLabel: TownL10n.string("decisions_grant_access", language: language),
                approvingLabel: TownL10n.string("decisions_granting_access", language: language),
                denyLabel: TownL10n.string("decisions_decline", language: language),
                denyingLabel: TownL10n.string("decisions_declining", language: language),
                requireDenyReason: false,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )
        }
    }

    private func externalProviderLabel(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "slack": return TownL10n.string("decisions_external_provider_slack", language: language)
        case "github": return TownL10n.string("decisions_external_provider_github", language: language)
        case "linear": return TownL10n.string("decisions_external_provider_linear", language: language)
        default: return raw.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
}

// MARK: - 14. Tier C CLI Action Confirmation Body (Fail-Closed 3-Layer Security Card)

private struct CliActionConfirmationBody: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.interfaceLayoutPolicy) private var layoutPolicy

    let decoded: DecodedDecisionCard
    let payload: CliActionConfirmationPayload
    let displayTitle: String
    let currentActorId: String
    let now: Date
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let defaultExpanded: Bool
    let forceStackButtons: Bool
    let armedTitle: String?
    let onArmTwoStep: (String, DecisionSubmission) -> Void
    let onCancelTwoStep: () -> Void
    let onConfirmTwoStep: () -> Void
    let onDispatch: (String, DecisionSubmission) -> Void

    @State private var detailsExpanded: Bool
    @State private var rationaleExpanded = false

    init(
        decoded: DecodedDecisionCard,
        payload: CliActionConfirmationPayload,
        displayTitle: String,
        currentActorId: String,
        now: Date,
        pending: Bool,
        busy: Bool,
        busyAction: String?,
        defaultExpanded: Bool,
        forceStackButtons: Bool,
        armedTitle: String?,
        onArmTwoStep: @escaping (String, DecisionSubmission) -> Void,
        onCancelTwoStep: @escaping () -> Void,
        onConfirmTwoStep: @escaping () -> Void,
        onDispatch: @escaping (String, DecisionSubmission) -> Void
    ) {
        self.decoded = decoded
        self.payload = payload
        self.displayTitle = displayTitle
        self.currentActorId = currentActorId
        self.now = now
        self.pending = pending
        self.busy = busy
        self.busyAction = busyAction
        self.defaultExpanded = defaultExpanded
        self.forceStackButtons = forceStackButtons
        self.armedTitle = armedTitle
        self.onArmTwoStep = onArmTwoStep
        self.onCancelTwoStep = onCancelTwoStep
        self.onConfirmTwoStep = onConfirmTwoStep
        self.onDispatch = onDispatch
        self._detailsExpanded = State(initialValue: defaultExpanded)
    }

    var body: some View {
        let card = decoded.raw
        let canDecideOwner = decoded.canDecideOwner(currentActorId: currentActorId)
        let approveLabel = cliActionApproveLabel(payload: payload, language: language)
        let denyLabel = cliActionDenyLabel(payload: payload, language: language)

        VStack(alignment: .leading, spacing: 8) {
            // Layer 1: Risk badges + Expiry countdown chip derived strictly from server-frozen fields
            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                TownBadge(
                    label: TownL10n.string(payload.critical ? "decisions_cli_risk_critical" : "decisions_cli_risk_high", language: language),
                    dotColor: payload.critical ? colors.dangerDot : colors.warn
                )
                if payload.securityDowngrade {
                    TownBadge(
                        label: TownL10n.string("decisions_cli_flag_security_downgrade", language: language),
                        dotColor: colors.dangerDot
                    )
                }
                if payload.irreversible {
                    TownBadge(
                        label: TownL10n.string("decisions_cli_flag_irreversible", language: language),
                        dotColor: colors.dangerDot
                    )
                }
                if !layoutPolicy.simplifyApprovalCards && !payload.actionCode.isEmpty {
                    TownBadge(label: payload.actionCode)
                }
                if pending, let cd = decoded.expiryCountdown(now: now) {
                    let cdDot: Color = {
                        switch cd.urgency {
                        case .danger: return colors.dangerDot
                        case .warning: return colors.warn
                        case .neutral: return colors.inkMuted
                        }
                    }()
                    let cdLabel = cd.underOneMinute
                        ? TownL10n.string("decisions_cli_expires_soon", language: language)
                        : TownL10n.format("decisions_cli_expires_in_minutes", language: language, Int64(cd.minutesRemaining))
                    TownBadge(label: cdLabel, dotColor: cdDot)
                }
            }

            if !payload.parseValid {
                DecisionAlertBanner(
                    text: TownL10n.string("decisions_cli_invalid_payload", language: language),
                    isDanger: true
                )
                if !pending {
                    if decoded.isExpired(now: now) {
                        DecisionAlertBanner(
                            text: TownL10n.string(cliExpiredNoticeKey(for: decoded), language: language),
                            isDanger: true
                        )
                    }
                } else if !canDecideOwner {
                    ownerOnlyNotice(card: card)
                } else {
                    TownSecondaryButton(
                        label: busyAction == DecisionVerb.deny ? TownL10n.string("decisions_denying", language: language) : denyLabel,
                        loading: busy && busyAction == DecisionVerb.deny,
                        enabled: !busy
                    ) {
                        onDispatch(
                            DecisionVerb.deny,
                            DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: card.version)
                        )
                    }
                }
            } else {
                // Layer 2: Server-frozen verified details
                let simplify = layoutPolicy.simplifyApprovalCards
                if !payload.targetSummary.isEmpty {
                    Text(TownL10n.format("decisions_target_label", language: language, payload.targetSummary))
                        .font(TownTypography.meta.weight(.medium))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
                } else if simplify {
                    Text(TownL10n.string("mode_approval_run_action_summary", language: language))
                        .font(TownTypography.meta.weight(.medium))
                        .foregroundStyle(colors.inkSecondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
                } else if !payload.commandPreview.isEmpty {
                    Text(payload.commandPreview)
                        .font(TownTypography.code)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
                }

                let hasExpandable = !payload.frozenDiff.isEmpty || !payload.commandPreview.isEmpty || payload.targetSummary.count > 64
                if hasExpandable {
                    DecisionDetailsToggleRow(
                        label: simplify
                            ? TownL10n.string(detailsExpanded ? "mode_approval_hide_details" : "mode_approval_view_details", language: language)
                            : TownL10n.string("decisions_cli_verified_details", language: language),
                        expanded: detailsExpanded
                    ) {
                        withAnimation(.easeInOut(duration: 0.18)) { detailsExpanded.toggle() }
                    }
                    if detailsExpanded {
                        VStack(alignment: .leading, spacing: 8) {
                            if !payload.targetSummary.isEmpty {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(TownL10n.string("decisions_cli_target_label", language: language))
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)
                                    Text(payload.targetSummary)
                                        .font(TownTypography.meta.weight(.medium))
                                        .foregroundStyle(colors.ink)
                                }
                            }
                            ForEach(payload.frozenDiff) { item in
                                VStack(alignment: .leading, spacing: 2) {
                                    let fieldLbl = cliDiffFieldLabel(item.rawField, language: language)
                                    if !fieldLbl.isEmpty {
                                        Text(fieldLbl)
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                    let beforeLbl = cliDiffValueLabel(rawField: item.rawField, rawValue: item.before, language: language)
                                    if !beforeLbl.isEmpty {
                                        Text("- \(beforeLbl)")
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.danger)
                                    }
                                    let afterLbl = cliDiffValueLabel(rawField: item.rawField, rawValue: item.after, language: language)
                                    if !afterLbl.isEmpty {
                                        Text("+ \(afterLbl)")
                                            .font(TownTypography.meta.weight(.medium))
                                            .foregroundStyle(colors.successText)
                                    }
                                }
                                .padding(9)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(colors.surface)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                                .stroke(colors.borderHairline, lineWidth: 0.5)
                                        )
                                )
                            }
                            if !payload.commandPreview.isEmpty {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(TownL10n.string("decisions_cli_command_preview", language: language))
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.codePlateMuted)
                                    Text(payload.commandPreview)
                                        .font(TownTypography.code)
                                        .foregroundStyle(colors.codePlateInk)
                                }
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(colors.codePlateBg)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                                .stroke(colors.codePlateBorder, lineWidth: 0.75)
                                        )
                                )
                            }
                        }
                        .padding(10)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(colors.muted)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                    }
                }

                // Layer 3: Untrusted Agent rationale (collapsed by default, inert plain text)
                if !payload.agentRationale.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) { rationaleExpanded.toggle() }
                        } label: {
                            HStack {
                                Text(TownL10n.string("decisions_cli_rationale_title", language: language))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                                Spacer()
                                Text(TownL10n.string(rationaleExpanded ? "decisions_cli_rationale_hide" : "decisions_cli_rationale_show", language: language))
                                    .font(TownTypography.badge.weight(.semibold))
                                    .foregroundStyle(colors.inkMuted)
                                TownIcon(rationaleExpanded ? .townChevronUp : .townChevronDown, size: 12, tint: colors.inkMuted)
                            }
                            .frame(minHeight: TownSpacing.touchTarget)
                        }
                        .buttonStyle(.plain)

                        if rationaleExpanded {
                            Text(payload.agentRationale)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                                .padding(.bottom, 6)
                        }
                    }
                    .padding(.horizontal, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(colors.canvas)
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
                }

                if !pending {
                    if decoded.isExpired(now: now) {
                        DecisionAlertBanner(
                            text: TownL10n.string(cliExpiredNoticeKey(for: decoded), language: language),
                            isDanger: true
                        )
                    }
                } else if !canDecideOwner {
                    ownerOnlyNotice(card: card)
                } else {
                    Text(TownL10n.string("decisions_cli_no_remember_note", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)

                    let cliActionState = DecisionActionState.resolve(
                        isPending: pending && canDecideOwner,
                        isRenderable: decoded.renderable,
                        isSubmitting: busy,
                        isArmedTwoStep: armedTitle != nil
                    )
                    let isSubmitting = cliActionState == .submitting

                    if cliActionState == .armedConfirmation, let armedTitle {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(TownL10n.format("decisions_cli_arm_confirm_note", language: language, armedTitle))
                                .font(TownTypography.meta.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .fixedSize(horizontal: false, vertical: true)

                            TownAdaptiveActionBar(forceStack: forceStackButtons) {
                                TownSecondaryButton(
                                    label: TownL10n.string("decisions_cancel", language: language),
                                    enabled: !isSubmitting,
                                    action: onCancelTwoStep
                                )
                            } primary: {
                                TownSolidDestructiveButton(
                                    label: TownL10n.string("decisions_cli_arm_confirm_btn", language: language),
                                    loading: isSubmitting && busyAction == DecisionVerb.approve,
                                    enabled: !isSubmitting,
                                    action: onConfirmTwoStep
                                )
                            }
                        }
                        .padding(11)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(colors.dangerSoft)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .stroke(colors.danger.opacity(0.42), lineWidth: 1)
                                )
                        )
                    } else if cliActionState != .resolvedReadOnly {
                        let approveSub = DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: card.version)
                        TownAdaptiveActionBar(forceStack: forceStackButtons) {
                            TownSecondaryButton(
                                label: busyAction == DecisionVerb.deny ? TownL10n.string("decisions_denying", language: language) : denyLabel,
                                loading: isSubmitting && busyAction == DecisionVerb.deny,
                                enabled: !isSubmitting
                            ) {
                                onDispatch(
                                    DecisionVerb.deny,
                                    DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: card.version)
                                )
                            }
                        } primary: {
                            if payload.requiresTwoStep {
                                TownDestructiveButton(
                                    label: busyAction == DecisionVerb.approve ? TownL10n.string("decisions_approving", language: language) : approveLabel,
                                    loading: isSubmitting && busyAction == DecisionVerb.approve,
                                    enabled: !isSubmitting
                                ) {
                                    onArmTwoStep(DecisionVerb.approve, approveSub)
                                }
                            } else {
                                TownPrimaryButton(
                                    label: busyAction == DecisionVerb.approve ? TownL10n.string("decisions_approving", language: language) : approveLabel,
                                    loading: isSubmitting && busyAction == DecisionVerb.approve,
                                    enabled: !isSubmitting
                                ) {
                                    onDispatch(DecisionVerb.approve, approveSub)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private func ownerOnlyNotice(card: DecisionCardDTO) -> some View {
        let ownerName = sanitizeCliActionSingleLine(card.decisionOwner.displayName, maxScalars: 80)
        let msg = ownerName.isEmpty
            ? TownL10n.string("decisions_cli_owner_only_generic", language: language)
            : TownL10n.format("decisions_cli_owner_only", language: language, ownerName)
        return Text(msg)
            .font(TownTypography.meta)
            .foregroundStyle(colors.inkMuted)
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(colors.muted)
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
    }
}

// MARK: - Shared Decision Subcomponents

public struct DecisionDetailsToggleRow: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let expanded: Bool
    public let onToggle: () -> Void

    public init(label: String, expanded: Bool, onToggle: @escaping () -> Void) {
        self.label = label
        self.expanded = expanded
        self.onToggle = onToggle
    }

    public var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 4) {
                Text(label)
                    .font(TownTypography.badge.weight(.medium))
                    .foregroundStyle(colors.inkMuted)
                TownIcon(expanded ? .townChevronUp : .townChevronDown, size: 12, tint: colors.inkSubtle)
                Spacer()
            }
            .frame(minHeight: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

public struct DecisionDesktopRequiredNote: View {
    @Environment(\.townColors) private var colors

    public let text: String

    public init(text: String) {
        self.text = text
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 8) {
            TownIcon(.townInfo, size: 15, tint: colors.inkMuted)
                .padding(.top, 2)
            Text(text)
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }
}

public struct DecisionAlertBanner: View {
    @Environment(\.townColors) private var colors

    public let text: String
    public let isDanger: Bool

    public init(text: String, isDanger: Bool) {
        self.text = text
        self.isDanger = isDanger
    }

    public var body: some View {
        let fg = isDanger ? colors.danger : colors.warnText
        let bg = isDanger ? colors.dangerSoft : colors.warnSoft
        HStack(alignment: .top, spacing: 8) {
            TownIcon(.townAlert, size: 15, tint: fg)
                .padding(.top, 2)
            Text(text)
                .font(TownTypography.meta)
                .foregroundStyle(fg)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(bg))
    }
}

public struct ApproveDenyActionBar: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let card: DecisionCardDTO
    public let pending: Bool
    public let busy: Bool
    public let busyAction: String?
    public let approveLabel: String
    public let approvingLabel: String?
    public let denyLabel: String
    public let denyingLabel: String?
    public let requireDenyReason: Bool
    public let forceStackButtons: Bool
    public let armedTwoStepTitle: String?
    public let onCancelTwoStep: (() -> Void)?
    public let onConfirmTwoStep: (() -> Void)?
    public let onDispatch: (String, DecisionSubmission) -> Void

    @State private var denyExpanded = false
    @State private var denyReason = ""
    @State private var denyReasonErr = false

    public init(
        card: DecisionCardDTO,
        pending: Bool,
        busy: Bool,
        busyAction: String?,
        approveLabel: String,
        approvingLabel: String? = nil,
        denyLabel: String,
        denyingLabel: String? = nil,
        requireDenyReason: Bool,
        forceStackButtons: Bool = false,
        armedTwoStepTitle: String? = nil,
        onCancelTwoStep: (() -> Void)? = nil,
        onConfirmTwoStep: (() -> Void)? = nil,
        onDispatch: @escaping (String, DecisionSubmission) -> Void
    ) {
        self.card = card
        self.pending = pending
        self.busy = busy
        self.busyAction = busyAction
        self.approveLabel = approveLabel
        self.approvingLabel = approvingLabel
        self.denyLabel = denyLabel
        self.denyingLabel = denyingLabel
        self.requireDenyReason = requireDenyReason
        self.forceStackButtons = forceStackButtons
        self.armedTwoStepTitle = armedTwoStepTitle
        self.onCancelTwoStep = onCancelTwoStep
        self.onConfirmTwoStep = onConfirmTwoStep
        self.onDispatch = onDispatch
    }

    public var body: some View {
        let actionState = DecisionActionState.resolve(
            isPending: pending,
            isRenderable: true,
            isSubmitting: busy,
            isArmedTwoStep: armedTwoStepTitle != nil && onConfirmTwoStep != nil
        )
        if actionState == .armedConfirmation, let armedTitle = armedTwoStepTitle, let onConfirmTwoStep {
            let isSubmitting = actionState == .submitting
            VStack(alignment: .leading, spacing: 8) {
                Text(TownL10n.format("decisions_cli_arm_confirm_note", language: language, armedTitle))
                    .font(TownTypography.meta.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .fixedSize(horizontal: false, vertical: true)
                TownAdaptiveActionBar(forceStack: forceStackButtons) {
                    if let onCancelTwoStep {
                        TownSecondaryButton(
                            label: TownL10n.string("decisions_cancel", language: language),
                            enabled: !isSubmitting,
                            action: onCancelTwoStep
                        )
                    }
                } primary: {
                    TownSolidDestructiveButton(
                        label: TownL10n.string("decisions_cli_arm_confirm_btn", language: language),
                        loading: isSubmitting,
                        enabled: !isSubmitting,
                        action: onConfirmTwoStep
                    )
                }
            }
            .padding(11)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(colors.dangerSoft)
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(colors.danger.opacity(0.42), lineWidth: 1)
                    )
            )
        } else if actionState != .resolvedReadOnly {
            let isSubmitting = actionState == .submitting
            VStack(alignment: .leading, spacing: 8) {
                if denyExpanded {
                    VStack(alignment: .leading, spacing: 4) {
                        TownLabeledTextField(
                            label: TownL10n.string(requireDenyReason ? "decisions_reason_required_label" : "decisions_reason_label", language: language),
                            placeholder: TownL10n.string("decisions_reason_placeholder", language: language),
                            text: $denyReason,
                            autocapitalization: .sentences,
                            enabled: !isSubmitting
                        )
                        if denyReasonErr && requireDenyReason && denyReason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(TownL10n.string("decisions_reason_required_error", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.danger)
                        }
                    }
                }

                TownAdaptiveActionBar(forceStack: forceStackButtons) {
                    TownDestructiveButton(
                        label: busyAction == DecisionVerb.deny
                            ? (denyingLabel ?? TownL10n.string("decisions_denying", language: language))
                            : denyLabel,
                        loading: isSubmitting && busyAction == DecisionVerb.deny,
                        enabled: !isSubmitting
                    ) {
                        let trimmed = denyReason.trimmingCharacters(in: .whitespacesAndNewlines)
                        if requireDenyReason && trimmed.isEmpty {
                            denyExpanded = true
                            denyReasonErr = true
                            return
                        }
                        denyReasonErr = false
                        onDispatch(
                            DecisionVerb.deny,
                            DecisionSubmission(
                                decision: DecisionVerb.deny,
                                expectedVersion: card.version,
                                comment: trimmed.isEmpty ? nil : trimmed
                            )
                        )
                    }
                    .accessibilityIdentifier("decision.deny." + card.decisionId)
                } primary: {
                    TownPrimaryButton(
                        label: busyAction == DecisionVerb.approve
                            ? (approvingLabel ?? TownL10n.string("decisions_approving", language: language))
                            : approveLabel,
                        loading: isSubmitting && busyAction == DecisionVerb.approve,
                        enabled: !isSubmitting
                    ) {
                        onDispatch(
                            DecisionVerb.approve,
                            DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: card.version)
                        )
                    }
                }
            }
        }
    }
}

private struct SettingsOrDeclineBar: View {
    @Environment(\.townLanguage) private var language

    let card: DecisionCardDTO
    let pending: Bool
    let busy: Bool
    let busyAction: String?
    let forceStackButtons: Bool
    var secondaryActionLabel: String? = nil
    var secondaryActionLoading: Bool = false
    var onSecondaryAction: (() -> Void)? = nil
    let onDispatch: (String, DecisionSubmission) -> Void

    var body: some View {
        if pending {
            VStack(alignment: .leading, spacing: 8) {
                DecisionDesktopRequiredNote(text: TownL10n.string("decisions_desktop_required_note", language: language))
                let declineLabel = TownL10n.string(busyAction == DecisionVerb.deny ? "decisions_declining" : "decisions_decline", language: language)
                if let secLabel = secondaryActionLabel, !secLabel.isEmpty, let onSec = onSecondaryAction {
                    TownAdaptiveActionBar(forceStack: forceStackButtons) {
                        TownDestructiveButton(
                            label: declineLabel,
                            loading: busy && busyAction == DecisionVerb.deny,
                            enabled: !busy
                        ) {
                            onDispatch(
                                DecisionVerb.deny,
                                DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: card.version)
                            )
                        }
                    } primary: {
                        TownSecondaryButton(
                            label: secLabel,
                            loading: secondaryActionLoading,
                            enabled: !busy,
                            action: onSec
                        )
                    }
                } else {
                    TownDestructiveButton(
                        label: declineLabel,
                        loading: busy && busyAction == DecisionVerb.deny,
                        enabled: !busy
                    ) {
                        onDispatch(
                            DecisionVerb.deny,
                            DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: card.version)
                        )
                    }
                }
            }
        }
    }
}

private struct DecisionDiffPlate: View {
    @Environment(\.townColors) private var colors

    let diff: String

    var body: some View {
        let lines = Array(diff.components(separatedBy: "\n").prefix(24))
        ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 1) {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    let (bg, fg): (Color, Color) = {
                        if line.hasPrefix("+") && !line.hasPrefix("+++") {
                            return (colors.diffAddBg, colors.diffAdd)
                        }
                        if line.hasPrefix("-") && !line.hasPrefix("---") {
                            return (colors.diffDelBg, colors.diffDel)
                        }
                        if line.hasPrefix("@@") {
                            return (.clear, colors.diffHunk)
                        }
                        if line.hasPrefix("---") || line.hasPrefix("+++") {
                            return (.clear, colors.codePlateMuted)
                        }
                        return (.clear, colors.codePlateInk)
                    }()
                    Text(line.isEmpty ? " " : line)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(fg)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 1.5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(bg)
                }
            }
            .padding(.vertical, 8)
        }
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(colors.codePlateBg)
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(colors.codePlateBorder, lineWidth: 0.75)
                )
        )
    }
}

private struct DecisionScriptPlate: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let path: String
    let sha256: String?
    let bodyText: String

    init(path: String, sha256: String?, body: String) {
        self.path = path
        self.sha256 = sha256
        self.bodyText = body
    }

    var body: some View {
        let lines = Array(bodyText.components(separatedBy: "\n").prefix(18))
        var header = TownL10n.string("decisions_script_label", language: language)
        if !path.isEmpty { header += ": \(path)" }
        if let sha = sha256, !sha.isEmpty {
            header += " (\(truncateScalars(sha.trimmingCharacters(in: .whitespacesAndNewlines), maxScalars: 16)))"
        }

        return VStack(alignment: .leading, spacing: 3) {
            Text(header)
                .font(TownTypography.badge)
                .foregroundStyle(colors.codePlateMuted)
                .lineLimit(1)
                .padding(.horizontal, 10)
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                        Text(line.isEmpty ? " " : line)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(colors.codePlateInk)
                            .padding(.horizontal, 10)
                    }
                }
            }
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(colors.codePlateBg)
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(colors.codePlateBorder, lineWidth: 0.75)
                )
        )
    }
}

private struct DecisionStatusBadge: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let status: String

    var body: some View {
        let norm = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isPendingAttention = norm == "pending" || norm == "open" || norm == "waiting" || norm == "requested"
        let (key, dot): (String, Color) = {
            switch norm {
            case "pending", "open", "waiting", "requested": return ("decisions_status_pending", colors.needsYouInk)
            case "approved", "succeeded", "consumed", "configured": return ("decisions_status_approved", colors.successDot)
            case "answered": return ("decisions_status_answered", colors.successDot)
            case "connected": return ("decisions_status_connected", colors.successDot)
            case "done": return ("decisions_status_done", colors.successDot)
            case "granted": return ("decisions_status_granted", colors.successDot)
            case "denied": return ("decisions_status_denied", colors.dangerDot)
            case "expired": return ("decisions_status_expired", colors.dangerDot)
            case "failed": return ("decisions_status_failed", colors.dangerDot)
            case "unknown": return ("ios_draft_delivery_unknown_badge", colors.warn)
            case "executing", "authorizing": return ("decisions_status_executing", colors.infoDot)
            case "skipped": return ("decisions_status_skipped", colors.inkMuted)
            default: return ("decisions_status_decided", colors.inkMuted)
            }
        }()
        TownBadge(
            label: TownL10n.string(key, language: language),
            dotColor: dot,
            background: isPendingAttention ? colors.needsYouBg : colors.muted,
            foreground: isPendingAttention ? colors.needsYouInk : colors.inkSecondary,
            borderColor: isPendingAttention ? colors.needsYouBorder : colors.borderHairline
        )
    }
}

// MARK: - Localized Tier C Action Titles, Labels & Diff Formatters

/// Never substitute a helper alias for the actual requester of a protected action.
func decisionRequesterName(decoded: DecodedDecisionCard, botName: String?) -> String {
    let requester = sanitizeCliActionSingleLine(decoded.safeRequesterDisplayName(), maxScalars: 120)
    guard decoded.kind != .cliActionConfirmation else { return requester }
    let name = sanitizeCliActionSingleLine(botName ?? "", maxScalars: 120)
    guard !name.isEmpty, name != requester else { return requester }
    return requester.isEmpty ? name : "\(name) (\(requester))"
}

public func decisionCardDisplayTitle(decoded: DecodedDecisionCard, language: AppLanguagePreference) -> String {
    if case .cliActionConfirmation(let cli) = decoded.payload {
        return cliActionTitle(payload: cli, language: language)
    }
    let trimmed = sanitizeCliActionSingleLine(decoded.raw.title, maxScalars: 160)
    return trimmed.isEmpty ? TownL10n.string(decoded.kind.labelKey, language: language) : trimmed
}

private func cliActionTitle(payload: CliActionConfirmationPayload, language: AppLanguagePreference) -> String {
    switch payload.canonicalActionCode {
    case "privacy.policy.downgrade": return TownL10n.string("decisions_cli_act_privacy_policy_downgrade_title", language: language)
    case "privacy.glossary.remove_or_clear": return TownL10n.string("decisions_cli_act_privacy_glossary_remove_title", language: language)
    case "privacy.vault.clear": return TownL10n.string("decisions_cli_act_privacy_vault_clear_title", language: language)
    case "models.download": return TownL10n.string("decisions_cli_act_models_download_title", language: language)
    case "models.remove": return TownL10n.string("decisions_cli_act_models_remove_title", language: language)
    case "models.load.force_memory": return TownL10n.string("decisions_cli_act_models_load_force_memory_title", language: language)
    case "models.kit.apply": return TownL10n.string("decisions_cli_act_models_kit_apply_title", language: language)
    case "models.source.switch": return TownL10n.string("decisions_cli_act_models_source_switch_title", language: language)
    case "models.magpie.takeover": return TownL10n.string("decisions_cli_act_models_magpie_takeover_title", language: language)
    case "models.magpie.restore": return TownL10n.string("decisions_cli_act_models_magpie_restore_title", language: language)
    case "widgets.desktop_pin": return TownL10n.string("decisions_cli_act_widgets_desktop_pin_title", language: language)
    case "room.archive": return TownL10n.string("decisions_cli_act_room_archive_title", language: language)
    case "prefs.security.change": return TownL10n.string("decisions_cli_act_prefs_security_change_title", language: language)
    case "": return TownL10n.string("decisions_cli_fallback_title_empty", language: language)
    default: return TownL10n.format("decisions_cli_fallback_title", language: language, payload.canonicalActionCode)
    }
}

private func cliActionApproveLabel(payload: CliActionConfirmationPayload, language: AppLanguagePreference) -> String {
    switch payload.canonicalActionCode {
    case "privacy.policy.downgrade": return TownL10n.string("decisions_cli_act_privacy_policy_downgrade_approve", language: language)
    case "privacy.glossary.remove_or_clear": return TownL10n.string("decisions_cli_act_privacy_glossary_remove_approve", language: language)
    case "privacy.vault.clear": return TownL10n.string("decisions_cli_act_privacy_vault_clear_approve", language: language)
    case "models.download": return TownL10n.string("decisions_cli_act_models_download_approve", language: language)
    case "models.remove": return TownL10n.string("decisions_cli_act_models_remove_approve", language: language)
    case "models.load.force_memory": return TownL10n.string("decisions_cli_act_models_load_force_memory_approve", language: language)
    case "models.kit.apply": return TownL10n.string("decisions_cli_act_models_kit_apply_approve", language: language)
    case "models.source.switch": return TownL10n.string("decisions_cli_act_models_source_switch_approve", language: language)
    case "models.magpie.takeover": return TownL10n.string("decisions_cli_act_models_magpie_takeover_approve", language: language)
    case "models.magpie.restore": return TownL10n.string("decisions_cli_act_models_magpie_restore_approve", language: language)
    case "widgets.desktop_pin": return TownL10n.string("decisions_cli_act_widgets_desktop_pin_approve", language: language)
    case "room.archive": return TownL10n.string("decisions_cli_act_room_archive_approve", language: language)
    case "prefs.security.change": return TownL10n.string("decisions_cli_act_prefs_security_change_approve", language: language)
    default: return TownL10n.string("decisions_cli_fallback_approve", language: language)
    }
}

private func cliActionDenyLabel(payload: CliActionConfirmationPayload, language: AppLanguagePreference) -> String {
    switch payload.canonicalActionCode {
    case "privacy.policy.downgrade": return TownL10n.string("decisions_cli_act_privacy_policy_downgrade_deny", language: language)
    case "privacy.glossary.remove_or_clear": return TownL10n.string("decisions_cli_act_privacy_glossary_remove_deny", language: language)
    case "privacy.vault.clear": return TownL10n.string("decisions_cli_act_privacy_vault_clear_deny", language: language)
    case "models.download": return TownL10n.string("decisions_cli_act_models_download_deny", language: language)
    case "models.remove": return TownL10n.string("decisions_cli_act_models_remove_deny", language: language)
    case "models.load.force_memory": return TownL10n.string("decisions_cli_act_models_load_force_memory_deny", language: language)
    case "models.kit.apply": return TownL10n.string("decisions_cli_act_models_kit_apply_deny", language: language)
    case "models.source.switch": return TownL10n.string("decisions_cli_act_models_source_switch_deny", language: language)
    case "models.magpie.takeover": return TownL10n.string("decisions_cli_act_models_magpie_takeover_deny", language: language)
    case "models.magpie.restore": return TownL10n.string("decisions_cli_act_models_magpie_restore_deny", language: language)
    case "widgets.desktop_pin": return TownL10n.string("decisions_cli_act_widgets_desktop_pin_deny", language: language)
    case "room.archive": return TownL10n.string("decisions_cli_act_room_archive_deny", language: language)
    case "prefs.security.change": return TownL10n.string("decisions_cli_act_prefs_security_change_deny", language: language)
    default: return TownL10n.string("decisions_cli_fallback_deny", language: language)
    }
}

private func cliDiffFieldLabel(_ rawField: String, language: AppLanguagePreference) -> String {
    let norm = rawField.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: "-", with: "_")
    switch norm {
    case "privacy_mode": return TownL10n.string("decisions_cli_diff_privacy_mode", language: language)
    case "mode": return TownL10n.string("decisions_cli_diff_mode", language: language)
    case "task_kind": return TownL10n.string("decisions_cli_diff_task_kind", language: language)
    case "routing_tier", "tier": return TownL10n.string("decisions_cli_diff_routing_tier", language: language)
    case "require_airlock", "require_privacy_airlock_on_cloud": return TownL10n.string("decisions_cli_diff_require_airlock", language: language)
    case "glossary_count": return TownL10n.string("decisions_cli_diff_glossary_count", language: language)
    case "vault_entries": return TownL10n.string("decisions_cli_diff_vault_entries", language: language)
    case "model_id", "model": return TownL10n.string("decisions_cli_diff_model_id", language: language)
    case "disk_size": return TownL10n.string("decisions_cli_diff_disk_size", language: language)
    case "memory_guard", "memory_guard_override": return TownL10n.string("decisions_cli_diff_memory_guard", language: language)
    case "gateway_target": return TownL10n.string("decisions_cli_diff_gateway_target", language: language)
    case "gateway_port", "port": return TownL10n.string("decisions_cli_diff_gateway_port", language: language)
    case "magpie_takeover": return TownL10n.string("decisions_cli_diff_magpie_takeover", language: language)
    case "runtime": return TownL10n.string("decisions_cli_diff_runtime", language: language)
    case "screen_recall": return TownL10n.string("decisions_cli_diff_screen_recall", language: language)
    case "time_window": return TownL10n.string("decisions_cli_diff_time_window", language: language)
    case "desktop_pinned": return TownL10n.string("decisions_cli_diff_desktop_pinned", language: language)
    case "room_state": return TownL10n.string("decisions_cli_diff_room_state", language: language)
    case "setting_key": return TownL10n.string("decisions_cli_diff_setting_key", language: language)
    case "computer": return TownL10n.string("decisions_cli_diff_computer", language: language)
    case "model_source": return TownL10n.string("decisions_cli_diff_model_source", language: language)
    case "kit_version": return TownL10n.string("decisions_cli_diff_kit_version", language: language)
    default: return humanizeField(rawField)
    }
}

private func cliDiffValueLabel(rawField: String, rawValue: String, language: AppLanguagePreference) -> String {
    let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let normField = rawField.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().replacingOccurrences(of: "-", with: "_")
    let normVal = trimmed.lowercased().replacingOccurrences(of: "-", with: "_")
    let boolFields: Set<String> = [
        "privacy_mode", "mode", "require_airlock", "require_privacy_airlock_on_cloud",
        "memory_guard", "memory_guard_override", "magpie_takeover", "screen_recall", "desktop_pinned",
    ]
    switch normVal {
    case "strict": return TownL10n.string("decisions_cli_val_strict", language: language)
    case "balanced": return TownL10n.string("decisions_cli_val_balanced", language: language)
    case "standard": return TownL10n.string("decisions_cli_val_standard", language: language)
    case "permissive": return TownL10n.string("decisions_cli_val_permissive", language: language)
    case "off", "false", "disabled":
        return boolFields.contains(normField) ? TownL10n.string("decisions_cli_val_off", language: language) : trimmed
    case "on", "true", "enabled":
        return boolFields.contains(normField) ? TownL10n.string("decisions_cli_val_on", language: language) : trimmed
    case "local_only": return TownL10n.string("decisions_cli_val_local_only", language: language)
    case "local_first_escalate": return TownL10n.string("decisions_cli_val_local_first_escalate", language: language)
    case "cloud_with_airlock": return TownL10n.string("decisions_cli_val_cloud_with_airlock", language: language)
    case "cloud_direct": return TownL10n.string("decisions_cli_val_cloud_direct", language: language)
    case "active": return TownL10n.string("decisions_cli_val_active", language: language)
    case "archived": return TownL10n.string("decisions_cli_val_archived", language: language)
    default: return trimmed
    }
}

private func humanizeField(_ raw: String) -> String {
    raw
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "_", with: " ")
        .replacingOccurrences(of: "-", with: " ")
        .split(separator: " ")
        .map { $0.prefix(1).uppercased() + $0.dropFirst() }
        .joined(separator: " ")
}
