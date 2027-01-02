import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

extension TownColors {
    // System orange, yellow and green lose contrast against the light list and panels.
    var hubAttention: Color { isDark ? .orange : Color(sRGBHex: 0xAD4600) }
    var hubProgress: Color { isDark ? .yellow : Color(sRGBHex: 0x996600) }
    var hubSuccess: Color { isDark ? .green : ok }
    var hubAction: Color { info }
    var hubCanvas: Color { canvasFlush }
    var hubDetail: Color { isDark ? sidebar : canvas }
    var hubPanel: Color { isDark ? surfaceElevated : surface }
    var hubControl: Color { muted }
    var hubHint: Color { inkMuted }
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
    @Environment(\.townColors) private var colors
    let count: Int
    var urgent: Bool = false

    var body: some View {
        Text(count.formatted())
            .font(TownTypography.badge.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(urgent ? colors.onFill : colors.onPrimary)
            .padding(.horizontal, 6)
            .frame(minWidth: 18, minHeight: 18)
            .background(urgent ? colors.unread : colors.ink, in: Capsule())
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
                .font(TownTypography.badge)
                .monospacedDigit()
                .foregroundStyle(colors.inkSubtle)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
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
    var summaryLines = 2

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if type.isAccessibilitySize {
                Text(title)
                    .font(TownTypography.rowTitle.weight(unread ? .semibold : .medium))
                    .foregroundStyle(colors.ink)
                HStack(spacing: 6) {
                    if unread {
                        Circle().fill(colors.needsYouInk).frame(width: 7, height: 7)
                    }
                    HubTime(value: date)
                }
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(title)
                        .font(TownTypography.rowTitle.weight(unread ? .semibold : .medium))
                        .foregroundStyle(colors.ink)
                        .lineLimit(titleLines)
                    Spacer(minLength: 4)
                    HStack(spacing: 6) {
                        if unread {
                            Circle().fill(colors.needsYouInk).frame(width: 7, height: 7)
                        }
                        HubTime(value: date)
                    }
                }
            }
            if !summary.isEmpty {
                Text(summary)
                    .font(TownTypography.meta)
                    .foregroundStyle(unread ? colors.inkSecondary : colors.inkMuted)
                    .lineLimit(type.isAccessibilitySize ? nil : summaryLines)
            }
            if let source, !source.isEmpty {
                Text(source)
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkSubtle)
                    .lineLimit(1)
            }
        }
        .frame(maxWidth: .infinity, minHeight: TownSpacing.touchTarget, alignment: .leading)
        .padding(.vertical, 8)
    }
}

struct HubSearch: View {
    @Environment(\.townLanguage) private var language
    @Environment(\.townColors) private var colors
    let prompt: String
    @Binding var text: String

    var body: some View {
        HStack(spacing: 9) {
            TownIcon(.townSearch, size: 17, tint: colors.inkMuted)
            TextField(prompt, text: $text)
                .font(TownTypography.body)
                .foregroundStyle(colors.ink)
                .tint(colors.focus)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityIdentifier("hub.search")
            if !text.isEmpty {
                Button { text = "" } label: {
                    TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("rooms_search_clear", language: language))
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, text.isEmpty ? 14 : 0)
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
}

struct HubNewButton: View {
    @Environment(\.townColors) private var colors
    let label: String
    var primary = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            TownIcon(.townPlus, size: 19, tint: primary ? colors.onPrimary : colors.ink)
                .frame(width: 40, height: 40)
                .background(
                    Circle()
                        .fill(primary ? colors.ink : colors.composerSurface)
                        .overlay(
                            Circle()
                                .stroke(primary ? Color.clear : colors.composerBorder, lineWidth: colors.isDark ? 0.75 : 0.5)
                        )
                )
                .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityIdentifier("hub.create")
    }
}

struct HubDeviceButton: View {
    @Environment(\.townColors) private var colors
    let store: LingerAppStore
    var body: some View {
        Button { store.showHostSwitcher = true } label: {
            HStack(spacing: 5) {
                Text(store.headerHostLabel)
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
                TownIcon(.townChevronDown, size: 12, tint: colors.inkSubtle)
            }
            .frame(minHeight: TownSpacing.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("hub.device")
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
                Text(title)
                    .font(TownTypography.eyebrow.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                Text(count.formatted())
                    .font(TownTypography.meta)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkSubtle)
                Spacer()
                TownIcon(expanded ? .townChevronDown : .townChevronRight, size: 13, tint: colors.inkSubtle)
            }
            .frame(minHeight: TownSpacing.touchTarget)
            .contentShape(Rectangle())
        }
        .accessibilityValue(TownL10n.string(expanded ? "mode_expanded" : "mode_collapsed", language: language))
        .buttonStyle(.plain)
    }
}
