import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Renders `connection_auth` decision cards: fetches connected integrations via
/// `settings.integrations.get`, lets the user pick a connected account chip, and enforces
/// never submitting a bare Approve without a selected `connection_id` (#AUDIT-10).
public struct ConnectionAuthDecisionView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let card: DecisionCardDTO
    public let payload: ConnectionAuthPayload
    public let pending: Bool
    public let busy: Bool
    public let busyAction: String?
    public let forceStackButtons: Bool
    public let loadConnections: () async -> [ExternalConnectionDTO]
    public let onDispatch: (String, DecisionSubmission) -> Void

    @State private var fetchedConnections: [ExternalConnectionDTO] = []
    @State private var selectedConnectionId: String?
    @State private var hasLoaded = false

    public init(
        card: DecisionCardDTO,
        payload: ConnectionAuthPayload,
        pending: Bool,
        busy: Bool,
        busyAction: String?,
        forceStackButtons: Bool = false,
        loadConnections: @escaping () async -> [ExternalConnectionDTO],
        onDispatch: @escaping (String, DecisionSubmission) -> Void
    ) {
        self.card = card
        self.payload = payload
        self.pending = pending
        self.busy = busy
        self.busyAction = busyAction
        self.forceStackButtons = forceStackButtons
        self.loadConnections = loadConnections
        self.onDispatch = onDispatch
    }

    private var humanAppName: String {
        let formatted = formatConnectorDisplayName(payload.appKey)
        return formatted.isEmpty ? payload.appKey : formatted
    }

    private var matchingConnections: [ExternalConnectionDTO] {
        matchConnectedExternalConnections(appKey: payload.appKey, connections: fetchedConnections)
    }

    private var approveSubmission: DecisionSubmission? {
        buildConnectionAuthApproveSubmission(selectedConnectionId: selectedConnectionId, expectedVersion: card.version)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            let appDisplay: String = {
                if let account = payload.account, !account.isEmpty {
                    return "\(humanAppName) (\(account))"
                }
                return humanAppName
            }()
            if !appDisplay.isEmpty {
                Text(TownL10n.format("decisions_app_line", language: language, appDisplay))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.ink)
            }

            if pending {
                if !matchingConnections.isEmpty {
                    Text(TownL10n.string("decisions_conn_auth_select_label", language: language))
                        .font(TownTypography.eyebrow)
                        .foregroundStyle(colors.inkMuted)

                    TownFlowLayout(spacing: 8, lineSpacing: 6) {
                        ForEach(matchingConnections) { conn in
                            let selected = conn.id == selectedConnectionId
                            Button {
                                selectedConnectionId = conn.id
                            } label: {
                                Text(conn.displayTitle)
                                    .font(TownTypography.badge.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(selected ? colors.onPrimary : colors.ink)
                                    .lineLimit(1)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 7)
                                    .background(
                                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                                            .fill(selected ? colors.ink : colors.muted)
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                                    .stroke(selected ? colors.ink : colors.borderHairline, lineWidth: 0.75)
                                            )
                                    )
                            }
                            .buttonStyle(.plain)
                            .disabled(busy)
                        }
                    }
                } else if hasLoaded {
                    let fallbackApp = humanAppName.isEmpty
                        ? TownL10n.string("decisions_connected_apps_default", language: language)
                        : humanAppName
                    DecisionDesktopRequiredNote(
                        text: TownL10n.format("decisions_conn_auth_none_hint", language: language, fallbackApp)
                    )
                }

                TownAdaptiveActionBar(forceStack: forceStackButtons) {
                    TownSecondaryButton(
                        label: TownL10n.string(busyAction == DecisionVerb.deny ? "decisions_denying" : "decisions_deny", language: language),
                        loading: busy && busyAction == DecisionVerb.deny,
                        enabled: !busy
                    ) {
                        onDispatch(
                            DecisionVerb.deny,
                            DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: card.version)
                        )
                    }
                } primary: {
                    TownPrimaryButton(
                        label: TownL10n.string(busyAction == DecisionVerb.approve ? "decisions_approving" : "decisions_approve_access", language: language),
                        loading: busy && busyAction == DecisionVerb.approve,
                        enabled: !busy && approveSubmission != nil
                    ) {
                        guard let sub = approveSubmission else { return }
                        onDispatch(DecisionVerb.approve, sub)
                    }
                }
            }
        }
        .task(id: "\(card.decisionId):\(pending)") {
            guard pending else { return }
            let loaded = await loadConnections()
            fetchedConnections = loaded
            hasLoaded = true
            let matched = matchConnectedExternalConnections(appKey: payload.appKey, connections: loaded)
            if let preset = payload.connectionId, matched.contains(where: { $0.id == preset }) {
                selectedConnectionId = preset
            } else if selectedConnectionId == nil || !matched.contains(where: { $0.id == selectedConnectionId }) {
                selectedConnectionId = matched.first?.id
            }
        }
    }
}
