import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Work Pocket Notes Tab View (Scratchpad · Outbox · Conflict · Structure · History)

public struct WorkPocketView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Bindable public var store: LingerAppStore

    @State private var quickAddText: String = ""
    @State private var showServerPreview: Bool = false
    @State private var showReloadConfirm: Bool = false
    @State private var showKeepMineConfirm: Bool = false
    @State private var deleteConfirmNote: PocketNoteRecordDTO?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: WorkController { store.workController }
    private var lang: AppLanguagePreference { store.languagePreference }

    public var body: some View {
        ScrollView {
            Group {
                if sizeClass == .regular {
                    HStack(alignment: .top, spacing: 16) {
                        todayScratchpadColumn
                            .frame(maxWidth: .infinity)
                        historyColumn
                            .frame(width: 320)
                    }
                } else {
                    VStack(alignment: .leading, spacing: 14) {
                        todayScratchpadColumn
                        historyColumn
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 28)
        }
        .refreshable {
            await ctrl.refreshPocketNotes(refresh: true)
        }
        .alert(
            TownL10n.string("work_pocket_confirm_reload_title", language: lang),
            isPresented: $showReloadConfirm
        ) {
            Button(TownL10n.string("work_cancel", language: lang), role: .cancel) {}
            Button(TownL10n.string("work_pocket_reload_latest", language: lang), role: .destructive) {
                ctrl.reloadLatestServerPocketNote()
            }
        } message: {
            Text(TownL10n.string("work_pocket_confirm_reload_body", language: lang))
        }
        .alert(
            TownL10n.string("work_pocket_confirm_keep_title", language: lang),
            isPresented: $showKeepMineConfirm
        ) {
            Button(TownL10n.string("work_cancel", language: lang), role: .cancel) {}
            Button(TownL10n.string("work_pocket_keep_mine", language: lang)) {
                Task { await ctrl.savePocketNoteNow(forceOverwrite: true) }
            }
        } message: {
            Text(TownL10n.string("work_pocket_confirm_keep_body", language: lang))
        }
        .alert(
            TownL10n.string("work_pocket_delete_title", language: lang),
            isPresented: Binding(
                get: { deleteConfirmNote != nil },
                set: { if !$0 { deleteConfirmNote = nil } }
            )
        ) {
            Button(TownL10n.string("work_cancel", language: lang), role: .cancel) {}
            Button(TownL10n.string("work_pocket_delete_confirm", language: lang), role: .destructive) {
                if let note = deleteConfirmNote {
                    Task { await ctrl.deletePocketNote(note) }
                }
            }
        } message: {
            Text(TownL10n.string("work_pocket_delete_body", language: lang))
        }
        .sheet(
            isPresented: Binding(
                get: { ctrl.pocketStructureResult != nil },
                set: { if !$0 { ctrl.pocketStructureResult = nil } }
            )
        ) {
            if let result = ctrl.pocketStructureResult {
                PocketStructurePreviewSheet(
                    result: result,
                    language: lang,
                    onApply: { ctrl.applyStructuredPocketNote() },
                    onDismiss: { ctrl.pocketStructureResult = nil }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
    }

    private var todayScratchpadColumn: some View {
        VStack(alignment: .leading, spacing: 12) {
            // Quick-Add Bar
            HStack(spacing: 8) {
                TownLabeledTextField(
                    placeholder: TownL10n.string("work_pocket_quick_add_placeholder", language: lang),
                    text: $quickAddText,
                    autocapitalization: .sentences
                ) {
                    commitQuickAdd()
                }
                TownCompactButton(
                    label: TownL10n.string("work_pocket_quick_add_btn", language: lang),
                    primary: true,
                    enabled: !quickAddText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    commitQuickAdd()
                }
            }

            if ctrl.pocketOffline || store.isEffectivelyOffline {
                TownNoticeBanner(
                    message: TownL10n.string("work_pocket_offline_banner", language: lang),
                    isWarning: true
                )
            }

            if ctrl.pocketOutboxPending > 0 {
                TownCard(background: colors.warnSoft, borderColor: colors.warn.opacity(0.32)) {
                    HStack {
                        Text(TownL10n.formatted("work_pocket_outbox_pending_badge", language: lang, ctrl.pocketOutboxPending))
                            .font(TownTypography.meta.weight(.medium))
                            .foregroundStyle(colors.warnText)
                        Spacer()
                        TownCompactButton(
                            label: TownL10n.string("work_pocket_retry_sync", language: lang)
                        ) {
                            Task { await ctrl.savePocketNoteNow(forceOverwrite: false) }
                        }
                    }
                }
            }

            if ctrl.pocketDisplaySaveStatus == .conflict {
                conflictBanner
            }

            // Today Scratchpad Card
            TownCard {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(TownL10n.string("work_pocket_today_title", language: lang))
                                .font(TownTypography.cardTitle)
                                .foregroundStyle(colors.ink)
                            Text(ctrl.pocketTodayDate)
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                        }
                        Spacer()
                        saveStatusPill
                    }

                    ZStack(alignment: .topLeading) {
                        if ctrl.pocketDraftText.isEmpty {
                            Text(TownL10n.string("work_pocket_placeholder", language: lang))
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkMuted)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 12)
                        }
                        TextEditor(
                            text: Binding(
                                get: { ctrl.pocketDraftText },
                                set: { ctrl.updatePocketDraft($0) }
                            )
                        )
                        .font(TownTypography.body)
                        .foregroundStyle(colors.ink)
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 170)
                        .padding(6)
                    }
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                            .fill(colors.muted)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )

                    TownFlowLayout(spacing: 8, lineSpacing: 8) {
                        TownCompactButton(
                            label: TownL10n.string("work_pocket_save_now", language: lang),
                            primary: true,
                            loading: ctrl.pocketDisplaySaveStatus == .saving,
                            enabled: ctrl.pocketDirty || ctrl.pocketDisplaySaveStatus == .error
                        ) {
                            Task { await ctrl.savePocketNoteNow(forceOverwrite: false) }
                        }

                        TownCompactButton(
                            label: TownL10n.string(
                                ctrl.pocketStructureBusy ? "work_pocket_structuring" : "work_pocket_structure_btn",
                                language: lang
                            ),
                            leadingIcon: .townSparkles,
                            loading: ctrl.pocketStructureBusy,
                            enabled: !ctrl.pocketDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ) {
                            Task { await ctrl.structurePocketDraft() }
                        }

                        TownCompactButton(
                            label: TownL10n.string(
                                ctrl.pocketSendBusy ? "work_pocket_sending" : "work_pocket_send_another_me",
                                language: lang
                            ),
                            leadingIcon: .townSendUp,
                            loading: ctrl.pocketSendBusy,
                            enabled: !ctrl.pocketDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ) {
                            Task {
                                if let roomId = await ctrl.sendPocketToAnotherMe() {
                                    await store.openWorkConversation(roomId: roomId)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    private var conflictBanner: some View {
        TownCard(background: colors.dangerSoft, borderColor: colors.danger.opacity(0.32)) {
            VStack(alignment: .leading, spacing: 8) {
                Text(TownL10n.string("work_pocket_conflict_banner", language: lang))
                    .font(TownTypography.meta.weight(.semibold))
                    .foregroundStyle(colors.danger)

                Button {
                    showServerPreview.toggle()
                } label: {
                    Text(
                        TownL10n.string(
                            showServerPreview ? "work_pocket_conflict_preview_hide" : "work_pocket_conflict_preview_show",
                            language: lang
                        )
                    )
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                }
                .buttonStyle(.plain)

                if showServerPreview {
                    let serverText = ctrl.pocketConflictServerText ?? ""
                    Text(serverText.isEmpty ? TownL10n.string("work_pocket_conflict_server_empty", language: lang) : serverText)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.ink)
                        .padding(8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: TownRadius.control).fill(colors.surface))
                }

                HStack(spacing: 8) {
                    TownCompactButton(label: TownL10n.string("work_pocket_reload_latest", language: lang)) {
                        showReloadConfirm = true
                    }
                    TownCompactButton(
                        label: TownL10n.string("work_pocket_keep_mine", language: lang),
                        primary: true
                    ) {
                        showKeepMineConfirm = true
                    }
                }
            }
        }
    }

    private var saveStatusPill: some View {
        let status = ctrl.pocketDisplaySaveStatus
        let (key, fg, bg): (String, Color, Color) = switch status {
        case .saved: ("work_pocket_status_saved", colors.successText, colors.successSoft)
        case .dirty: ("work_pocket_status_unsaved", colors.warnText, colors.warnSoft)
        case .saving: ("work_pocket_status_saving", colors.info, colors.muted)
        case .savedOffline: ("work_pocket_status_offline", colors.warnText, colors.warnSoft)
        case .conflict: ("work_pocket_status_conflict", colors.danger, colors.dangerSoft)
        case .error: ("work_pocket_status_error", colors.danger, colors.dangerSoft)
        }
        return TownBadge(text: TownL10n.string(key, language: lang), tint: fg, background: bg)
    }

    private var historyColumn: some View {
        VStack(alignment: .leading, spacing: 10) {
            let past = ctrl.pocketHistoryNotes
            Text(TownL10n.formatted("work_pocket_history_title", language: lang, past.count))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkSecondary)

            if past.isEmpty {
                TownCard {
                    Text(TownL10n.string("work_pocket_history_empty", language: lang))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
            } else {
                ForEach(past) { note in
                    TownCard {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(note.date)
                                    .font(TownTypography.badge.weight(.semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                Button {
                                    deleteConfirmNote = note
                                } label: {
                                    TownIcon(.townTrash, size: 14, tint: colors.inkMuted)
                                        .frame(width: 28, height: 28)
                                }
                                .buttonStyle(.plain)
                            }
                            Text(note.text)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(5)
                        }
                    }
                }
            }
        }
    }

    private func commitQuickAdd() {
        let line = quickAddText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !line.isEmpty else { return }
        quickAddText = ""
        ctrl.quickAddPocketLine(line)
    }
}

// MARK: - Structured Pocket Note Preview Sheet

private struct PocketStructurePreviewSheet: View {
    @Environment(\.townColors) private var colors
    let result: StructuredPocketNoteDTO
    let language: AppLanguagePreference
    let onApply: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !result.tags.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(TownL10n.string("work_pocket_structure_tags_label", language: language))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)
                            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                                ForEach(result.tags, id: \.self) { tag in
                                    TownBadge(text: "#\(tag)", tint: colors.info, background: colors.muted)
                                }
                            }
                        }
                    }

                    if !result.todos.isEmpty {
                        TownCard {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(TownL10n.string("work_pocket_structure_todos_label", language: language))
                                    .font(TownTypography.eyebrow)
                                    .foregroundStyle(colors.inkSecondary)
                                ForEach(result.todos, id: \.self) { todo in
                                    Text("• \(todo)")
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.ink)
                                }
                            }
                        }
                    }

                    TownCard {
                        TownMarkdownView(
                            markdown: WorkPocketLogic.applyStructuredNote(result),
                            style: .peer(colors: colors)
                        )
                    }

                    TownPrimaryButton(
                        label: TownL10n.string("work_pocket_structure_apply", language: language),
                        action: onApply
                    )
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("work_pocket_structure_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(TownL10n.string("work_cancel", language: language), action: onDismiss)
                }
            }
        }
    }
}
