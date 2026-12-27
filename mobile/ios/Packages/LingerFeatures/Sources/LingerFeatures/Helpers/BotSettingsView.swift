import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

struct BotIdentity: View {
    @Environment(\.townColors) private var colors
    let store: LingerAppStore
    let bot: HubBot

    var body: some View {
        HStack(spacing: 12) {
            HubAvatar(store: store, bot: bot, size: 46, status: false)
            VStack(alignment: .leading, spacing: 4) {
                Text(bot.name).font(.headline).lineLimit(2)
                HStack(spacing: 6) {
                    Image(systemName: "desktopcomputer")
                    Text(store.headerHostLabel).lineLimit(1)
                    Text(store.botPresence(bot)).lineLimit(2)
                }.font(.caption).foregroundStyle(colors.hubHint)
            }
            Spacer(minLength: 0)
        }.padding(.vertical, 8)
    }
}

struct BotSchedules: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    let store: LingerAppStore
    let helper: HelperDTO
    @State private var editing: HelperReminderDTO?
    @State private var pausing: HelperReminderDTO?

    var body: some View {
        VStack(spacing: 0) {
            ForEach(helper.reminders) { reminder in
                let active = reminder.enabled && !reminder.pausedByArchive
                HStack {
                    HubLines(title: reminder.name, summary: reminder.scheduleSummary)
                    if helper.readOnly {
                        Text(store.hubText(active ? "enabled" : "paused")).font(.footnote)
                    } else {
                        Button {
                            if active { pausing = reminder } else { editing = reminder }
                        } label: {
                            Text(store.hubText(active ? "enabled" : "paused"))
                                .font(.subheadline).foregroundStyle(colors.hubAction).frame(minWidth: 44, minHeight: 44)
                        }
                        .accessibilityHint(TownL10n.string(active ? "helpers_detail_reminder_pause_action" :
                            "helpers_detail_reminder_enable_action", language: language))
                        .disabled(store.isEffectivelyOffline || store.helpersController.busyAction != nil)
                    }
                }
            }
        }
        .sheet(item: $editing) { reminder in
            ReminderConfirmSheet(store: store, helper: helper, existing: reminder) { editing = nil }
        }
        .confirmationDialog(pausing?.name ?? "", isPresented: Binding(
            get: { pausing != nil }, set: { if !$0 { pausing = nil } }
        ), titleVisibility: .visible, presenting: pausing) { reminder in
            Button(TownL10n.string("helpers_detail_reminder_pause_action", language: language)) {
                let generation = store.hubGeneration
                Task {
                    guard generation == store.hubGeneration, !store.isEffectivelyOffline else { return }
                    _ = await store.helpersController.configureReminder(
                        helperId: helper.id, routineId: reminder.routineId.isEmpty ? reminder.id : reminder.routineId,
                        enabled: false, confirmed: true
                    )
                }
            }
        }
    }
}

