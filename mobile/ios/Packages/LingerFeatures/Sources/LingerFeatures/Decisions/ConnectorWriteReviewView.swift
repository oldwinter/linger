import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Same-screen Outbound Draft Review & Generic Connector Write renderer (strictly aligned with PR #1397 & PR #1802):
/// - Same-screen display of Sources, Recipient Scope (To / CC / BCC / Channel), Subject, Payload Digest lock & Body
/// - Strict recipient validation: non-empty To, CC-only, BCC-only all pass; empty/malformed/wrong-actor block with readable hint
/// - In-memory review draft editing persisted strictly on `ScopedDraftsStore` by `(device, user, room, decision, version, digest)`
///   (retained across Light/Dark toggles and page round-trips; atomically cleared on host/account switch)
/// - Mandatory two-step confirmation after ANY edit to body or recipients
/// - Three-state delivery outcome banner (Delivered / Failed / Outcome Unknown) with hard no-auto-resend lock
public struct ConnectorWriteReviewView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let roomId: String
    public let actorId: String
    public let card: DecisionCardDTO
    public let payload: ConnectorWritePayload
    public let pending: Bool
    public let busy: Bool
    public let busyAction: String?
    public let online: Bool
    public let deliveryOutcomeOverride: OutboundDeliveryOutcome?
    public let isAttemptLocked: Bool
    public let defaultExpanded: Bool
    public let forceStackButtons: Bool
    public let reviewDraftKey: DecisionReviewDraftKey
    public let scopedDrafts: ScopedDraftsStore
    public let draftRevision: UInt64
    public let onVerifyDelivery: () -> Void
    public let onJumpToSource: ((String) -> Void)?
    public let onDispatch: (String, DecisionSubmission) -> Void

    @State private var detailsExpanded: Bool
    @State private var isEditing: Bool = false
    @State private var isArmedForRevisedConfirm: Bool = false
    @State private var bodyText: String = ""
    @State private var toInput: String = ""
    @State private var ccInput: String = ""
    @State private var bccInput: String = ""
    @State private var didHydrateDraft: Bool = false

    public init(
        roomId: String,
        actorId: String,
        card: DecisionCardDTO,
        payload: ConnectorWritePayload,
        pending: Bool,
        busy: Bool,
        busyAction: String?,
        online: Bool,
        deliveryOutcomeOverride: OutboundDeliveryOutcome? = nil,
        isAttemptLocked: Bool = false,
        defaultExpanded: Bool = false,
        forceStackButtons: Bool = false,
        reviewDraftKey: DecisionReviewDraftKey,
        scopedDrafts: ScopedDraftsStore,
        draftRevision: UInt64 = 0,
        onVerifyDelivery: @escaping () -> Void,
        onJumpToSource: ((String) -> Void)? = nil,
        onDispatch: @escaping (String, DecisionSubmission) -> Void
    ) {
        self.roomId = roomId
        self.actorId = actorId
        self.card = card
        self.payload = payload
        self.pending = pending
        self.busy = busy
        self.busyAction = busyAction
        self.online = online
        self.deliveryOutcomeOverride = deliveryOutcomeOverride
        self.isAttemptLocked = isAttemptLocked
        self.defaultExpanded = defaultExpanded
        self.forceStackButtons = forceStackButtons
        self.reviewDraftKey = reviewDraftKey
        self.scopedDrafts = scopedDrafts
        self.draftRevision = draftRevision
        self.onVerifyDelivery = onVerifyDelivery
        self.onJumpToSource = onJumpToSource
        self.onDispatch = onDispatch
        self._detailsExpanded = State(initialValue: defaultExpanded || payload.isOutboundMessage)
    }

    private var isOutbound: Bool { payload.isOutboundMessage }
    private var originalMessage: ConnectorConfirmationMessageModel? { payload.message }

    private var effectiveTo: [String] {
        guard isOutbound, didHydrateDraft else { return originalMessage?.to ?? [] }
        return OutboundRecipientValidator.parseRecipientList(toInput)
    }

    private var effectiveCc: [String] {
        guard isOutbound, didHydrateDraft else { return originalMessage?.cc ?? [] }
        return OutboundRecipientValidator.parseRecipientList(ccInput)
    }

    private var effectiveBcc: [String] {
        guard isOutbound, didHydrateDraft else { return originalMessage?.bcc ?? [] }
        return OutboundRecipientValidator.parseRecipientList(bccInput)
    }

    private var effectiveBody: String {
        guard isOutbound, didHydrateDraft else { return originalMessage?.body ?? "" }
        return bodyText
    }

    private var bodyModified: Bool {
        guard let orig = originalMessage?.body else { return false }
        return didHydrateDraft && bodyText != orig
    }

    private var recipientsModified: Bool {
        guard let orig = originalMessage, didHydrateDraft else { return false }
        return effectiveTo != orig.to || effectiveCc != orig.cc || effectiveBcc != orig.bcc
    }

    private var hasRevisions: Bool {
        bodyModified || recipientsModified
    }

    private var validationResult: OutboundRecipientValidationResult {
        OutboundRecipientValidator.validate(
            card: card,
            payload: payload,
            actorId: actorId,
            to: effectiveTo,
            cc: effectiveCc,
            bcc: effectiveBcc
        )
    }

    private var canEditDraft: Bool {
        isOutbound
            && pending
            && !isAttemptLocked
            && payload.editableBody
            && card.hasValidPayloadDigest
            && !actorId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && actorId == card.decisionOwner.id
    }

    private var effectiveSettledOutcome: OutboundDeliveryOutcome? {
        if let override = deliveryOutcomeOverride {
            return override
        }
        if isOutbound && !card.isPending {
            return OutboundDeliveryOutcome.from(status: card.status)
        }
        if isOutbound && isAttemptLocked {
            return .outcomeUnknown
        }
        return nil
    }

    private var allSources: [String] {
        var list = payload.sources
        if let attachments = originalMessage?.attachments {
            for att in attachments where !list.contains(att) {
                list.append(att)
            }
        }
        return list
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            // Settled or locked delivery outcome banner (Delivered / Failed / Outcome Unknown / Not sent)
            if let outcome = effectiveSettledOutcome {
                deliveryOutcomeCard(outcome)
            }

            // App + Account + Payload Lock metadata chips
            metadataChipsRow

            if isOutbound {
                outboundReviewBody
            } else {
                genericConnectorWriteBody
            }

            if pending {
                actionSection
            }
        }
        .onAppear {
            hydrateDraftIfNeeded()
        }
        .onChange(of: reviewDraftKey) { _, _ in
            didHydrateDraft = false
            hydrateDraftIfNeeded()
        }
        .onChange(of: draftRevision) { _, _ in
            didHydrateDraft = false
            hydrateDraftIfNeeded()
        }
    }

    // MARK: - Metadata & Delivery Outcome

    private var metadataChipsRow: some View {
        let appDisplay = formatConnectorDisplayName(payload.app)
        let shortDigest = card.payloadDigest.map { formatShortPayloadDigest($0) }
        return Group {
            if !appDisplay.isEmpty || !payload.account.isEmpty || shortDigest != nil {
                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    if !appDisplay.isEmpty {
                        TownBadge(label: appDisplay, dotColor: colors.infoDot)
                    }
                    if !payload.account.isEmpty {
                        TownBadge(label: payload.account)
                    }
                    if let shortDigest, !shortDigest.isEmpty {
                        TownBadge(
                            label: TownL10n.format("ios_draft_payload_lock_short", language: language, shortDigest),
                            dotColor: card.hasValidPayloadDigest ? colors.successDot : colors.dangerDot
                        )
                    }
                }
            }
        }
    }

    private func deliveryOutcomeCard(_ outcome: OutboundDeliveryOutcome) -> some View {
        let dotColor: Color
        let tintColor: Color
        let bgColor: Color
        switch outcome {
        case .delivered:
            dotColor = colors.successDot
            tintColor = colors.successText
            bgColor = colors.successSoft
        case .failed:
            dotColor = colors.dangerDot
            tintColor = colors.danger
            bgColor = colors.dangerSoft
        case .outcomeUnknown:
            dotColor = colors.warn
            tintColor = colors.warnText
            bgColor = colors.warnSoft
        case .cancelled:
            dotColor = colors.inkSubtle
            tintColor = colors.inkSecondary
            bgColor = colors.muted
        }

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 7) {
                Circle()
                    .fill(dotColor)
                    .frame(width: 7, height: 7)
                Text(TownL10n.string(outcome.labelKey, language: language))
                    .font(TownTypography.meta.weight(.semibold))
                    .foregroundStyle(tintColor)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }

            if outcome == .outcomeUnknown {
                Text(TownL10n.string("ios_draft_unknown_no_resend_hint", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)

                TownSecondaryButton(
                    label: TownL10n.string("ios_draft_verify_delivery_btn", language: language),
                    leadingIcon: .townGlobe,
                    action: onVerifyDelivery
                )
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(bgColor)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(dotColor.opacity(0.32), lineWidth: 0.75)
                )
        )
    }

    // MARK: - Outbound Same-Screen Review Surface

    private var outboundReviewBody: some View {
        VStack(alignment: .leading, spacing: 6) {
            if hasRevisions && !isEditing {
                HStack(spacing: 6) {
                    Circle().fill(colors.warn).frame(width: 6, height: 6)
                    Text(TownL10n.string("graphite_draft_changed", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.warnText)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(colors.warnSoft)
                )
            }

            // 1. Sources (always visible on same screen when present)
            if !allSources.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(TownL10n.string("ios_draft_sources_heading", language: language))
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(colors.inkMuted)
                    TownFlowLayout(spacing: 5, lineSpacing: 4) {
                        ForEach(allSources, id: \.self) { src in
                            Button {
                                onJumpToSource?(src)
                            } label: {
                                HStack(spacing: 4) {
                                    TownIcon(.townLink, size: 11, tint: colors.inkSecondary)
                                    Text(src)
                                        .font(TownTypography.badge.weight(.medium))
                                        .foregroundStyle(colors.ink)
                                        .lineLimit(1)
                                }
                                .padding(.horizontal, 7)
                                .padding(.vertical, 4)
                                .background(
                                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                                        .fill(colors.canvas)
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                                .stroke(colors.borderHairline, lineWidth: 0.75)
                                        )
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }

            // 2. Same-screen Recipient Scope (To / CC / BCC / Channel) + Subject + Body
            VStack(alignment: .leading, spacing: 5) {
                if isEditing {
                    editingFieldsView
                } else {
                    previewRecipientRows
                    if let subject = originalMessage?.subject, !subject.isEmpty {
                        TownHairline(color: colors.borderHairline)
                        Text(TownL10n.format("decisions_email_subject", language: language, subject))
                            .font(TownTypography.meta.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let attachments = originalMessage?.attachments, !attachments.isEmpty {
                        Text(TownL10n.format("graphite_draft_files", language: language, attachments.joined(separator: ", ")))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !effectiveBody.isEmpty {
                        TownHairline(color: colors.borderHairline)
                        Text(effectiveBody)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .padding(9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(colors.muted)
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.5)
                    )
            )

            // Optional extra structured fields
            if !payload.fields.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(payload.fields) { field in
                        HStack(alignment: .top, spacing: 6) {
                            Text("\(field.label):")
                                .font(TownTypography.badge.weight(.semibold))
                                .foregroundStyle(colors.inkMuted)
                            Text(field.value)
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.ink)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var previewRecipientRows: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(TownL10n.string("ios_draft_recipients_heading", language: language))
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(colors.inkMuted)

            if !effectiveTo.isEmpty {
                recipientLine(
                    label: TownL10n.string("ios_draft_to_label", language: language),
                    value: effectiveTo.joined(separator: ", ")
                )
            }
            if !effectiveCc.isEmpty {
                recipientLine(
                    label: TownL10n.string("ios_draft_cc_label", language: language),
                    value: effectiveCc.joined(separator: ", ")
                )
            }
            if !effectiveBcc.isEmpty {
                recipientLine(
                    label: TownL10n.string("ios_draft_bcc_label", language: language),
                    value: effectiveBcc.joined(separator: ", ")
                )
            }
            if let dest = originalMessage?.destination, !dest.isEmpty {
                recipientLine(
                    label: TownL10n.string("ios_draft_channel_label", language: language),
                    value: dest
                )
            }
        }
    }

    private func recipientLine(label: String, value: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Text("\(label):")
                .font(TownTypography.badge.weight(.semibold))
                .foregroundStyle(colors.inkMuted)
            Text(value)
                .font(TownTypography.meta)
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
    }

    private var editingFieldsView: some View {
        VStack(alignment: .leading, spacing: 8) {
            if payload.isEmailChannel || (originalMessage?.destination?.isEmpty ?? true) {
                TownLabeledTextField(
                    label: TownL10n.string("ios_draft_to_label", language: language),
                    placeholder: TownL10n.string("ios_draft_recipients_placeholder", language: language),
                    text: Binding(
                        get: { toInput },
                        set: { newVal in
                            toInput = newVal
                            persistInMemoryDraft()
                        }
                    ),
                    keyboardType: .emailAddress
                )
                TownLabeledTextField(
                    label: TownL10n.string("ios_draft_cc_label", language: language),
                    placeholder: TownL10n.string("ios_draft_recipients_placeholder", language: language),
                    text: Binding(
                        get: { ccInput },
                        set: { newVal in
                            ccInput = newVal
                            persistInMemoryDraft()
                        }
                    ),
                    keyboardType: .emailAddress
                )
                TownLabeledTextField(
                    label: TownL10n.string("ios_draft_bcc_label", language: language),
                    placeholder: TownL10n.string("ios_draft_recipients_placeholder", language: language),
                    text: Binding(
                        get: { bccInput },
                        set: { newVal in
                            bccInput = newVal
                            persistInMemoryDraft()
                        }
                    ),
                    keyboardType: .emailAddress
                )
            }

            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(TownL10n.string("graphite_draft_label", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    Text("\(bodyText.count)/\(DecisionCardConstants.maxOutboundEditedBodyChars)")
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSubtle)
                }
                TextEditor(
                    text: Binding(
                        get: { bodyText },
                        set: { next in
                            if next.count <= DecisionCardConstants.maxOutboundEditedBodyChars {
                                bodyText = next
                                persistInMemoryDraft()
                            }
                        }
                    )
                )
                .font(TownTypography.body)
                .foregroundStyle(colors.ink)
                .scrollContentBackground(.hidden)
                .frame(minHeight: 110, maxHeight: 220)
                .padding(8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(colors.borderStrong, lineWidth: 0.75)
                        )
                )
            }
        }
    }

    // MARK: - Generic (Non-Message) Connector Write Body

    private var genericConnectorWriteBody: some View {
        let hasExpandableFields = payload.fields.count > 1 || payload.fields.contains { $0.value.count > 48 || $0.value.contains("\n") }
        let hasExpandableInput = payload.fields.isEmpty && !payload.input.isEmpty && (payload.input.count > 48 || payload.input.contains("\n"))
        let hasDetails = hasExpandableFields || hasExpandableInput

        return VStack(alignment: .leading, spacing: 7) {
            if let first = payload.fields.first {
                let summary = payload.fields.count > 1
                    ? "\(first.label): \(first.value) (+\(payload.fields.count - 1))"
                    : "\(first.label): \(first.value)"
                Text(summary)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
            } else if !payload.input.isEmpty {
                Text(payload.input)
                    .font(TownTypography.code)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
            }

            if hasDetails {
                DecisionDetailsToggleRow(
                    label: TownL10n.string("decisions_details", language: language),
                    expanded: detailsExpanded
                ) {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        detailsExpanded.toggle()
                    }
                }
                if detailsExpanded {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(payload.fields) { field in
                            HStack(alignment: .top, spacing: 6) {
                                Text("\(field.label):")
                                    .font(TownTypography.badge.weight(.semibold))
                                    .foregroundStyle(colors.inkMuted)
                                Text(field.value)
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: 0)
                            }
                        }
                        if hasExpandableInput {
                            Text(payload.input)
                                .font(TownTypography.code)
                                .foregroundStyle(colors.ink)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(colors.muted))
                        }
                    }
                }
            }
        }
    }

    // MARK: - Actions, Validation Guards & Mandatory Revised Two-Step Confirmation

    @ViewBuilder
    private var actionSection: some View {
        if isOutbound {
            if isAttemptLocked {
                // Hard no-auto-resend redline: locked after an outbound attempt has been launched.
                EmptyView()
            } else if !online {
                DecisionAlertBanner(
                    text: TownL10n.string("ios_draft_offline_no_send", language: language),
                    isDanger: false
                )
                TownSecondaryButton(
                    label: TownL10n.string("decisions_email_dont_send", language: language),
                    enabled: !busy
                ) {
                    dispatchDeny()
                }
            } else {
                switch validationResult {
                case .unauthorizedActor:
                    DecisionDesktopRequiredNote(
                        text: TownL10n.string("ios_draft_readonly_notice", language: language)
                    )

                case .staleDigest:
                    DecisionAlertBanner(
                        text: TownL10n.string("graphite_draft_stale", language: language),
                        isDanger: true
                    )
                    TownSecondaryButton(
                        label: TownL10n.string("decisions_email_dont_send", language: language),
                        enabled: !busy
                    ) {
                        dispatchDeny()
                    }

                case .missingRecipients:
                    DecisionAlertBanner(
                        text: TownL10n.string("graphite_draft_missing", language: language),
                        isDanger: true
                    )
                    if isEditing {
                        editingControlsRow
                    } else {
                        TownAdaptiveActionBar(forceStack: forceStackButtons) {
                            TownSecondaryButton(
                                label: TownL10n.string("decisions_email_dont_send", language: language),
                                enabled: !busy
                            ) {
                                dispatchDeny()
                            }
                            .accessibilityIdentifier("decision.skip." + card.decisionId)
                        } primary: {
                            if canEditDraft {
                                TownSecondaryButton(
                                    label: TownL10n.string("graphite_draft_edit", language: language),
                                    enabled: !busy
                                ) {
                                    isEditing = true
                                    persistInMemoryDraft()
                                }
                            } else {
                                TownPrimaryButton(
                                    label: TownL10n.string("decisions_email_send_approve", language: language),
                                    enabled: false
                                ) {}
                            }
                        }
                    }

                case .invalidRecipientFormat(let invalidList):
                    DecisionAlertBanner(
                        text: TownL10n.format("ios_draft_invalid_recipient", language: language, invalidList.joined(separator: ", ")),
                        isDanger: true
                    )
                    if isEditing {
                        editingControlsRow
                    } else {
                        TownAdaptiveActionBar(forceStack: forceStackButtons) {
                            TownSecondaryButton(
                                label: TownL10n.string("decisions_email_dont_send", language: language),
                                enabled: !busy
                            ) {
                                dispatchDeny()
                            }
                            .accessibilityIdentifier("decision.skip." + card.decisionId)
                        } primary: {
                            if canEditDraft {
                                TownSecondaryButton(
                                    label: TownL10n.string("graphite_draft_edit", language: language),
                                    enabled: !busy
                                ) {
                                    isEditing = true
                                    persistInMemoryDraft()
                                }
                            } else {
                                TownPrimaryButton(
                                    label: TownL10n.string("decisions_email_send_approve", language: language),
                                    enabled: false
                                ) {}
                            }
                        }
                    }

                case .valid:
                    if isEditing {
                        editingControlsRow
                    } else if isArmedForRevisedConfirm && hasRevisions {
                        revisedSecondConfirmationPanel
                    } else {
                        if canEditDraft {
                            TownSecondaryButton(
                                label: TownL10n.string("graphite_draft_edit", language: language),
                                leadingIcon: .townCompose,
                                enabled: !busy
                            ) {
                                isArmedForRevisedConfirm = false
                                isEditing = true
                                persistInMemoryDraft()
                            }
                        }

                        TownAdaptiveActionBar(forceStack: forceStackButtons) {
                            TownDestructiveButton(
                                label: TownL10n.string(busyAction == DecisionVerb.deny ? "decisions_denying" : "decisions_email_dont_send", language: language),
                                loading: busy && busyAction == DecisionVerb.deny,
                                enabled: !busy
                            ) {
                                dispatchDeny()
                            }
                            .accessibilityIdentifier("decision.skip." + card.decisionId)
                        } primary: {
                            TownPrimaryButton(
                                label: TownL10n.string(
                                    busyAction == DecisionVerb.approve
                                        ? "decisions_approving"
                                        : (hasRevisions ? "graphite_draft_preview" : "decisions_email_send_approve"),
                                    language: language
                                ),
                                loading: busy && busyAction == DecisionVerb.approve,
                                enabled: !busy && !effectiveBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ) {
                                if hasRevisions {
                                    // HARD REDLINE: edited draft ALWAYS requires explicit second confirmation!
                                    isArmedForRevisedConfirm = true
                                    persistInMemoryDraft()
                                } else {
                                    dispatchApprove()
                                }
                            }
                        }

                        if payload.canRemember && !hasRevisions {
                            TownSecondaryButton(
                                label: TownL10n.string(busyAction == "approve_remember" ? "decisions_approving" : "decisions_approve_always", language: language),
                                loading: busy && busyAction == "approve_remember",
                                enabled: !busy
                            ) {
                                onDispatch(
                                    "approve_remember",
                                    DecisionSubmission(
                                        decision: DecisionVerb.approve,
                                        expectedVersion: card.version,
                                        remember: true,
                                        expectedDigest: card.hasValidPayloadDigest ? card.payloadDigest : nil,
                                        outbound: true
                                    )
                                )
                            }
                        }
                    }
                }
            }
        } else {
            // Non-outbound generic connector write
            ApproveDenyActionBar(
                card: card,
                pending: pending,
                busy: busy,
                busyAction: busyAction,
                approveLabel: TownL10n.string("decisions_approve", language: language),
                denyLabel: TownL10n.string("decisions_email_dont_send", language: language),
                requireDenyReason: false,
                forceStackButtons: forceStackButtons,
                onDispatch: onDispatch
            )
            if payload.canRemember {
                TownSecondaryButton(
                    label: TownL10n.string(busyAction == "approve_remember" ? "decisions_approving" : "decisions_approve_always", language: language),
                    loading: busy && busyAction == "approve_remember",
                    enabled: !busy
                ) {
                    onDispatch(
                        "approve_remember",
                        DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: card.version, remember: true)
                    )
                }
            }
        }
    }

    private var editingControlsRow: some View {
        let canPreview = !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && validationResult.isValid
        return TownAdaptiveActionBar(forceStack: forceStackButtons) {
            TownSecondaryButton(
                label: TownL10n.string("graphite_draft_cancel", language: language),
                enabled: !busy
            ) {
                resetDraftEdits()
            }
        } primary: {
            TownPrimaryButton(
                label: TownL10n.string("graphite_draft_preview", language: language),
                enabled: !busy && canPreview
            ) {
                isEditing = false
                if hasRevisions {
                    isArmedForRevisedConfirm = true
                }
                persistInMemoryDraft()
            }
        }
    }

    private var revisedSecondConfirmationPanel: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(TownL10n.string("ios_draft_confirm_revised_title", language: language))
                .font(TownTypography.rowTitle.weight(.semibold))
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)

            Text(TownL10n.string("ios_draft_confirm_revised_body", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)

            TownAdaptiveActionBar(forceStack: forceStackButtons) {
                TownSecondaryButton(
                    label: TownL10n.string("ios_draft_back_to_edit_btn", language: language),
                    enabled: !busy
                ) {
                    isArmedForRevisedConfirm = false
                    isEditing = true
                    persistInMemoryDraft()
                }
            } primary: {
                TownPrimaryButton(
                    label: TownL10n.string(busyAction == DecisionVerb.approve ? "decisions_approving" : "ios_draft_confirm_revised_btn", language: language),
                    loading: busy && busyAction == DecisionVerb.approve,
                    enabled: !busy && validationResult.isValid
                ) {
                    dispatchApprove()
                }
            }

            TownDestructiveButton(
                label: TownL10n.string("decisions_email_dont_send", language: language),
                enabled: !busy
            ) {
                dispatchDeny()
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.warnSoft)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.warn.opacity(0.42), lineWidth: 1)
                )
        )
    }

    // MARK: - Scoped In-Memory Draft Persistence & Dispatch

    private func hydrateDraftIfNeeded() {
        guard !didHydrateDraft else { return }
        didHydrateDraft = true
        let orig = originalMessage
        if let saved = scopedDrafts.reviewDraft(for: reviewDraftKey) {
            isEditing = saved.isEditing
            isArmedForRevisedConfirm = saved.isArmedForConfirmation
            bodyText = saved.revisedBody ?? (orig?.body ?? "")
            toInput = (saved.revisedTo ?? orig?.to ?? []).joined(separator: ", ")
            ccInput = (saved.revisedCc ?? orig?.cc ?? []).joined(separator: ", ")
            bccInput = (saved.revisedBcc ?? orig?.bcc ?? []).joined(separator: ", ")
        } else {
            isEditing = false
            isArmedForRevisedConfirm = false
            bodyText = orig?.body ?? ""
            toInput = (orig?.to ?? []).joined(separator: ", ")
            ccInput = (orig?.cc ?? []).joined(separator: ", ")
            bccInput = (orig?.bcc ?? []).joined(separator: ", ")
        }
    }

    private func persistInMemoryDraft() {
        guard canEditDraft else { return }
        let draft = DecisionReviewDraft(
            isEditing: isEditing,
            isArmedForConfirmation: isArmedForRevisedConfirm,
            revisedBody: bodyModified ? bodyText : nil,
            revisedTo: (effectiveTo != (originalMessage?.to ?? [])) ? effectiveTo : nil,
            revisedCc: (effectiveCc != (originalMessage?.cc ?? [])) ? effectiveCc : nil,
            revisedBcc: (effectiveBcc != (originalMessage?.bcc ?? [])) ? effectiveBcc : nil
        )
        scopedDrafts.saveReviewDraft(draft, for: reviewDraftKey)
    }

    private func resetDraftEdits() {
        let orig = originalMessage
        isEditing = false
        isArmedForRevisedConfirm = false
        bodyText = orig?.body ?? ""
        toInput = (orig?.to ?? []).joined(separator: ", ")
        ccInput = (orig?.cc ?? []).joined(separator: ", ")
        bccInput = (orig?.bcc ?? []).joined(separator: ", ")
        scopedDrafts.saveReviewDraft(nil, for: reviewDraftKey)
    }

    private func dispatchApprove() {
        let submission = DecisionSubmission(
            decision: DecisionVerb.approve,
            expectedVersion: card.version,
            editedBody: bodyModified ? bodyText : nil,
            editedTo: (effectiveTo != (originalMessage?.to ?? [])) ? effectiveTo : nil,
            editedCc: (effectiveCc != (originalMessage?.cc ?? [])) ? effectiveCc : nil,
            editedBcc: (effectiveBcc != (originalMessage?.bcc ?? [])) ? effectiveBcc : nil,
            expectedDigest: card.hasValidPayloadDigest ? card.payloadDigest : nil,
            outbound: true
        )
        isArmedForRevisedConfirm = false
        scopedDrafts.saveReviewDraft(nil, for: reviewDraftKey)
        onDispatch(DecisionVerb.approve, submission)
    }

    private func dispatchDeny() {
        // Clicking Don't send preserves original intent without submitting edited_body.
        isArmedForRevisedConfirm = false
        isEditing = false
        scopedDrafts.saveReviewDraft(nil, for: reviewDraftKey)
        let submission = DecisionSubmission(
            decision: DecisionVerb.deny,
            expectedVersion: card.version,
            expectedDigest: card.hasValidPayloadDigest ? card.payloadDigest : nil,
            outbound: true
        )
        onDispatch(DecisionVerb.deny, submission)
    }
}
