import LingerCoreBridge
import LingerDesignSystem
import SwiftUI

public struct LibraryShowcaseView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    @State private var selectedSection: LibraryShowcaseTab = .avatars
    @State private var selectedFamily: AvatarFamily?

    public init(store: LingerAppStore, initialSection: LibraryShowcaseTab = .avatars) {
        self.store = store
        self._selectedSection = State(initialValue: initialSection)
    }

    public enum LibraryShowcaseTab: String, CaseIterable, Identifiable {
        case avatars
        case designSystem
        case icons

        public var id: String { rawValue }
    }

    private var filteredAvatars: [CanonicalAvatarEntry] {
        guard let selectedFamily else { return CanonicalAvatarCatalog.entries }
        return CanonicalAvatarCatalog.entries.filter { $0.family == selectedFamily }
    }

    public var body: some View {
        VStack(spacing: 0) {
            WorkspaceHeader(
                title: TownL10n.string("tab_library", language: language),
                hostLabel: store.core.activeHost?.name ?? TownL10n.string("rooms_host_demo", language: language),
                statusLabel: TownL10n.string(store.core.isConnected ? "status_online" : "status_offline", language: language),
                statusDot: store.core.isConnected ? colors.successDot : colors.dangerDot,
                onHostTap: { store.activeTab = .more }
            )

            Picker("", selection: $selectedSection) {
                Text("\(TownL10n.string("helpers_title", language: language)) (81)")
                    .tag(LibraryShowcaseTab.avatars)
                Text(TownL10n.string("connect_theme_label", language: language))
                    .tag(LibraryShowcaseTab.designSystem)
                Text("SVG (58)")
                    .tag(LibraryShowcaseTab.icons)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 16)
            .padding(.bottom, 10)

            TownHairline()

            ScrollView {
                switch selectedSection {
                case .avatars:
                    avatarsGallery
                case .designSystem:
                    designSystemBoard
                case .icons:
                    iconsGrid
                }
            }
        }
        .background(colors.canvasFlush)
    }

    private var avatarsGallery: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !store.libraryScope.agents.isEmpty {
                ActivityHeading(
                    TownL10n.string("ops_tab_agents", language: language),
                    count: store.libraryScope.agents.count
                )
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 12) {
                        ForEach(store.libraryScope.agents) { agent in
                            VStack(spacing: 6) {
                                TownAgentAvatarView(
                                    spec: store.avatarSpec(
                                        forActorId: agent.actor.id,
                                        fallbackSeed: agent.actor.displayName
                                    ),
                                    size: 52,
                                    presence: .online
                                )
                                Text(agent.actor.displayName)
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                            }
                            .frame(width: 72)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    familyChip(title: "\(TownL10n.string("rooms_filter_all", language: language)) · 81", family: nil)
                    familyChip(title: "Note · 27", family: .note)
                    familyChip(title: "Beat · 27", family: .beat)
                    familyChip(title: "Band · 27", family: .band)
                }
                .padding(.horizontal, 16)
                .padding(.top, 4)
            }

            let columns = [GridItem(.adaptive(minimum: 62, maximum: 76), spacing: 10)]
            LazyVGrid(columns: columns, spacing: 12) {
                ForEach(filteredAvatars) { entry in
                    VStack(spacing: 4) {
                        TownAgentAvatarView(entry: entry, size: 54)
                        Text(entry.figure)
                            .font(TownTypography.navLabel)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 24)
        }
    }

    private func familyChip(title: String, family: AvatarFamily?) -> some View {
        let selected = selectedFamily == family
        return Button {
            selectedFamily = family
        } label: {
            Text(title)
                .font(TownTypography.badge)
                .foregroundStyle(selected ? colors.onPrimary : colors.inkSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    Capsule().fill(selected ? colors.ink : colors.muted)
                )
        }
        .buttonStyle(.plain)
    }

    private var designSystemBoard: some View {
        VStack(alignment: .leading, spacing: 14) {
            ActivityHeading("Graphite Workbench Tokens")
            LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 10) {
                tokenSwatch("canvasFlush", colors.canvasFlush)
                tokenSwatch("surface", colors.surface)
                tokenSwatch("muted", colors.muted)
                tokenSwatch("attentionSurface", colors.attentionSurface)
                tokenSwatch("bubbleOwn", colors.bubbleOwn)
                tokenSwatch("voiceAction", colors.voiceAction)
                tokenSwatch("successDot", colors.successDot)
                tokenSwatch("warn", colors.warn)
            }
            .padding(.horizontal, 16)

            ActivityHeading("BotBubbleTheme WCAG AA")
            VStack(spacing: 8) {
                ForEach(["#DC785B", "#698470", "#2B476F", "#FAEAD7"], id: \.self) { hex in
                    if let palette = BotBubbleTheme.computePalette(hexColor: hex, isDark: colors.isDark) {
                        HStack {
                            Text("Avatar \(hex)")
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                            Spacer()
                            Text(TownL10n.string("rooms_title", language: language))
                                .font(TownTypography.body)
                                .foregroundStyle(palette.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(
                                    RoundedRectangle(cornerRadius: TownRadius.bubble, style: .continuous)
                                        .fill(palette.background)
                                )
                        }
                        .padding(10)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .fill(colors.surface)
                        )
                    }
                }
            }
            .padding(.horizontal, 16)

            ActivityHeading("Typography Scale")
            VStack(alignment: .leading, spacing: 6) {
                Text("Root Header · 24 pt SemiBold").font(TownTypography.rootHeader)
                Text("Sub-Screen Title · 16.5 pt SemiBold").font(TownTypography.subScreenTitle)
                Text("Row Title · 15 pt Medium").font(TownTypography.rowTitle)
                Text("Body · 14.5 pt Regular").font(TownTypography.body)
                Text("Meta · 12.5 pt Regular · 14:10").font(TownTypography.meta).monospacedDigit()
                Text("Code · 11.5 pt Monospace · 00:42").font(TownTypography.code)
            }
            .foregroundStyle(colors.ink)
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.surface)
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 24)
        }
    }

    private func tokenSwatch(_ label: String, _ color: Color) -> some View {
        HStack(spacing: 10) {
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(color)
                .frame(width: 32, height: 32)
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(colors.borderStrong, lineWidth: 0.75)
                )
            Text(label)
                .font(TownTypography.badge)
                .foregroundStyle(colors.ink)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private var iconsGrid: some View {
        let columns = [GridItem(.adaptive(minimum: 72, maximum: 92), spacing: 10)]
        return LazyVGrid(columns: columns, spacing: 12) {
            ForEach(TownIconName.allCases, id: \.self) { icon in
                VStack(spacing: 6) {
                    TownIcon(icon, size: 22, tint: colors.ink)
                        .frame(width: 40, height: 40)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.surface)
                        )
                    Text(icon.rawValue.replacingOccurrences(of: "ic_town_", with: "").replacingOccurrences(of: "ic_graphite_", with: ""))
                        .font(TownTypography.navLabel)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
            }
        }
        .padding(16)
    }
}
