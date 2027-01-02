import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

struct FeedView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Bindable var store: LingerAppStore
    let hub: BotHub
    @State private var allWaiting = false
    @State private var allWorking = false
    @State private var otherHosts = false
    @ScaledMetric(relativeTo: .body) private var faceSize = 48

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if !hub.bots.isEmpty {
                    ScrollView(.horizontal) {
                        LazyHStack(alignment: .top, spacing: 4) {
                            ForEach(hub.bots) { bot in
                                Button {
                                    store.chatNavigationPath.append(.profile(bot.id))
                                } label: {
                                    VStack(spacing: 6) {
                                        HubAvatar(store: store, bot: bot, size: faceSize)
                                        Text(bot.name)
                                            .font(TownTypography.badge.weight(bot.needsYou ? .semibold : .medium))
                                            .lineLimit(1)
                                            .foregroundStyle(bot.needsYou ? colors.ink : colors.inkSecondary)
                                    }
                                    .frame(width: faceSize + 30)
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("feed.bot." + bot.id)
                                .accessibilityValue(store.botPresence(bot))
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 12)
                    }
                    .scrollIndicators(.hidden)
                    .clipped()
                    TownHairline(color: colors.dividerInset)
                } else if store.helpersController.loaded {
                    Button { store.helpersShowCreateSheet = true } label: {
                        Label(store.hubText("createBot"), systemImage: "plus.circle")
                            .font(TownTypography.button)
                            .frame(minHeight: TownSpacing.touchTarget)
                            .foregroundStyle(colors.ink)
                    }
                    .buttonStyle(.plain)
                    .padding(.horizontal, 16)
                    TownHairline(color: colors.dividerInset)
                }

                VStack(alignment: .leading, spacing: 0) {
                    if !hub.pending.isEmpty {
                        let visiblePending = Array(hub.pending.prefix(allWaiting ? hub.pending.count : 3))
                        heading("needs", count: hub.pending.count)
                        ForEach(Array(visiblePending.enumerated()), id: \.element.id) { idx, item in
                            RequestRow(store: store, hub: hub, item: item)
                            if idx < visiblePending.count - 1 {
                                TownHairline(startInset: TownSpacing.rowDividerWellInset)
                            }
                        }
                        more(hub.pending.count, expanded: $allWaiting)
                    }
                    let running = hub.rooms.filter { hub.workingIDs.contains($0.id) && !hub.pendingRoomIDs.contains($0.id) }
                    if !running.isEmpty {
                        if !hub.pending.isEmpty {
                            TownHairline(color: colors.dividerInset).padding(.top, 4)
                        }
                        let visibleRunning = Array(running.prefix(allWorking ? running.count : 3))
                        heading("working", count: running.count, alert: false)
                        ForEach(Array(visibleRunning.enumerated()), id: \.element.id) { idx, room in
                            HubSessionRow(store: store, hub: hub, room: room, showHost: true)
                            if idx < visibleRunning.count - 1 {
                                TownHairline(startInset: TownSpacing.rowDividerWellInset)
                            }
                        }
                        more(running.count, expanded: $allWorking)
                    }
                    let otherRequests = (store.layoutPolicy.showTerminals && !store.liveScope.blockedTerminals.isEmpty)
                        || !store.liveScope.waitingWorkItems.isEmpty
                    if !store.isEffectivelyOffline && !otherRequests && hub.pending.isEmpty && running.isEmpty {
                        HStack(spacing: 8) {
                            TownIcon(.townCheck, size: 16, tint: colors.successText)
                            Text(store.hubText("caughtUp"))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 18)
                    }
                    if otherRequests {
                        TownHairline(startInset: TownSpacing.rowDividerWellInset)
                        Button {
                            store.updateLiveNavigation([])
                            store.liveSubTab = .needsYou
                            store.selectTab(.live)
                        } label: {
                            HStack(spacing: 12) {
                                TownRowIconWell(background: colors.needsYouBg, border: colors.needsYouBorder) {
                                    TownIcon(.townAlert, size: 17, tint: colors.needsYouInk)
                                }
                                Text(store.hubText("moreRequests"))
                                    .font(TownTypography.rowTitle)
                                    .foregroundStyle(colors.needsYouInk)
                                Spacer()
                                TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                            .frame(minHeight: 56)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(TownRowPressButtonStyle())
                    }
                    devices
                }
            }
        }
        .refreshable { await store.refreshHub() }
        .safeAreaInset(edge: .bottom) {
            VStack(spacing: 0) {
                TownHairline(color: colors.dividerInset)
                HStack(spacing: 8) {
                    Button { store.openGlobalSearch() } label: {
                        HStack(spacing: 9) {
                            TownIcon(.townSearch, size: 17, tint: colors.inkMuted)
                            Text(store.hubText("find"))
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSubtle)
                                .lineLimit(1)
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: TownSpacing.touchTarget)
                        .background(
                            Capsule()
                                .fill(colors.composerSurface)
                                .overlay(
                                    Capsule()
                                        .stroke(colors.composerBorder, lineWidth: colors.isDark ? 0.75 : 0.5)
                                )
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("feed.search")
                    HubNewButton(label: store.hubText("newSession"), primary: true) { store.createSession() }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(colors.hubCanvas)
            }
        }
    }

    private func heading(_ key: String, count: Int? = nil, alert: Bool = true) -> some View {
        HStack(spacing: 8) {
            Text(store.hubText(key))
                .font(TownTypography.eyebrow.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            if let count {
                if alert {
                    TownNeedsYouPill(count: count, accessibilityId: "feed.requestCount")
                } else {
                    Text(count.formatted())
                        .font(TownTypography.meta)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 6)
    }

    @ViewBuilder
    private func more(_ count: Int, expanded: Binding<Bool>) -> some View {
        if count > 3 {
            Button { expanded.wrappedValue.toggle() } label: {
                HStack(spacing: 6) {
                    Text(expanded.wrappedValue ? store.hubText("less")
                        : TownL10n.format("ios_hub_moreCount", language: language, Int64(count - 3)))
                        .font(TownTypography.button)
                    TownIcon(expanded.wrappedValue ? .townChevronUp : .townChevronRight, size: 12, tint: colors.inkSubtle)
                }
                .foregroundStyle(colors.inkSecondary)
                .frame(minHeight: TownSpacing.touchTarget)
                .padding(.horizontal, 16)
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder private var devices: some View {
        let other = store.savedHosts.filter { $0.id != store.activeHostProfile?.id }
        TownHairline(color: colors.dividerInset).padding(.top, 4)
        heading("devices")
        let connection = store.headerStatus(colors: colors)
        Button { store.showHostSwitcher = true } label: {
            HStack(spacing: 12) {
                TownRowIconWell {
                    TownIcon(.townCpu, size: 18, tint: colors.inkSecondary)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(store.headerHostLabel)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(connection.label)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                Circle().fill(connection.dot).frame(width: 8, height: 8)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(TownRowPressButtonStyle())
        .accessibilityIdentifier("feed.device")

        if !other.isEmpty {
            TownHairline(startInset: TownSpacing.rowDividerWellInset)
            HubDisclosure(title: store.hubText("disconnected"), count: other.count,
                          expanded: otherHosts) { otherHosts.toggle() }
                .padding(.horizontal, 16)
            if otherHosts {
                ForEach(other) { host in
                    Button { store.showHostSwitcher = true } label: {
                        HStack(spacing: 12) {
                            TownRowIconWell {
                                TownIcon(.townCpu, size: 17, tint: colors.inkMuted)
                            }
                            Text(host.name.isEmpty ? host.id : host.name)
                                .font(TownTypography.rowTitle)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(1)
                            Spacer()
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .frame(minHeight: 52)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(TownRowPressButtonStyle())
                }
            }
        }
        TownHairline(startInset: TownSpacing.rowDividerWellInset)
        Button { store.openConnect(returnTo: store.route) } label: {
            HStack(spacing: 12) {
                TownRowIconWell {
                    TownIcon(.townPlus, size: 18, tint: colors.ink)
                }
                Text(TownL10n.string("ios_host_switcher_add", language: language))
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(colors.ink)
                Spacer()
                TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(TownRowPressButtonStyle())
        .accessibilityIdentifier("feed.pair")
    }
}

/// Previews follow the same trusted title and requester rules as the full decision card.
public struct HubRequestPreview {
    public let requester: String
    public let title: String
    public let room: String

    public init(item: PendingDecisionDTO, bot: HubBot?, language: AppLanguagePreference) {
        let decoded = item.card.decodeTyped()
        room = sanitizeCliActionSingleLine(item.roomName, maxScalars: 120)
        let name = decisionRequesterName(decoded: decoded, botName: bot?.name)
        requester = name.isEmpty ? room : name
        let trusted = decisionCardDisplayTitle(decoded: decoded, language: language)
        title = trusted.isEmpty ? room : trusted
    }
}

struct RequestRow: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    let store: LingerAppStore
    let hub: BotHub
    let item: PendingDecisionDTO
    var large = false

    var body: some View {
        let bot = hub.requester(for: item)
        let preview = HubRequestPreview(item: item, bot: bot, language: store.languagePreference)
        Button { store.showSource(item, bot: bot) } label: {
            HStack(alignment: .center, spacing: 12) {
                if let bot {
                    HubAvatar(store: store, bot: bot, size: 34, status: true, requested: true)
                        .frame(width: TownSpacing.rowIconWell, height: TownSpacing.rowIconWell)
                } else {
                    TownRowIconWell(background: colors.needsYouBg, border: colors.needsYouBorder) {
                        TownIcon(.townAlert, size: 18, tint: colors.needsYouInk)
                    }
                }
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(preview.requester)
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        HubTime(value: item.createdAt)
                    }
                    HStack(alignment: .center, spacing: 8) {
                        Text(preview.title)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        TownNeedsYouStatusPill(
                            label: TownL10n.string("decisions_status_pending", language: language)
                        )
                    }
                    if large, !preview.room.isEmpty {
                        Text(preview.room)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: TownSpacing.touchTarget, alignment: .leading)
                .padding(.vertical, 8)
            }
            .padding(.horizontal, 16)
            .contentShape(Rectangle())
        }
        .buttonStyle(TownRowPressButtonStyle())
        .accessibilityIdentifier("request." + item.card.decisionId)
        .accessibilityValue(store.hubText("needs"))
    }
}