struct BotSettingsView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dynamicTypeSize) private var size
    let store: LingerAppStore
    let botID: String
    @State private var editingWorkspace: WorkspaceLease?

    var body: some View {
        ScrollView {
            if let bot = store.hub.bots.first(where: { $0.id == botID }) {
                let agent = agent(for: bot)
                VStack(alignment: .leading, spacing: 20) {
                    BotIdentity(store: store, bot: bot)
                    if let helper = bot.helper {
                        group("profile") {
                            if !helper.readOnly {
                                action("identity", icon: "person.crop.circle", value: bot.name) {
                                    editingWorkspace = store.currentWorkspace
                                }
                                    .disabled(store.isEffectivelyOffline)
                                Divider()
                            }
                            action("manageBot", icon: "slider.horizontal.3") { store.openHelperDetail(helper.id) }
                        }
                    }
                    if let agent {
                        group("permissions") {
                            action("model", icon: "cpu", value: agent.runtime.model) { open(agent) }
                            if !agent.visibilityScope.isEmpty {
                                Divider()
                                row("visibility", icon: "lock", value: agent.visibilityScope)
                            }
                        }
                    }
                    group("devices") {
                        row("host", icon: "desktopcomputer", value: store.headerHostLabel)
                        if let computerID = agent?.runtime.placement?.computerId,
                           let device = store.liveScope.computers.first(where: { $0.id == computerID }) {
                            Divider()
                            row("location", icon: "display", value: device.displayName)
                        }
                    }
                    if let helper = bot.helper {
                        if !helper.reminders.isEmpty {
                            group("schedules") { BotSchedules(store: store, helper: helper) }
                        }
                        if !helper.rule.isEmpty || !helper.confirmedLessons.isEmpty {
                            group("memory") {
                                if !helper.rule.isEmpty {
                                    DisclosureGroup(store.hubText("rule")) {
                                        Text(helper.rule).font(.subheadline).textSelection(.enabled).padding(.vertical, 8)
                                    }.frame(minHeight: 44)
                                }
                                if !helper.confirmedLessons.isEmpty {
                                    if !helper.rule.isEmpty { Divider() }
                                    DisclosureGroup(store.hubText("lessons")) {
                                        ForEach(helper.confirmedLessons.indices, id: \.self) { index in
                                            Text(helper.confirmedLessons[index]).font(.subheadline).padding(.vertical, 6)
                                        }
                                    }.frame(minHeight: 44)
                                }
                            }
                        }
                    }
                    if let agent {
                        group("tools") {
                            action("skills", icon: "wrench.and.screwdriver", value: agent.enabledSkillCount.formatted()) {
                                open(agent)
                            }
                        }
                    }
                    if store.opsController.state.agentsLoading && store.layoutPolicy.showAgentOpsLoadingIndicators { ProgressView() }
                    if store.isEffectivelyOffline || (bot.helper == nil && agent == nil) {
                        Text(store.hubText("limited")).font(.footnote).foregroundStyle(colors.hubHint)
                    }
                }
                .padding(.horizontal, 16).padding(.bottom, 24)
                .sheet(
                    item: Binding(
                        get: {
                            guard let lease = editingWorkspace, lease === store.currentWorkspace else { return nil }
                            return lease
                        },
                        set: { editingWorkspace = $0 }
                    )
                ) { sheetWorkspace in
                    if let helper = bot.helper {
                        HelperEditorSheet(
                            store: store,
                            editing: helper,
                            workspace: sheetWorkspace,
                            onSaved: { _ in editingWorkspace = nil },
                            onDismiss: { editingWorkspace = nil }
                        )
                    }
                }
                .onChange(of: store.currentWorkspace?.id) { _, _ in
                    editingWorkspace = nil
                }
                .task(id: "\(bot.id):\(store.currentWorkspace?.id.uuidString ?? "none")") {
                    if store.layoutPolicy.showAgentOpsLoadingIndicators && !store.isEffectivelyOffline,
                       let workspace = store.currentWorkspace
                    {
                        await store.opsController.refreshAgents(workspace: workspace)
                    }
                }
            } else {
                Text(store.hubText("unavailable")).foregroundStyle(colors.hubHint)
                    .multilineTextAlignment(.center).frame(maxWidth: .infinity).padding()
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .safeAreaInset(edge: .top, spacing: 0) {
            HStack(spacing: 6) {
                HubBackButton()
                Text(store.hubText("settings")).font(.headline)
                Spacer()
            }.padding(.horizontal, 5).background(colors.hubDetail)
        }
        .foregroundStyle(colors.ink).background(colors.hubDetail.ignoresSafeArea())
        .buttonStyle(.plain)
    }

    private func agent(for bot: HubBot) -> OpsAgentDTO? {
        guard store.layoutPolicy.showAgentOpsLoadingIndicators, !bot.actor.id.isEmpty else { return nil }
        let hub = store.hub
        return store.opsController.state.agents.first { agent in
            agent.actor.id == bot.actor.id && hub.acceptsAgent(agent.actor)
        }
    }

    private func open(_ agent: OpsAgentDTO) {
        let generation = store.hubGeneration
        store.updateLiveNavigation([])
        store.liveSubTab = .agents
        store.selectTab(.live)
        Task {
            guard generation == store.hubGeneration else { return }
            await store.opsController.openAgentDetail(agent)
        }
    }

    private func group<T: View>(_ title: String, @ViewBuilder content: () -> T) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(store.hubText(title)).font(.footnote).foregroundStyle(colors.hubHint).accessibilityAddTraits(.isHeader)
            VStack(alignment: .leading, spacing: 0) { content() }
                .font(.callout).padding(.horizontal, 14).padding(.vertical, 3)
                .background(colors.hubPanel, in: RoundedRectangle(cornerRadius: 15))
        }
    }

    private func action(_ key: String, icon: String, value: String = "", action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                row(key, icon: icon, value: value)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(colors.hubHint)
            }.contentShape(Rectangle())
        }
    }

    private func row(_ key: String, icon: String, value: String) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading))
            : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            Label(store.hubText(key), systemImage: icon).layoutPriority(1)
            if !size.isAccessibilitySize { Spacer(minLength: 4) }
            if !value.isEmpty { Text(value).foregroundStyle(colors.hubHint).lineLimit(2) }
        }.frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
    }
}
