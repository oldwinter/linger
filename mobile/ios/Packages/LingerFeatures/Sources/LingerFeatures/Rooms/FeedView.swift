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
    @ScaledMetric(relativeTo: .body) private var faceSize = 47

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if store.canShowModeInvitation, let reason = store.modeSession.invitation() {
                    ModeInvitationBanner(
                        reason: reason,
                        onStaySimple: { store.setInterfaceMode(.simple) },
                        onPreviewExpert: { store.previewExpertMode() },
                        onClose: {
                            store.modeSession.markInvitationShown()
                            store.dismissedModeInvitation = true
                        }
                    )
                }
                if !hub.bots.isEmpty {
                    ScrollView(.horizontal) {
                        LazyHStack(alignment: .top, spacing: 6) {
                            ForEach(hub.bots) { bot in
                                Button {
                                    store.chatNavigationPath.append(.profile(bot.id))
                                } label: {
                                    VStack(spacing: 6) {
                                        HubAvatar(store: store, bot: bot, size: faceSize)
                                        Text(bot.name).font(.caption2.weight(.medium)).lineLimit(1)
                                            .foregroundStyle(bot.needsYou ? colors.ink : colors.hubHint)
                                    }
                                    .frame(width: faceSize + 19)
                                }
                                .accessibilityIdentifier("feed.bot." + bot.id)
                                .accessibilityValue(store.botPresence(bot))
                            }
                        }.padding(.horizontal, 12).padding(.vertical, 10)
                    }.scrollIndicators(.hidden).clipped()
                } else if store.helpersController.loaded {
                    Button { store.helpersShowCreateSheet = true } label: {
                        Label(store.hubText("createBot"), systemImage: "plus.circle")
                            .frame(minHeight: 44).foregroundStyle(colors.hubAction)
                    }.padding(.horizontal, 16)
                }
                VStack(alignment: .leading, spacing: 0) {
                    if !hub.pending.isEmpty {
                        heading("needs", count: hub.pending.count)
                        ForEach(hub.pending.prefix(allWaiting ? hub.pending.count : 3)) { item in
                            RequestRow(store: store, hub: hub, item: item)
                        }
                        more(hub.pending.count, expanded: $allWaiting)
                    }
                    let running = hub.rooms.filter { hub.workingIDs.contains($0.id) && !hub.pendingRoomIDs.contains($0.id) }
                    if !running.isEmpty {
                        heading("working", count: running.count, alert: false)
                        ForEach(running.prefix(allWorking ? running.count : 3)) { room in
                            HubSessionRow(store: store, hub: hub, room: room, showHost: true)
                        }
                        more(running.count, expanded: $allWorking)
                    }
                    let otherRequests = !store.liveScope.blockedTerminals.isEmpty || !store.liveScope.waitingWorkItems.isEmpty
                    if !store.isEffectivelyOffline && !otherRequests && hub.pending.isEmpty && running.isEmpty {
                        Label(store.hubText("caughtUp"), systemImage: "checkmark.circle")
                            .font(.subheadline).foregroundStyle(colors.hubHint).padding(.vertical, 18)
                    }
                    if otherRequests {
                        Button {
                            store.updateLiveNavigation([])
                            store.liveSubTab = .needsYou
                            store.selectTab(.live)
                        } label: {
                            Label(store.hubText("moreRequests"), systemImage: "arrow.right.circle")
                                .foregroundStyle(colors.hubAttention).frame(minHeight: 44)
                        }
                    }
                    devices
                }.padding(.horizontal, 16)
            }
        }
        .refreshable { await store.refreshHub() }
        .safeAreaInset(edge: .bottom) {
            HStack(spacing: 8) {
                Button { store.openGlobalSearch() } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "magnifyingglass")
                        Text(store.hubText("find")).lineLimit(1)
                        Spacer()
                    }
                    .foregroundStyle(colors.hubHint).font(.subheadline)
                    .padding(.horizontal, 15).frame(minHeight: 44)
                    .background(colors.hubControl, in: Capsule())
                }.accessibilityIdentifier("feed.search")
                HubNewButton(label: store.hubText("newSession")) { store.createSession() }
            }
            .padding(.horizontal, 12).padding(.vertical, 8).background(colors.hubCanvas)
        }
        .buttonStyle(.plain)
    }

    private func heading(_ key: String, count: Int? = nil, alert: Bool = true) -> some View {
        HStack {
            Text(store.hubText(key)).font(.headline).accessibilityAddTraits(.isHeader)
            Spacer()
            if let count {
                if alert { HubCount(count: count).accessibilityIdentifier("feed.requestCount") }
                else { Text(count.formatted()).font(.subheadline).foregroundStyle(colors.hubHint) }
            }
        }.padding(.top, 16).padding(.bottom, 5)
    }

    @ViewBuilder
    private func more(_ count: Int, expanded: Binding<Bool>) -> some View {
        if count > 3 {
            Button { expanded.wrappedValue.toggle() } label: {
                Label(expanded.wrappedValue ? store.hubText("less")
                    : TownL10n.format("ios_hub_moreCount", language: language, Int64(count - 3)),
                      systemImage: expanded.wrappedValue ? "chevron.up" : "chevron.right")
                    .font(.subheadline).foregroundStyle(colors.hubHint).frame(minHeight: 44)
            }
        }
    }

    @ViewBuilder private var devices: some View {
        let other = store.savedHosts.filter { $0.id != store.activeHostProfile?.id }
        heading("devices")
        let connection = store.headerStatus(colors: colors)
        Button { store.showHostSwitcher = true } label: {
            HStack(spacing: 12) {
                Circle().fill(connection.dot).frame(width: 8, height: 8)
                Text(store.headerHostLabel).lineLimit(1)
                Spacer()
                Text(connection.label).font(.caption).foregroundStyle(colors.hubHint)
            }.frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityIdentifier("feed.device")
        if !other.isEmpty {
            HubDisclosure(title: store.hubText("disconnected"), count: other.count,
                          expanded: otherHosts) { otherHosts.toggle() }
            if otherHosts {
                ForEach(other) { host in
                    Button { store.showHostSwitcher = true } label: {
                        Label(host.name.isEmpty ? host.id : host.name, systemImage: "desktopcomputer")
                            .frame(minHeight: 44).foregroundStyle(colors.hubHint)
                    }
                }
            }
        }
        Button { store.openConnect(returnTo: store.route) } label: {
            Label(TownL10n.string("ios_host_switcher_add", language: language), systemImage: "plus")
                .frame(minHeight: 44).foregroundStyle(colors.hubAction)
        }.accessibilityIdentifier("feed.pair")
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
    let store: LingerAppStore
    let hub: BotHub
    let item: PendingDecisionDTO
    var large = false

    var body: some View {
        let bot = hub.requester(for: item)
        let preview = HubRequestPreview(item: item, bot: bot, language: store.languagePreference)
        Button { store.showSource(item, bot: bot) } label: {
            HStack(spacing: 11) {
                if let bot {
                    HubAvatar(store: store, bot: bot, size: large ? 32 : 24, status: large, requested: true)
                } else {
                    Image(systemName: "questionmark.circle.fill").foregroundStyle(colors.hubAttention)
                        .frame(width: large ? 38 : 24)
                }
                HubLines(title: preview.requester, summary: preview.title,
                         date: item.createdAt, source: large ? preview.room : nil, titleLines: 2)
            }.contentShape(Rectangle())
        }
        .accessibilityIdentifier("request." + item.card.decisionId)
        .accessibilityValue(store.hubText("needs"))
    }
}
