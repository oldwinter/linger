import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

struct SessionDrawer: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @AccessibilityFocusState private var closeFocused: Bool
    let store: LingerAppStore
    let bot: HubBot
    let rooms: [RoomListItemDTO]
    let current: String
    let dismiss: () -> Void

    var body: some View {
        let running = store.hub.workingIDs
        GeometryReader { proxy in
            ZStack(alignment: .trailing) {
                Color.black.opacity(0.57).ignoresSafeArea()
                    .onTapGesture(perform: dismiss).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 10) {
                        HubAvatar(store: store, bot: bot, status: false)
                        VStack(alignment: .leading) {
                            Text(bot.name).font(.headline).lineLimit(2)
                            Text(store.headerStatus(colors: colors).label).font(.caption).foregroundStyle(colors.hubHint)
                        }
                        Spacer()
                        Button(action: dismiss) {
                            Image(systemName: "xmark").frame(width: 44, height: 44)
                        }
                        .accessibilityLabel(store.hubText("closeDrawer"))
                        .accessibilityIdentifier("drawer.close")
                        .accessibilityFocused($closeFocused)
                    }
                    .padding(.leading, 15).padding(.trailing, 6).padding(.vertical, 10)
                    Divider()
                    Button {
                        dismiss()
                        store.chatNavigationPath.append(.profile(bot.id))
                    } label: {
                        Label(store.hubText("tasks"), systemImage: "checklist")
                            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                            .contentShape(Rectangle()).padding(.horizontal, 16)
                    }.accessibilityIdentifier("drawer.tasks")
                    Divider()
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 3) {
                            section("working", rooms.filter { running.contains($0.id) })
                            section("otherChats", rooms.filter { !running.contains($0.id) })
                        }.padding(.horizontal, 8)
                    }
                    Divider()
                    Button {
                        dismiss()
                        store.createSession(for: bot)
                    } label: {
                        Label(store.hubText("newSession"), systemImage: "plus")
                            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                            .contentShape(Rectangle()).padding(.horizontal, 16)
                    }.accessibilityIdentifier("drawer.new")
                }
                .frame(width: min(proxy.size.width * 0.82, 460))
                .frame(maxHeight: .infinity)
                .foregroundStyle(colors.ink).background(colors.hubDetail.ignoresSafeArea())
                .transition(.move(edge: .trailing))
            }
            .simultaneousGesture(DragGesture(minimumDistance: 24).onEnded { value in
                if value.translation.width > max(42, abs(value.translation.height) * 1.4) { dismiss() }
            })
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape, dismiss)
        .onAppear { closeFocused = true }
    }

    @ViewBuilder private func section(_ key: String, _ subset: [RoomListItemDTO]) -> some View {
        if !subset.isEmpty {
            Text(store.hubText(key)).font(.footnote).foregroundStyle(colors.hubHint)
                .padding(.top, 20).padding(.leading, 8).padding(.bottom, 4)
                .accessibilityAddTraits(.isHeader)
            ForEach(subset) { room in
                let selected = room.id == current
                HStack(spacing: 0) {
                    Button {
                        dismiss()
                        if !selected { switchRoom(room.id) }
                    } label: {
                        Text(room.name).font(.callout).lineLimit(2)
                            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                            .padding(.leading, 12).contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("drawer.room." + room.id)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    Button {
                        store.closedSessions[bot.id, default: []].insert(room.id)
                        if selected {
                            dismiss()
                            if let next = rooms.first(where: { $0.id != current }) { switchRoom(next.id) }
                            else { store.popCurrentRoom() }
                        }
                    } label: {
                        Image(systemName: "xmark").font(.caption).foregroundStyle(colors.hubHint)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .accessibilityLabel(TownL10n.format("ios_hub_closeTab", language: language, room.name))
                    .accessibilityIdentifier("drawer.close." + room.id)
                }
                .background(selected ? colors.hubPanel : .clear, in: RoundedRectangle(cornerRadius: 11))
            }
        }
    }

    private func switchRoom(_ id: String) {
        let generation = store.hubGeneration
        Task {
            guard generation == store.hubGeneration, store.activeOpenRoomId == current else { return }
            await store.openRoom(id, botID: bot.id, replacing: true)
        }
    }
}
