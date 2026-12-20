import LingerCoreBridge
import LingerDesignSystem
import SwiftUI

public struct LiveShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        VStack(spacing: 0) {
            WorkspaceHeader(
                title: TownL10n.string("live_title", language: language),
                hostLabel: store.core.activeHost?.name ?? TownL10n.string("rooms_host_demo", language: language),
                statusLabel: TownL10n.string(store.core.isConnected ? "status_online" : "status_offline", language: language),
                statusDot: store.core.isConnected ? colors.successDot : colors.dangerDot,
                onHostTap: { store.activeTab = .more },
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
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 10) {
                                    TownAgentAvatarView(
                                        spec: store.avatarSpec(
                                            forActorId: pending.card.requester?.id ?? "",
                                            fallbackSeed: pending.roomName
                                        ),
                                        size: 38,
                                        presence: .warning
                                    )
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(pending.card.title)
                                            .font(TownTypography.cardTitle)
                                            .foregroundStyle(colors.ink)
                                        Text(pending.roomName)
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                    Spacer()
                                }
                                if let intent = pending.card.intent, !intent.isEmpty {
                                    Text(intent)
                                        .font(TownTypography.body)
                                        .foregroundStyle(colors.inkSecondary)
                                }
                                HStack {
                                    Spacer()
                                    Button {
                                        Task { await store.approvePendingDecision(pending) }
                                    } label: {
                                        Text(TownL10n.string("decisions_approve", language: language))
                                            .font(TownTypography.button)
                                            .foregroundStyle(colors.onPrimary)
                                            .padding(.horizontal, 14)
                                            .padding(.vertical, 8)
                                            .background(
                                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                                    .fill(colors.ink)
                                            )
                                    }
                                    .buttonStyle(.plain)
                                }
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
