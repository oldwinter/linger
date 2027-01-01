import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

struct BotsView: View {
    @Environment(\.townColors) private var colors
    @Bindable var store: LingerAppStore
    let hub: BotHub
    @State private var query = ""
    @State private var collapsed = Set<HelperKind>()

    var body: some View {
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let bots = hub.bots.filter { search.isEmpty || $0.name.localizedStandardContains(search)
            || $0.summary.localizedStandardContains(search) }
        let waiting = bots.filter(\.needsYou)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if !waiting.isEmpty {
                    HStack {
                        Text(store.hubText("waitingBots")).font(.headline).accessibilityAddTraits(.isHeader)
                        Spacer()
                        HubCount(count: waiting.count).accessibilityIdentifier("bots.waitingCount")
                    }.padding(.vertical, 9)
                    ForEach(waiting) { bot in
                        requests(for: bot)
                    }
                }
                HStack {
                    Text(store.hubText("allBots")).font(.headline).accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button { store.openHelpers() } label: {
                        Text(store.hubText("manage")).font(.subheadline).foregroundStyle(colors.hubHint)
                            .frame(minHeight: 44)
                    }
                }.padding(.top, 14)
                if let error = store.helpersController.error {
                    Text(error).font(.footnote).foregroundStyle(colors.hubHint)
                }
                if store.helpersController.loading && bots.isEmpty { ProgressView() }
                if bots.isEmpty && !store.helpersController.loading {
                    Text(store.hubText(search.isEmpty ? "emptyBots" : "empty"))
                        .font(.subheadline).foregroundStyle(colors.hubHint).padding(.vertical, 12)
                }
                ForEach(HelperKind.allCases) { kind in
                    let members = bots.filter { $0.helper?.parsedKind == kind }
                    if !members.isEmpty { group(kind, members) }
                }
                ForEach(bots.filter { $0.helper == nil }) { bot in row(bot) }
            }.padding(.horizontal, 16)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await store.refreshHub() }
        .safeAreaInset(edge: .bottom) {
            HubSearch(prompt: store.hubText("searchBots"), text: $query)
                .padding(.horizontal, 12).padding(.vertical, 8).background(colors.hubCanvas)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func requests(for bot: HubBot) -> some View {
        if bot.requests.count == 1, let item = bot.requests.first {
            RequestRow(store: store, hub: hub, item: item, large: true)
        } else {
            Button { store.chatNavigationPath.append(.profile(bot.id)) } label: {
                HStack(spacing: 11) {
                    HubAvatar(store: store, bot: bot)
                    Text(bot.name).font(.callout.weight(.medium)).lineLimit(2)
                    Spacer(minLength: 0)
                    Text(TownL10n.format("ios_hub_requestsCount", language: store.languagePreference,
                                         Int64(bot.requests.count)))
                        .font(.footnote).foregroundStyle(colors.hubHint).fixedSize(horizontal: false, vertical: true)
                }.frame(minHeight: 44).contentShape(Rectangle())
            }.accessibilityIdentifier("bots.requests." + bot.id)
            ForEach(bot.requests) { item in
                let preview = HubRequestPreview(item: item, bot: bot, language: store.languagePreference)
                Button { store.showSource(item, bot: bot) } label: {
                    HubLines(title: preview.title, summary: preview.room, date: item.createdAt,
                             source: preview.requester == bot.name ? nil : preview.requester)
                        .padding(.leading, 49)
                        .overlay(alignment: .leading) {
                            Rectangle().fill(colors.hubHint.opacity(0.26)).frame(width: 1).padding(.leading, 19)
                        }.contentShape(Rectangle())
                }.accessibilityIdentifier("request." + item.card.decisionId)
            }
        }
    }

    @ViewBuilder
    private func group(_ kind: HelperKind, _ members: [HubBot]) -> some View {
        let expanded = !collapsed.contains(kind)
        Button {
            if expanded { collapsed.insert(kind) } else { collapsed.remove(kind) }
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "square.3.layers.3d")
                    .foregroundStyle(TownNaturePalette.rain)
                    .frame(width: 34, height: 34)
                    .background(TownNaturePalette.rain.opacity(0.13), in: RoundedRectangle(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 3) {
                    Text(HelperUIFormatters.kindTitle(kind, language: store.languagePreference)).font(.callout)
                    HStack {
                        Text(TownL10n.format(members.count == 1 ? "ios_hub_countOne" : "ios_hub_count",
                                             language: store.languagePreference, Int64(members.count)))
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                    }.font(.caption).foregroundStyle(colors.hubHint)
                }
                Spacer()
                if !expanded {
                    groupAvatarMosaic(members)
                }
            }.padding(.vertical, 5).frame(minHeight: 54).contentShape(Rectangle())
        }.accessibilityIdentifier("bots.group." + kind.rawValue)
        .accessibilityValue(TownL10n.string(expanded ? "mode_expanded" : "mode_collapsed", language: store.languagePreference))
        if expanded {
            ForEach(members) { bot in
                row(bot).padding(.leading, 44).overlay(alignment: .leading) {
                    Rectangle().fill(colors.hubHint.opacity(0.26)).frame(width: 1).padding(.leading, 17)
                }
            }
        }
    }

    @ViewBuilder
    private func groupAvatarMosaic(_ members: [HubBot]) -> some View {
        let specs = members.prefix(4).map { store.hubAvatar($0) }
        let size: CGFloat = 34
        if specs.count <= 1 {
            TownAgentAvatarView(
                spec: specs.first ?? TownAvatarSpec.fromSeed("group"),
                size: size
            )
        } else if specs.count == 2 {
            let tile: CGFloat = 14
            ZStack {
                TownAgentAvatarView(spec: specs[0], size: tile)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                TownAgentAvatarView(spec: specs[1], size: tile)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
            }
            .padding(2)
            .frame(width: size, height: size)
            .background(
                RoundedRectangle(cornerRadius: size * 0.20, style: .continuous)
                    .fill(colors.muted)
            )
            .accessibilityHidden(true)
        } else {
            let cell: CGFloat = (size - 6) / 2
            let overflow = members.count > 4 ? members.count - 3 : 0
            VStack(spacing: 2) {
                HStack(spacing: 2) {
                    TownAgentAvatarView(spec: specs[0], size: cell)
                    TownAgentAvatarView(spec: specs[1], size: cell)
                }
                HStack(spacing: 2) {
                    TownAgentAvatarView(spec: specs[2], size: cell)
                    if overflow > 0 {
                        Text("+\(overflow)")
                            .font(.system(size: 8.5, weight: .semibold, design: .rounded))
                            .monospacedDigit()
                            .lineLimit(1)
                            .minimumScaleFactor(0.6)
                            .foregroundStyle(colors.inkSecondary)
                            .frame(width: cell, height: cell)
                            .background(
                                RoundedRectangle(cornerRadius: cell * 0.22, style: .continuous)
                                    .fill(colors.surfaceElevated)
                            )
                    } else if specs.count > 3 {
                        TownAgentAvatarView(spec: specs[3], size: cell)
                    } else {
                        RoundedRectangle(cornerRadius: cell * 0.22, style: .continuous)
                            .fill(colors.surfaceElevated)
                            .frame(width: cell, height: cell)
                    }
                }
            }
            .padding(2)
            .frame(width: size, height: size)
            .background(
                RoundedRectangle(cornerRadius: size * 0.20, style: .continuous)
                    .fill(colors.muted)
            )
            .accessibilityHidden(true)
        }
    }

    private func row(_ bot: HubBot) -> some View {
        Button { store.chatNavigationPath.append(.profile(bot.id)) } label: {
            HStack(spacing: 10) {
                HubAvatar(store: store, bot: bot)
                HubLines(title: bot.name, summary: MarkdownParser.stripMarkdownPreview(bot.summary), date: bot.timestamp)
            }.contentShape(Rectangle())
        }
        .accessibilityIdentifier("bot." + bot.id)
        .accessibilityValue(store.botPresence(bot))
    }
}

