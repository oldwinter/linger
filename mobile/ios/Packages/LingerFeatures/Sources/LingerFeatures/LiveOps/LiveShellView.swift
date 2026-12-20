import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

public struct LiveShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        let status = store.headerStatus(colors: colors)
        let scope = store.core.identityScopeKey(nativeCoreActive: store.diagnostics.isNativeActive)
        VStack(spacing: 0) {
            WorkspaceHeader(
                title: TownL10n.string("live_title", language: language),
                hostLabel: store.headerHostLabel,
                statusLabel: status.label,
                statusDot: status.dot,
                onHostTap: { store.showHostSwitcher = true },
                actions: {
                    TownCompactIconButton(
                        icon: .townRefresh,
                        accessibilityLabel: TownL10n.string("common_refresh", language: language)
                    ) {
                        Task { await store.refreshAllScopes() }
                    }
                }
            )

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    ActivityHeading(
                        TownL10n.string("graphite_needs", language: language),
                        count: store.liveScope.pendingDecisions.count,
                        dotColor: colors.warn
                    )

                    if store.liveScope.pendingDecisions.isEmpty {
                        HStack(spacing: 10) {
                            TownIcon(.townCheck, size: 18, tint: colors.successDot)
                            Text(TownL10n.string("rooms_empty_unread_title", language: language))
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSecondary)
                            Spacer()
                        }
                        .padding(14)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .fill(colors.surface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                        .padding(.horizontal, 16)
                    } else {
                        ForEach(store.liveScope.pendingDecisions) { pending in
                            let attempt = OutboundAttempt(
                                scope: scope,
                                roomId: pending.roomId,
                                decisionId: pending.card.decisionId,
                                version: pending.card.version
                            )
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 8) {
                                    Text(pending.roomName)
                                        .font(TownTypography.badge.weight(.semibold))
                                        .foregroundStyle(colors.inkSecondary)
                                        .lineLimit(1)
                                    Spacer()
                                    if !pending.roomId.isEmpty {
                                        Button {
                                            store.selectTab(.rooms)
                                            Task {
                                                await store.openRoom(
                                                    pending.roomId,
                                                    focusMessageId: pending.messageId.isEmpty ? nil : pending.messageId
                                                )
                                            }
                                        } label: {
                                            HStack(spacing: 4) {
                                                Text(TownL10n.string("graphite_source", language: language))
                                                    .font(TownTypography.badge.weight(.medium))
                                                    .foregroundStyle(colors.info)
                                                TownIcon(.townChevronRight, size: 11, tint: colors.info)
                                            }
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.horizontal, 4)

                                // hidePendingStatusBadge = true avoids duplicate "Pending" badge directly beneath Needs Attention heading!
                                DecisionCardView(
                                    roomId: pending.roomId,
                                    card: pending.card,
                                    currentActorId: store.effectiveActorIdForDecisions,
                                    online: store.effectiveOnline,
                                    defaultExpanded: false,
                                    hidePendingStatusBadge: true,
                                    forceStackButtons: store.debugForceStackDecisionButtons,
                                    deliveryOutcomeOverride: store.outboundDeliveryTracker.outcomesByDecisionId[pending.card.decisionId],
                                    isOutboundAttemptLocked: store.outboundDeliveryTracker.isAttemptLocked(attempt),
                                    reviewDraftKey: store.reviewDraftKey(roomId: pending.roomId, card: pending.card),
                                    scopedDrafts: store.isolation.scopedDrafts,
                                    loadConnections: { await store.fetchExternalConnections() },
                                    fetchScreenshot: { decisionId, force in
                                        await store.fetchDecisionScreenshot(decisionId: decisionId, forceRefresh: force)
                                    },
                                    onVerifyDelivery: {
                                        store.showToast(TownL10n.string("ios_draft_verify_delivery_toast", language: language))
                                    },
                                    onSubmit: { submission in
                                        await store.submitDecision(roomId: pending.roomId, card: pending.card, submission: submission)
                                    }
                                )
                            }
                            .padding(.horizontal, 16)
                        }
                    }

                    if !store.liveScope.blockedTerminals.isEmpty {
                        ActivityHeading(
                            TownL10n.string("graphite_other", language: language),
                            count: store.liveScope.blockedTerminals.count,
                            dotColor: colors.infoDot
                        )
                        ForEach(store.liveScope.blockedTerminals) { term in
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 8) {
                                    TownIcon(.townTerminal, size: 16, tint: colors.codePlateInk)
                                    Text(term.name.isEmpty ? term.computerName : term.name)
                                        .font(TownTypography.rowTitle)
                                        .foregroundStyle(colors.codePlateInk)
                                    Spacer()
                                    TownBadge(
                                        label: term.roomName,
                                        background: colors.codePlateHeader,
                                        foreground: colors.codePlateMuted
                                    )
                                }
                                Text(term.title)
                                    .font(TownTypography.code)
                                    .foregroundStyle(colors.codePlateMuted)
                                    .lineLimit(2)
                            }
                            .padding(14)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .fill(colors.codePlateBg)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                            .stroke(colors.codePlateBorder, lineWidth: 0.75)
                                    )
                            )
                            .padding(.horizontal, 16)
                        }
                    }

                    Spacer(minLength: 24)
                }
            }
            .refreshable {
                await store.refreshAllScopes()
            }
        }
        .background(colors.canvasFlush)
    }
}
