import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

// MARK: - 1. Room Context Window Telemetry Sheet (rooms.contextTelemetry)

public struct RoomContextTelemetrySheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let roomId: String
    private let capturedWorkspace: WorkspaceLease?

    @State private var telemetry: RoomContextTelemetryResponseDTO?
    @State private var loading = true

    public init(store: LingerAppStore, roomId: String, workspace: WorkspaceLease? = nil) {
        self.store = store
        self.roomId = roomId
        self.capturedWorkspace = workspace ?? store.currentWorkspace
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if loading {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                    } else if let items = telemetry?.items, !items.isEmpty {
                        ForEach(items) { item in
                            SettingsDepthCard {
                                HStack {
                                    Text(item.displayName)
                                        .font(TownTypography.rowTitle.weight(.semibold))
                                        .foregroundStyle(colors.ink)
                                    Spacer()
                                    TownBadge(
                                        label: item.availability,
                                        dotColor: item.isLocal ? colors.successDot : colors.inkMuted
                                    )
                                }
                                if let model = item.model, !model.isEmpty {
                                    SettingsDepthKeyValueRow(label: "Model", value: model, monospaced: true)
                                }
                                if let window = item.contextWindow, window > 0 {
                                    SettingsDepthKeyValueRow(
                                        label: "Context window",
                                        value: PrivacySavingsFormat.formatCompactTokens(window)
                                    )
                                }
                                if let used = item.lastUsage?.contextUsedTokens, used > 0 {
                                    SettingsDepthKeyValueRow(
                                        label: "Context used",
                                        value: PrivacySavingsFormat.formatCompactTokens(used)
                                    )
                                }
                                SettingsDepthKeyValueRow(
                                    label: "Compactions",
                                    value: "\(item.compactionCount)"
                                )
                            }
                        }
                    } else {
                        SettingsDepthCard {
                            Text(TownL10n.string("ios_w9_room_context_empty", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(TownL10n.string("ios_w9_room_context_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task {
            guard let workspace = activeWorkspace else {
                dismiss()
                return
            }
            loading = true
            let result = await store.fetchRoomContextTelemetry(roomId: roomId, workspace: workspace)
            guard workspace === store.currentWorkspace else {
                dismiss()
                return
            }
            telemetry = result
            loading = false
        }
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                dismiss()
            }
        }
    }
}

// MARK: - 2. Local Jury Sheet (rooms.juryGuard, rooms.juryDebate, rooms.juryVerdict)

public struct LocalJurySheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let roomId: String
    private let capturedWorkspace: WorkspaceLease?

    @State private var topicDraft = ""
    @State private var guardStatus: JuryMemoryGuardStatusDTO?
    @State private var debateResult: LocalArenaDebateResponseDTO?
    @State private var running = false
    @State private var posting = false

    public init(store: LingerAppStore, roomId: String, workspace: WorkspaceLease? = nil) {
        self.store = store
        self.roomId = roomId
        self.capturedWorkspace = workspace ?? store.currentWorkspace
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("ios_w9_jury_sub", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    if let guardStatus {
                        SettingsDepthCard {
                            HStack {
                                Text("Host Memory Guard")
                                    .font(TownTypography.meta.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                TownBadge(
                                    label: guardStatus.constrained24Gb ? "24 GB Cap" : "Ready",
                                    dotColor: guardStatus.constrained24Gb ? colors.warn : colors.successDot
                                )
                            }
                            SettingsDepthKeyValueRow(
                                label: "Concurrency",
                                value: "\(guardStatus.maxConcurrency) · KV <= \(guardStatus.estimatedKvBudgetCeilingMib) MiB"
                            )
                        }
                    }

                    SettingsDepthCard {
                        TownLabeledTextField(
                            label: TownL10n.string("ios_w9_jury_topic_label", language: language),
                            placeholder: TownL10n.string("ios_w9_jury_topic_ph", language: language),
                            text: $topicDraft,
                            autocapitalization: .sentences
                        )
                        TownPrimaryButton(
                            label: TownL10n.string("ios_w9_jury_run_btn", language: language),
                            loading: running,
                            enabled: !running && !topicDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ) {
                            guard let workspace = activeWorkspace else {
                                dismiss()
                                return
                            }
                            Task {
                                running = true
                                let result = await store.runLocalJuryDebate(roomId: roomId, topic: topicDraft, workspace: workspace)
                                guard workspace === store.currentWorkspace else {
                                    dismiss()
                                    return
                                }
                                debateResult = result
                                running = false
                            }
                        }
                    }

                    if let result = debateResult {
                        let card = result.verdictCard
                        SettingsDepthCard {
                            HStack {
                                Text(card.topic)
                                    .font(TownTypography.rowTitle.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                TownBadge(label: card.verdictLabel, dotColor: colors.successDot)
                            }
                            Text(card.summary)
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSecondary)

                            ForEach(card.jurors, id: \.personaId) { juror in
                                HStack(alignment: .top, spacing: 8) {
                                    Circle()
                                        .fill(juror.light == "green" ? colors.successDot : (juror.light == "amber" ? colors.warn : colors.dangerDot))
                                        .frame(width: 8, height: 8)
                                        .padding(.top, 5)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("\(juror.name) · \(juror.stance)")
                                            .font(TownTypography.badge.weight(.semibold))
                                            .foregroundStyle(colors.ink)
                                        Text(juror.headline)
                                            .font(TownTypography.badge)
                                            .foregroundStyle(colors.inkMuted)
                                    }
                                }
                            }

                            TownPrimaryButton(
                                label: TownL10n.string("ios_w9_jury_post_btn", language: language),
                                loading: posting,
                                enabled: !posting
                            ) {
                                guard let workspace = activeWorkspace else {
                                    dismiss()
                                    return
                                }
                                Task {
                                    posting = true
                                    let posted = await store.postLocalJuryVerdict(roomId: roomId, verdictCard: card, workspace: workspace)
                                    guard workspace === store.currentWorkspace else {
                                        dismiss()
                                        return
                                    }
                                    posting = false
                                    if posted { dismiss() }
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(TownL10n.string("ios_w9_jury_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task {
            guard let workspace = activeWorkspace else {
                dismiss()
                return
            }
            let status = await store.fetchLocalJuryGuard(workspace: workspace)
            guard workspace === store.currentWorkspace else {
                dismiss()
                return
            }
            guardStatus = status
        }
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                dismiss()
            }
        }
    }
}

// MARK: - 3. Instant Replay Diagnostics Sheet (replay.project)

public struct InstantReplaySheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    @Bindable public var store: LingerAppStore
    public let roomId: String
    private let capturedWorkspace: WorkspaceLease?

    @State private var runResult: ReplayRunDTO?
    @State private var running = false
    @State private var errorText: String?

    public init(store: LingerAppStore, roomId: String, workspace: WorkspaceLease? = nil) {
        self.store = store
        self.roomId = roomId
        self.capturedWorkspace = workspace ?? store.currentWorkspace
    }

    private var activeWorkspace: WorkspaceLease? {
        guard let capturedWorkspace, capturedWorkspace === store.currentWorkspace else { return nil }
        return capturedWorkspace
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("labs_feature_instant_replay_desc", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    if let errorText {
                        TownNoticeBanner(message: errorText, isError: true)
                    }

                    TownPrimaryButton(
                        label: TownL10n.string("ios_w9_replay_demo_clip_btn", language: language),
                        loading: running,
                        enabled: !running
                    ) {
                        guard let workspace = activeWorkspace else {
                            dismiss()
                            return
                        }
                        Task {
                            running = true
                            errorText = nil
                            do {
                                let result = try await store.runInstantReplayProjection(workspace: workspace)
                                guard workspace === store.currentWorkspace else {
                                    dismiss()
                                    return
                                }
                                runResult = result
                            } catch {
                                guard workspace === store.currentWorkspace else {
                                    dismiss()
                                    return
                                }
                                errorText = CoreErrorSanitizer.sanitize(error.localizedDescription) ?? error.localizedDescription
                            }
                            running = false
                        }
                    }

                    if let runResult {
                        SettingsDepthCard {
                            SettingsDepthKeyValueRow(label: "Source", value: runResult.source.isEmpty ? "corebridge" : runResult.source)
                            SettingsDepthKeyValueRow(label: "Version", value: runResult.version.isEmpty ? "1" : runResult.version)
                            SettingsDepthKeyValueRow(label: "Executed", value: "\(runResult.executed)")
                            SettingsDepthKeyValueRow(
                                label: "Counts",
                                value: runResult.counts.map(String.init).joined(separator: ", "),
                                monospaced: true
                            )
                            SettingsDepthKeyValueRow(
                                label: "Room digest",
                                value: String(InstantReplayHelper.digest(roomId, runResult.source, "\(runResult.executed)").prefix(16)),
                                monospaced: true
                            )

                            TownSecondaryButton(
                                label: TownL10n.string("common_copy", language: language),
                                leadingIcon: .townLink
                            ) {
                                guard activeWorkspace != nil else {
                                    dismiss()
                                    return
                                }
                                if let data = try? CoreBridgeCodec.encoder.encode(runResult),
                                   let json = String(data: data, encoding: .utf8)
                                {
                                    UIPasteboard.general.string = json
                                    store.showToast(TownL10n.string("ios_w9_replay_copied_toast", language: language))
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(TownL10n.string("ios_w9_replay_menu_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language)) { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .onChange(of: store.currentWorkspace?.id) { _, _ in
            if activeWorkspace == nil {
                dismiss()
            }
        }
    }
}
