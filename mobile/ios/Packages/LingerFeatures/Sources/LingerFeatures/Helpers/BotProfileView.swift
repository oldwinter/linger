import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

struct BotProfileView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    let store: LingerAppStore
    let botID: String
    @State private var segment = "tasks"
    @State private var collapsed = Set<String>()
    @State private var addingGoal = false
    @State private var addingSource = false
    @State private var completing: HelperGoalDTO?

    var body: some View {
        let hub = store.hub
        let bot = hub.bots.first { $0.id == botID }
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                HubBackButton()
                if let bot {
                    BotIdentity(store: store, bot: bot)
                    Button { store.chatNavigationPath.append(.preferences(botID)) } label: {
                        Image(systemName: "gearshape").frame(width: 44, height: 44)
                    }.accessibilityLabel(store.hubText("settings")).accessibilityIdentifier("bot.settings")
                } else {
                    Text(store.hubText("bots")).font(.headline)
                    Spacer()
                }
            }.padding(.horizontal, 5)
            if let bot {
                VStack(alignment: .leading, spacing: 0) {
                    Picker(bot.name, selection: $segment) {
                        ForEach(["tasks", "chats", "files"], id: \.self) { key in
                            Text(store.hubText(key)).tag(key)
                        }
                    }.pickerStyle(.segmented).padding(16).accessibilityIdentifier("bot.segments")
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 12) {
                            if let error = store.helpersController.error, bot.helper != nil {
                                Text(error).font(.footnote).foregroundStyle(colors.hubHint)
                            }
                            switch segment {
                            case "chats": chats(bot, hub: hub)
                            case "files": files(bot)
                            default: tasks(bot, hub: hub)
                            }
                        }.padding(.horizontal, 16).padding(.bottom, 24)
                    }.refreshable {
                        if let helper = bot.helper {
                            await store.helpersController.loadDetail(helperId: helper.id, refresh: store.core.isConnected && store.effectiveOnline)
                        } else { await store.refreshHub() }
                    }
                }
                .onAppear {
                    if store.returnToBotTasks == botID {
                        segment = "tasks"
                        store.returnToBotTasks = nil
                    }
                }
                .task(id: bot.id) {
                    if let helper = bot.helper { await store.helpersController.loadDetail(helperId: helper.id) }
                }
                .sheet(isPresented: $addingGoal) {
                    if let helper = bot.helper {
                        AddGoalSheet(store: store, helper: helper) { addingGoal = false }
                    }
                }
                .sheet(isPresented: $addingSource) {
                    if let helper = bot.helper {
                        AddSourceSheet(store: store, helper: helper) { addingSource = false }
                    }
                }
                .sheet(item: $completing) { goal in
                    if let helper = bot.helper {
                        CompleteGoalSheet(store: store, helper: helper, goal: goal) { id in
                            completing = nil
                            store.openHelperDetail(id)
                        } onDismiss: { completing = nil }
                    }
                }
            } else {
                Text(store.hubText("unavailable"))
                    .foregroundStyle(colors.hubHint).multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity, maxHeight: .infinity).padding()
                    .accessibilityIdentifier("bot.unavailable")
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .foregroundStyle(colors.ink).background(colors.hubDetail.ignoresSafeArea())
        .buttonStyle(.plain)
    }

    @ViewBuilder private func tasks(_ bot: HubBot, hub: BotHub) -> some View {
        let requests = bot.requests
        if !requests.isEmpty {
            panel("needs", count: requests.count) {
                ForEach(requests) { item in RequestRow(store: store, hub: hub, item: item) }
            }
        }
        let runs = bot.activeRuns
        if !runs.isEmpty {
            panel("runs", count: runs.count) {
                ForEach(runs) { run in
                    Button {
                        store.showChat(run.roomId, focus: run.explicitMessageSource?.messageId, bot: bot)
                    } label: {
                        let title = run.visibilityTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        HubLines(title: title.isEmpty ? store.roomDisplayName(forRoomId: run.roomId) : title,
                                 summary: store.hubText("working"), date: run.updatedAt)
                    }
                }
            }
        }
        if let helper = bot.helper {
            if !helper.readOnly {
                add("helpers_add_goal_title") { addingGoal = true }
            }
            ForEach(["waiting", "working", "planned", "completed"], id: \.self) { key in
                let goals = helper.goals.filter { state($0) == key }
                if !goals.isEmpty {
                    panel(key, count: goals.count) {
                        ForEach(goals) { goal in
                            DisclosureGroup {
                                VStack(alignment: .leading, spacing: 6) {
                                    if !goal.description.isEmpty { Text(goal.description) }
                                    if !goal.doneCriteria.isEmpty { Text(goal.doneCriteria) }
                                    ForEach(goal.resultItems.indices, id: \.self) { index in Text(goal.resultItems[index]) }
                                    if !goal.isCompleted && !helper.readOnly {
                                        add("helpers_goal_complete_action") { completing = goal }
                                    }
                                }.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                            } label: {
                                HubLines(title: goal.title, summary: goal.summary, date: goal.updatedAt)
                            }
                        }
                    }
                }
            }
            if !helper.reminders.isEmpty {
                panel("schedules", count: helper.reminders.count) {
                    BotSchedules(store: store, helper: helper)
                }
            }
        }
        if requests.isEmpty && runs.isEmpty && bot.helper?.goals.isEmpty != false && bot.helper?.reminders.isEmpty != false {
            Text(store.hubText("emptyTasks")).font(.subheadline).foregroundStyle(colors.hubHint)
        }
    }

    private func state(_ goal: HelperGoalDTO) -> String {
        if goal.isCompleted { return "completed" }
        if goal.isWaitingDecision { return "waiting" }
        return goal.isRunning ? "working" : "planned"
    }

    @ViewBuilder private func chats(_ bot: HubBot, hub: BotHub) -> some View {
        let listed = store.libraryScope.agents.contains { $0.id == bot.actor.id && hub.acceptsAgent($0.actor) }
        if let id = bot.mainRoomID {
            Button {
                store.showChat(id, bot: bot)
            } label: { Label(store.hubText("main"), systemImage: "bubble.left").frame(minHeight: 44) }
                .foregroundStyle(colors.hubAction).accessibilityIdentifier("bot.chat")
        } else if listed {
            Button {
                let generation = store.hubGeneration
                Task {
                    guard generation == store.hubGeneration else { return }
                    await store.openDirectConversation(with: bot.actor, botID: bot.id)
                }
            } label: {
                Label(store.hubText("direct"), systemImage: "bubble.left").frame(minHeight: 44)
            }.foregroundStyle(colors.hubAction).disabled(store.isEffectivelyOffline)
        }
        ForEach(bot.rooms.filter { $0.id != bot.mainRoomID }) { room in
            HubSessionRow(store: store, hub: hub, room: room, selectedBot: bot)
        }
        if listed {
            Button { store.createSession(for: bot) } label: {
                Label(store.hubText("newSession"), systemImage: "plus").frame(minHeight: 44)
            }.foregroundStyle(colors.hubAction).disabled(store.isEffectivelyOffline)
        }
    }

    @ViewBuilder private func files(_ bot: HubBot) -> some View {
        if let helper = bot.helper, !helper.readOnly {
            add("helpers_add_source_title") { addingSource = true }
        }
        let sources = bot.helper?.sources ?? []
        if sources.isEmpty {
            Text(store.hubText("emptyFiles")).font(.subheadline).foregroundStyle(colors.hubHint)
        } else {
            panel("materials", count: sources.count) {
                ForEach(sources) { source in
                    DisclosureGroup {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(source.content).textSelection(.enabled)
                            if !source.citation.isEmpty { Text(source.citation).foregroundStyle(colors.hubHint) }
                            if !source.originMessageId.isEmpty, bot.rooms.contains(where: { $0.id == source.originRoomId }) {
                                Button(store.hubText("source")) {
                                    store.showChat(source.originRoomId, focus: source.originMessageId, bot: bot)
                                }.foregroundStyle(colors.hubAction).frame(minHeight: 44)
                            }
                        }.font(.subheadline).frame(maxWidth: .infinity, alignment: .leading)
                    } label: {
                        HubLines(title: source.title, summary: source.citation, date: source.updatedAt)
                    }
                }
            }
        }
    }

    private func panel<T: View>(_ key: String, count: Int, @ViewBuilder content: () -> T) -> some View {
        let expanded = !collapsed.contains(key)
        return VStack(alignment: .leading, spacing: 0) {
            HubDisclosure(title: store.hubText(key), count: count, expanded: expanded) {
                if expanded { collapsed.insert(key) } else { collapsed.remove(key) }
            }.accessibilityIdentifier("bot.group." + key)
            if expanded {
                Divider()
                content()
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 4)
        .background(colors.hubPanel, in: RoundedRectangle(cornerRadius: 15))
    }

    private func add(_ key: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(TownL10n.string(key, language: language), systemImage: key == "helpers_goal_complete_action" ? "checkmark" : "plus")
                .frame(minHeight: 44).foregroundStyle(colors.hubAction)
        }
        .disabled(store.isEffectivelyOffline || store.helpersController.busyAction != nil)
    }
}