struct ActivityView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    let store: LingerAppStore
    let hub: BotHub
    @State private var unreadOnly = false

    var body: some View {
        let events = hub.activity.filter { !unreadOnly || $0.unreadMessageCount > 0 }
        VStack(alignment: .leading, spacing: 0) {
            HubDeviceButton(store: store).padding(.horizontal, 16)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if events.isEmpty {
                        Text(store.hubText(unreadOnly ? "caughtUp" : "empty"))
                            .foregroundStyle(colors.hubHint).padding(.vertical)
                    }
                    ForEach(events) { room in
                        event(room)
                        Divider().padding(.leading, 48)
                    }
                }.padding(.horizontal, 16).padding(.bottom, 68)
            }
            .refreshable { await store.refreshHub() }
            .overlay(alignment: .bottomTrailing) {
                Button { unreadOnly.toggle() } label: {
                    Text(TownL10n.string("rooms_filter_unread", language: language))
                        .font(.subheadline.weight(.medium)).padding(.horizontal, 18).frame(minHeight: 44)
                        .foregroundStyle(unreadOnly ? Color.white : colors.hubCanvas)
                        .background(unreadOnly ? colors.hubAction : colors.ink, in: Capsule())
                }
                .padding(14).accessibilityIdentifier("activity.filter")
                .accessibilityAddTraits(unreadOnly ? .isSelected : [])
            }
        }.buttonStyle(.plain)
    }

    private func event(_ room: RoomListItemDTO) -> some View {
        let latest = room.latestMessage
        let author = latest?.author
        let bot = hub.bot(for: author, in: room.id)
        let unread = room.unreadMessageCount > 0
        return Button {
            store.showChat(room.id, focus: latest?.id, bot: bot)
        } label: {
            HStack(alignment: .top, spacing: 12) {
                Group {
                    if let author {
                        HubAuthorAvatar(store: store, actor: author, bot: bot, size: 36)
                    } else {
                        Image(systemName: "bubble.left").frame(width: 36, height: 36).foregroundStyle(colors.hubHint)
                    }
                }.padding(.top, 9)
                HubLines(title: hub.sessionTitle(room), summary: MarkdownParser.stripMarkdownPreview(latest?.rawMessage ?? ""),
                         date: latest?.createdAt ?? room.updatedAt,
                         source: [bot?.name ?? author?.displayName ?? "", store.headerHostLabel]
                            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                            .filter { !$0.isEmpty }.joined(separator: " · "),
                         unread: unread)
            }.contentShape(Rectangle())
        }
        .accessibilityIdentifier("event." + room.id)
        .accessibilityValue(unread ? TownL10n.string("rooms_filter_unread", language: language) : "")
    }
}
