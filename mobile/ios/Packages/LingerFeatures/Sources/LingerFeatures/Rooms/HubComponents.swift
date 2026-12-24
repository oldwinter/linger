import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

extension TownColors {
    // System orange, yellow and green lose contrast against the light list and panels.
    var hubAttention: Color { isDark ? .orange : Color(sRGBHex: 0xAD4600) }
    var hubProgress: Color { isDark ? .yellow : Color(sRGBHex: 0x996600) }
    var hubSuccess: Color { isDark ? .green : ok }
    var hubAction: Color { isDark ? .blue : info }
    var hubCanvas: Color { isDark ? Color(sRGBHex: 0x0B0B0B) : .white }
    var hubDetail: Color { isDark ? Color(sRGBHex: 0x171717) : Color(uiColor: .systemGroupedBackground) }
    var hubPanel: Color { isDark ? Color(sRGBHex: 0x262626) : .white }
    var hubControl: Color { isDark ? hubPanel : Color(sRGBHex: 0xEFEFF1) }
    var hubHint: Color { isDark ? Color(sRGBHex: 0xA5A5AA) : Color(sRGBHex: 0x626268) }
}

extension LingerAppStore {
    public var hub: BotHub {
        // A simulated computer has no backing snapshot. Never reuse even untagged data
        // from the original host when a demo reload repopulates its fixtures.
        if let target = simulatedActiveHostOverride {
            return BotHub(tenant: target.tenantId, roomScope: RoomsScopeDTO(), live: LiveScopeDTO(),
                          helpers: [], agents: [])
        }
        return BotHub(tenant: decisionTenantId,
                      roomScope: roomsScope, live: liveScope, helpers: helpersController.helpers,
                      agents: libraryScope.agents, viewerID: effectiveActorIdForDecisions)
    }

    func hubText(_ key: String) -> String {
        TownL10n.string("ios_hub_" + key, language: languagePreference)
    }

    func hubAvatar(_ bot: HubBot) -> TownAvatarSpec {
        if let helper = bot.helper {
            return HelperUIFormatters.avatarSpec(for: helper, avatars: helpersController.actorAvatars)
        }
        if let key = bot.avatarKey, !key.isEmpty {
            return TownAvatarSpec.from(figure: key, bgHex: nil, fallbackSeed: bot.name)
        }
        return avatarSpec(forActorId: bot.actor.id, fallbackSeed: bot.name)
    }

    func selectHome(_ tab: HomeTab) {
        if tab == .more {
            moreNavigationPath.removeAll()
            moreSubPage = .home
            selectTab(.more)
        } else {
            if activeTab != .rooms || homeTab != tab {
                chatNavigationPath.removeAll()
            }
            homeTab = tab
            if activeTab != .rooms { selectTab(.rooms) }
        }
    }

    func showBotTasks(_ id: String) {
        if let index = chatNavigationPath.lastIndex(of: .profile(id)) {
            returnToBotTasks = id
            chatNavigationPath.removeSubrange((index + 1)...)
        } else {
            chatNavigationPath.append(.profile(id))
        }
    }

    func showSource(_ request: PendingDecisionDTO, bot: HubBot?) {
        showChat(request.roomId, focus: request.messageId, bot: bot)
    }

    func showChat(_ roomID: String, focus: String? = nil, bot: HubBot?) {
        let epoch = hubGeneration
        Task {
            guard epoch == hubGeneration else { return }
            await openRoom(roomID, focusMessageId: focus, botID: bot?.id)
        }
    }

    func createSession(for bot: HubBot? = nil, workspace: WorkspaceLease? = nil) {
        stageRoomCreateSheet(for: bot?.actor.id, workspace: workspace ?? currentWorkspace)
    }

    func refreshHub() async {
        let generation = hubGeneration
        await refreshAllScopes(willLoadHelpers: true)
        guard generation == hubGeneration else { return }
        await helpersController.loadHelpers(refresh: core.isConnected && effectiveOnline)
    }

    func botPresence(_ bot: HubBot) -> String {
        if isEffectivelyOffline { return TownL10n.string("status_offline", language: languagePreference) }
        if bot.needsYou { return hubText("needs") }
        if bot.working { return hubText("working") }
        if bot.isPresent { return TownL10n.string("status_online", language: languagePreference) }
        return ""
    }

    func hubStatus(_ id: String) -> String {
        if isEffectivelyOffline { return TownL10n.string("status_offline", language: languagePreference) }
        if hub.pendingRoomIDs.contains(id) {
            return hubText("needs")
        }
        if isStreamingOrRunning(roomId: id) { return hubText("working") }
        return headerHostLabel
    }
}

struct HubAuthorAvatar: View {
    let store: LingerAppStore
    let actor: ActorRefDTO
    let bot: HubBot?
    let size: CGFloat

    var body: some View {
        Group {
            if let bot {
                HubAvatar(store: store, bot: bot, size: size, status: false)
            } else if actor.kind == "agent" {
                TownAgentAvatarView(spec: store.avatarSpec(forActorId: actor.id, fallbackSeed: actor.id), size: size)
                    .clipShape(Circle())
            } else {
                TownHumanInitialAvatarView(displayName: actor.displayName, seed: actor.id, size: size)
            }
        }.accessibilityHidden(true)
    }
}

