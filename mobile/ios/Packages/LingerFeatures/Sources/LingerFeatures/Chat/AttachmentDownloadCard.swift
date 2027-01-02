import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

struct AttachmentSourceLabel: View {
    @Environment(\.townLanguage) private var language
    let target: String?
    let computers: [TargetComputerOptionDTO]
    let problem: TargetComputerProblem?
    let ink: Color
    let onSwitch: () -> Void

    private func execution(language: AppLanguagePreference) -> String {
        guard let target, !target.isEmpty else {
            return TownL10n.string("attachment_transfer_automatic", language: language)
        }
        if let computer = computers.first(where: { $0.computerId == target }) {
            return TargetComputerGuard.disambiguatedLabel(for: computer, in: computers)
        }
        return TargetComputerGuard.shortId(target, computers: computers)
    }

    func labels(language: AppLanguagePreference) -> (execution: String, source: String, fallback: String?) {
        let offline = problem == .offline || problem == .unavailable
        return (
            TownL10n.format("attachment_transfer_execution", language: language, execution(language: language)),
            TownL10n.string("attachment_transfer_source", language: language),
            offline ? TownL10n.string("attachment_transfer_fallback", language: language) : nil
        )
    }

    var body: some View {
        let copy = labels(language: language)
        VStack(alignment: .leading, spacing: 2) {
            Text(copy.execution)
            Text(copy.source)
            if let fallback = copy.fallback {
                Text(fallback)
                    .font(TownTypography.meta)
                Button(action: onSwitch) {
                    Text(TownL10n.string("chat_target_computer_switch_action", language: language))
                        .font(TownTypography.meta.weight(.semibold))
                        .frame(minHeight: TownSpacing.touchTarget)
                }
                .buttonStyle(.plain)
            }
        }
        .font(TownTypography.badge)
        .foregroundStyle(ink)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct AttachmentDownloadCard: View {
    @Environment(\.townLanguage) private var language
    struct ShareItem: Identifiable {
        let id = UUID()
        let url: URL

        init?(_ transfer: AttachmentTransfer, cache: String, scope: String) {
            guard let verified = transfer.verifiedURL(cache: cache, scope: scope) else { return nil }
            url = verified
        }
    }

    @State private var shareItem: ShareItem?
    let store: LingerAppStore
    let workspace: WorkspaceLease
    let file: MessageAttachmentDTO
    let ink: Color
    let muted: Color
    let background: Color

    private var row: AttachmentTransfer? { store.attachmentDownloads.transfers[file.documentVersionId] }

    private var available: Bool {
        file.downloadable && !store.attachmentDownloads.revoked.contains(file.documentVersionId)
            && row?.matches(file) != false && workspace === store.attachmentWorkspace
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(file.filename.isEmpty ? file.documentId : file.filename)
                .font(TownTypography.meta.weight(.semibold))
                .lineLimit(2)
            if row?.phase.active != true {
                Text(formatAttachmentSize(file.sizeBytes))
                    .font(TownTypography.badge)
                    .foregroundStyle(muted)
            }
            if !available {
                status("attachment_transfer_unavailable")
            } else if let row, row.phase == .cached {
                status("attachment_transfer_cached")
                action("attachment_transfer_open") { open(row) }
            } else if !store.canUseWorkspaceNetwork {
                status("attachment_transfer_offline")
            } else if let row, row.phase.active || row.phase == .paused {
                controls(row)
            } else if row?.phase == .failed {
                status("attachment_transfer_failed")
                action("common_retry") { send(.download) }
            } else {
                action("attachment_transfer_download") { send(.download) }
            }
        }
        .foregroundStyle(ink)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(background, in: RoundedRectangle(cornerRadius: 10))
        .contentShape(Rectangle())
        .onTapGesture {
            if available, let row, row.phase == .cached { open(row) }
        }
        .sheet(item: $shareItem) { item in
            ActivityShareSheet(file: file, url: item.url, workspace: workspace)
        }
        .onChange(of: row?.attempt) { _, _ in shareItem = nil }
    }

    @ViewBuilder
    private func controls(_ transfer: AttachmentTransfer) -> some View {
        if transfer.phase == .paused {
            status("attachment_transfer_paused")
        } else {
            if transfer.phase == .queued { status("attachment_transfer_queued") }
            if transfer.phase == .verifying { status("attachment_transfer_verifying") }
            if transfer.total > 0 {
                ProgressView(value: Double(transfer.percent), total: 100).tint(ink)
            } else {
                ProgressView().tint(ink)
            }
        }
        Text(transfer.detail(language))
            .monospacedDigit()
            .font(TownTypography.badge)
            .foregroundStyle(muted)
        HStack(spacing: 16) {
            if transfer.phase == .paused {
                action("attachment_transfer_resume") { send(.resume) }
            } else {
                action("attachment_transfer_pause") { send(.pause) }
            }
            action("common_cancel") { send(.cancel) }
        }
    }

    private func status(_ key: String) -> some View {
        Text(TownL10n.string(key, language: language))
            .font(TownTypography.meta)
            .foregroundStyle(muted)
    }

    private func action(_ key: String, perform: @escaping () -> Void) -> some View {
        Button(action: perform) {
            Text(TownL10n.string(key, language: language))
                .font(TownTypography.meta.weight(.semibold))
                .frame(minHeight: TownSpacing.touchTarget)
        }
        .buttonStyle(.plain)
    }

    private func send(_ command: AttachmentCommand) {
        store.attachmentDownloads.send(command, file: file, workspace: workspace, store: store)
    }

    private func open(_ transfer: AttachmentTransfer) {
        guard available, row?.attempt == transfer.attempt else { return }
        guard let item = ShareItem(transfer, cache: store.coreCacheDirPath, scope: workspace.scope ?? "") else {
            store.attachmentDownloads.fail(transfer, code: nil)
            store.showToast(TownL10n.string("attachment_transfer_open_failed", language: language), isError: true)
            return
        }
        shareItem = item
    }
}