struct HubAvatar: View {
    @Environment(\.townColors) private var colors
    let store: LingerAppStore
    let bot: HubBot
    var size: CGFloat = 32
    var status = true
    var requested = false

    var body: some View {
        let waiting = requested || bot.needsYou
        TownAgentAvatarView(spec: store.hubAvatar(bot), size: size)
            .clipShape(Circle())
            .padding(status ? 3 : 0)
            .overlay {
                if status && waiting {
                    Circle().stroke(colors.hubAttention, lineWidth: 2)
                } else if status && bot.working {
                    Circle().stroke(colors.hubProgress.opacity(0.2), lineWidth: 2)
                    Circle().trim(from: 0.55, to: 0.86).stroke(colors.hubProgress, lineWidth: 2)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if status && waiting {
                    Image(systemName: "questionmark").font(.system(size: size * 0.21, weight: .bold))
                        .foregroundStyle(.white).frame(width: size * 0.33, height: size * 0.33)
                        .background(colors.hubAttention, in: Circle()).overlay(Circle().stroke(colors.hubCanvas, lineWidth: 1.5))
                } else if status && bot.isPresent && !store.isEffectivelyOffline && !bot.working {
                    Circle().fill(colors.hubSuccess).frame(width: 11, height: 11)
                        .overlay(Circle().stroke(colors.hubCanvas, lineWidth: 1.5))
                }
            }
            .accessibilityHidden(true)
    }
}

struct HubCount: View {
    let count: Int

    var body: some View {
        Text(count.formatted()).font(.caption2.bold()).monospacedDigit()
            .foregroundStyle(.white).padding(.horizontal, 5).frame(minWidth: 17, minHeight: 17)
            .background(Color(sRGBHex: 0xD42D3A), in: Capsule())
    }
}

struct HubTime: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    let value: String?

    var body: some View {
        if let date = TownTimestampFormatter.parseISO8601(value) {
            Text(date, format: .relative(presentation: .numeric, unitsStyle: .narrow))
                .environment(\.locale, language.locale)
                .font(.caption).monospacedDigit().foregroundStyle(colors.hubHint)
                .lineLimit(1).fixedSize(horizontal: true, vertical: false)
        }
    }
}

struct HubLines: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dynamicTypeSize) private var type
    let title: String
    let summary: String
    var date: String?
    var source: String?
    var unread = false
    var titleLines = 1

    var body: some View {
        let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: source == nil ? .bottom : .top, spacing: 8))
        layout {
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.callout.weight(.medium)).foregroundStyle(colors.ink)
                    .lineLimit(type.isAccessibilitySize ? nil : titleLines)
                if !summary.isEmpty {
                    Text(summary).font(.subheadline).foregroundStyle(colors.hubHint)
                        .lineLimit(type.isAccessibilitySize ? nil : 1)
                }
                if let source {
                    Text(source).font(.caption).foregroundStyle(colors.hubHint).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 6) {
                if unread {
                    Circle().fill(colors.hubAttention).frame(width: 7, height: 7)
                }
                HubTime(value: date)
            }
        }
        .frame(minHeight: 44).padding(.vertical, 6)
    }
}

struct HubSearch: View {
    @Environment(\.townLanguage) private var language
    @Environment(\.townColors) private var colors
    let prompt: String
    @Binding var text: String

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: "magnifyingglass").foregroundStyle(colors.hubHint)
            TextField(prompt, text: $text)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .submitLabel(.search).accessibilityIdentifier("hub.search")
            if !text.isEmpty {
                Button { text = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(colors.hubHint)
                        .frame(width: 44, height: 44)
                }.accessibilityLabel(TownL10n.string("rooms_search_clear", language: language))
            }
        }
        .font(.subheadline).padding(.leading, 15).padding(.trailing, text.isEmpty ? 15 : 0)
        .frame(minHeight: 44).background(colors.hubControl, in: Capsule())
    }
}

struct HubNewButton: View {
    @Environment(\.townColors) private var colors
    let label: String
    var primary = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "plus").font(.title3)
                .frame(width: 44, height: 44)
                .foregroundStyle(primary ? .white : colors.ink)
                .background(primary ? colors.hubAction : colors.hubControl, in: Circle())
        }
        .accessibilityLabel(label).accessibilityIdentifier("hub.create")
    }
}

struct HubDeviceButton: View {
    let store: LingerAppStore
    var body: some View {
        Button { store.showHostSwitcher = true } label: {
            HStack {
                Text(store.headerHostLabel).lineLimit(1)
                Image(systemName: "chevron.down").font(.caption)
            }
            .font(.subheadline).foregroundStyle(.secondary)
            .frame(minHeight: 44).contentShape(Rectangle())
        }.accessibilityIdentifier("hub.device")
    }
}

struct HubDisclosure: View {
    @Environment(\.townLanguage) private var language
    @Environment(\.townColors) private var colors
    let title: String
    let count: Int
    let expanded: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                Text(title).font(.headline)
                Text(count.formatted()).font(.subheadline).foregroundStyle(colors.hubHint)
                Spacer()
                Image(systemName: expanded ? "chevron.down" : "chevron.right")
                    .font(.caption).foregroundStyle(colors.hubHint)
            }
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityValue(TownL10n.string(expanded ? "mode_expanded" : "mode_collapsed", language: language))
        .buttonStyle(.plain)
    }
}
