import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Immutable bytes for a single presentation. The activity provider can be
/// asked for the data well after the system sheet was first presented.
struct AttachmentContent: Identifiable, Sendable {
    let id = UUID()
    let attachment: MessageAttachmentDTO
    let workspace: WorkspaceLease
    let data: Data

    func itemProvider() -> NSItemProvider {
        let provider = NSItemProvider()
        provider.suggestedName = attachment.filename
        let type = UTType(mimeType: attachment.mediaType) ?? .data
        provider.registerDataRepresentation(for: type, visibility: .all) { completion in
            if workspace.isCurrent {
                completion(data, nil)
            } else {
                completion(nil, CancellationError())
            }
            return nil
        }
        return provider
    }
}

// MARK: - Rendered Message Attachments (Image Thumbnails + File Cards)

struct MessageAttachmentsView: View {
    let store: LingerAppStore
    let workspace: WorkspaceLease
    let attachments: [MessageAttachmentDTO]
    let target: String
    let onSwitch: () -> Void
    let ink: Color
    let muted: Color
    let tileBackground: Color
    let onOpenLightbox: (AttachmentContent) -> Void
    let onShareAttachment: (MessageAttachmentDTO) -> Void

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            AttachmentSourceLabel(
                target: target, computers: store.targetComputers,
                problem: TargetComputerGuard.evaluateTargetProblem(
                    targetComputerId: target, computers: store.targetComputers, computersLoaded: store.targetComputersLoaded
                ),
                ink: muted, onSwitch: onSwitch
            )
            ForEach(attachments.indices, id: \.self) { index in
                let att = attachments[index]
                if att.available != nil || !att.sha256.isEmpty {
                    AttachmentDownloadCard(
                        store: store, workspace: workspace, file: att,
                        ink: ink, muted: muted, background: tileBackground
                    )
                    .id(att)
                } else if att.isImage && (att.localPreviewPath != nil || att.contentPath != nil) {
                    AttachmentImageThumbnailView(
                        attachment: att,
                        ink: ink,
                        muted: muted,
                        placeholderBg: tileBackground,
                        store: store,
                        workspace: workspace,
                        onOpen: onOpenLightbox
                    )
                    .id(att)
                } else {
                    AttachmentFileCardView(
                        attachment: att,
                        ink: ink,
                        muted: muted,
                        tileBackground: tileBackground,
                        onShare: { onShareAttachment(att) }
                    )
                }
            }
        }
    }
}

private struct AttachmentImageThumbnailView: View {
    @Environment(\.townLanguage) private var language

    let attachment: MessageAttachmentDTO
    let ink: Color
    let muted: Color
    let placeholderBg: Color
    let store: LingerAppStore
    let workspace: WorkspaceLease
    let onOpen: (AttachmentContent) -> Void

    @State private var loaded: (content: AttachmentContent, image: UIImage)?
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        Group {
            if let loaded, workspace === store.attachmentWorkspace {
                Button {
                    guard workspace === store.attachmentWorkspace else { return }
                    onOpen(loaded.content)
                } label: {
                    Image(uiImage: loaded.image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(maxWidth: .infinity)
                        .frame(maxHeight: 220)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.format("attachment_open_image_a11y", language: language, attachment.filename))
            } else if failed {
                // Graceful fallback to file-type card preserving full accessible filename + tap to retry
                Button {
                    attempt += 1
                } label: {
                    HStack(spacing: 10) {
                        TownIcon(.townImage, size: 18, tint: muted)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(attachment.filename.isEmpty ? attachment.documentId : attachment.filename)
                                .font(TownTypography.meta)
                                .foregroundStyle(ink)
                                .lineLimit(1)
                            Text(TownL10n.string("attachment_image_failed", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(muted)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        TownIcon(.townRefresh, size: 14, tint: muted)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .fill(placeholderBg)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.format("attachment_file_a11y", language: language, attachment.filename))
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(placeholderBg)
                        .frame(height: 132)
                    ProgressView()
                        .tint(muted)
                }
            }
        }
        .task(id: attempt) {
            failed = false
            let bytes = await store.attachmentData(attachment, workspace: workspace, forceRefresh: attempt > 0)
            guard !Task.isCancelled, workspace === store.attachmentWorkspace else { return }
            if let bytes, let image = UIImage(data: bytes) {
                loaded = (AttachmentContent(attachment: attachment, workspace: workspace, data: bytes), image)
            } else {
                failed = true
            }
        }
    }
}

private struct AttachmentFileCardView: View {
    @Environment(\.townLanguage) private var language

    let attachment: MessageAttachmentDTO
    let ink: Color
    let muted: Color
    let tileBackground: Color
    let onShare: () -> Void

    private var iconName: TownIconName {
        let lower = attachment.filename.lowercased()
        if attachment.isImage { return .townImage }
        if lower.hasSuffix(".pdf") || lower.hasSuffix(".md") || lower.hasSuffix(".txt") {
            return .townLibrary
        }
        return .townFolder
    }

    var body: some View {
        let name = attachment.filename.isEmpty ? attachment.documentId : attachment.filename
        let detail = [attachment.mediaType.trimmingCharacters(in: .whitespacesAndNewlines), formatAttachmentSize(attachment.sizeBytes)]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        Button(action: onShare) {
            HStack(spacing: 10) {
                TownIcon(iconName, size: 18, tint: muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(name)
                        .font(TownTypography.meta.weight(.medium))
                        .foregroundStyle(ink)
                        .lineLimit(1)
                    Text(detail)
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(muted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                TownIcon(.townSendUp, size: 14, tint: muted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, minHeight: TownSpacing.touchTarget, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(tileBackground)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(TownL10n.format("attachment_file_a11y", language: language, name))
    }
}

// MARK: - Full-Screen Pinch-to-Zoom Image Lightbox (Save + System Share Sheet)

struct ImageLightboxView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.dismiss) private var dismiss

    let store: LingerAppStore
    let content: AttachmentContent
    let onSavedToast: () -> Void
    private var attachment: MessageAttachmentDTO { content.attachment }

    @State private var scale: CGFloat = 1.0
    @State private var lastScale: CGFloat = 1.0
    @State private var offset: CGSize = .zero
    @State private var lastOffset: CGSize = .zero
    @State private var showShareSheet = false

    private var displayedImage: UIImage? {
        guard content.workspace === store.attachmentWorkspace else { return nil }
        return UIImage(data: content.data)
    }

    public var body: some View {
        let displayedImage = self.displayedImage
        ZStack {
            colors.viewfinderTop.ignoresSafeArea()

            if let img = displayedImage {
                Image(uiImage: img)
                    .resizable()
                    .scaledToFit()
                    .scaleEffect(scale)
                    .offset(offset)
                    .gesture(
                        MagnifyGesture()
                            .onChanged { value in
                                scale = min(5.0, max(1.0, lastScale * value.magnification))
                            }
                            .onEnded { _ in
                                lastScale = scale
                                if scale <= 1.01 {
                                    withAnimation(.spring(duration: 0.22)) {
                                        scale = 1.0
                                        lastScale = 1.0
                                        offset = .zero
                                        lastOffset = .zero
                                    }
                                }
                            }
                    )
                    .simultaneousGesture(
                        DragGesture()
                            .onChanged { value in
                                guard scale > 1.01 else { return }
                                offset = CGSize(
                                    width: lastOffset.width + value.translation.width,
                                    height: lastOffset.height + value.translation.height
                                )
                            }
                            .onEnded { _ in
                                lastOffset = offset
                            }
                    )
                    .onTapGesture(count: 2) {
                        withAnimation(.spring(duration: 0.24)) {
                            if scale > 1.05 {
                                scale = 1.0
                                lastScale = 1.0
                                offset = .zero
                                lastOffset = .zero
                            } else {
                                scale = 2.5
                                lastScale = 2.5
                            }
                        }
                    }
                    .accessibilityLabel(attachment.filename)
            } else {
                ProgressView()
                    .tint(colors.viewfinderInk)
            }

            VStack {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(attachment.filename)
                            .font(TownTypography.rowTitle)
                            .foregroundStyle(colors.viewfinderInk)
                            .lineLimit(1)
                        Text(TownL10n.string("ios_lightbox_zoom_hint", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.viewfinderInk.opacity(0.70))
                    }
                    Spacer(minLength: 8)

                    if let img = displayedImage {
                        Button {
                            guard content.workspace === store.attachmentWorkspace else { return }
                            UIImageWriteToSavedPhotosAlbum(img, nil, nil, nil)
                            onSavedToast()
                        } label: {
                            Image(systemName: "square.and.arrow.down")
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(colors.viewfinderInk)
                                .frame(width: 40, height: 40)
                                .background(Circle().fill(colors.viewfinderMid.opacity(0.85)))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(TownL10n.string("ios_lightbox_save_photo", language: language))

                        Button {
                            guard content.workspace === store.attachmentWorkspace else { return }
                            showShareSheet = true
                        } label: {
                            TownIcon(.townSendUp, size: 17, tint: colors.viewfinderInk)
                                .frame(width: 40, height: 40)
                                .background(Circle().fill(colors.viewfinderMid.opacity(0.85)))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(TownL10n.format("chat_actions_share_attachment_a11y", language: language, attachment.filename))
                    }

                    Button {
                        dismiss()
                    } label: {
                        TownIcon(.townClose, size: 17, tint: colors.viewfinderInk)
                            .frame(width: 40, height: 40)
                            .background(Circle().fill(colors.viewfinderMid.opacity(0.85)))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(TownL10n.string("attachment_lightbox_close_a11y", language: language))
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                Spacer()
            }
        }
        .sheet(isPresented: $showShareSheet) {
            if content.workspace === store.attachmentWorkspace {
                ActivityShareSheet(content: content)
            }
        }
    }
}

// MARK: - Composer Multi-Attachment Preview Strip

public struct ComposerUploadStripView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let uploads: [ComposerUploadItem]
    public let onCancelOrRemove: (String) -> Void
    public let onRetry: (String) -> Void

    public init(
        uploads: [ComposerUploadItem],
        onCancelOrRemove: @escaping (String) -> Void,
        onRetry: @escaping (String) -> Void
    ) {
        self.uploads = uploads
        self.onCancelOrRemove = onCancelOrRemove
        self.onRetry = onRetry
    }

    public var body: some View {
        if !uploads.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(uploads) { item in
                        uploadChip(item)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 4)
            }
        }
    }

    private func uploadChip(_ item: ComposerUploadItem) -> some View {
        let isFailed = item.status == .failed
        let isUploading = item.status == .uploading
        let subtitle: String = switch item.status {
        case .uploading:
            TownL10n.string("chat_actions_uploading", language: language)
        case .uploaded:
            formatAttachmentSize(item.sizeBytes)
        case .failed:
            item.errorMessage?.isEmpty == false
                ? item.errorMessage!
                : TownL10n.string("chat_actions_upload_failed", language: language)
        }

        return HStack(spacing: 8) {
            Group {
                if isUploading {
                    ProgressView()
                        .scaleEffect(0.8)
                        .tint(colors.inkMuted)
                } else if isFailed {
                    TownIcon(.townAlert, size: 16, tint: colors.danger)
                } else if item.isImage,
                          let data = try? Data(contentsOf: URL(fileURLWithPath: item.stagedPath)),
                          let thumb = UIImage(data: data)
                {
                    Image(uiImage: thumb)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 26, height: 26)
                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                } else {
                    TownIcon(item.isImage ? .townImage : .townFolder, size: 16, tint: colors.ink)
                }
            }
            .frame(width: 26, height: 26)

            VStack(alignment: .leading, spacing: 1) {
                Text(item.filename)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.system(size: 10.5))
                    .monospacedDigit()
                    .foregroundStyle(isFailed ? colors.danger : colors.inkMuted)
                    .lineLimit(1)
            }
            .frame(minWidth: 48, maxWidth: 148, alignment: .leading)

            if isFailed {
                Button {
                    onRetry(item.localId)
                } label: {
                    TownIcon(.townRefresh, size: 14, tint: colors.ink)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.format("chat_actions_upload_retry_a11y", language: language, item.filename))
            }

            Button {
                onCancelOrRemove(item.localId)
            } label: {
                TownIcon(.townClose, size: 13, tint: isFailed ? colors.danger : colors.inkMuted)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(
                TownL10n.format(
                    isUploading ? "chat_actions_upload_cancel_a11y" : "chat_actions_upload_remove_a11y",
                    language: language,
                    item.filename
                )
            )
        }
        .padding(.leading, 8)
        .padding(.trailing, 4)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(isFailed ? colors.dangerSoft : colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(isFailed ? colors.danger.opacity(0.32) : colors.borderHairline, lineWidth: 0.75)
                )
        )
    }
}

// MARK: - Native UIKit Document Picker & System Share Sheet Bridges

public struct DocumentPickerSheet: UIViewControllerRepresentable {
    public let onPicked: (Data, String, String) -> Void

    public init(onPicked: @escaping (Data, String, String) -> Void) {
        self.onPicked = onPicked
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(onPicked: onPicked)
    }

    public func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = false
        picker.delegate = context.coordinator
        return picker
    }

    public func updateUIViewController(_ uiViewController: UIDocumentPickerViewController, context: Context) {}

    public final class Coordinator: NSObject, UIDocumentPickerDelegate {
        private let onPicked: (Data, String, String) -> Void

        init(onPicked: @escaping (Data, String, String) -> Void) {
            self.onPicked = onPicked
        }

        public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
            guard let url = urls.first else { return }
            let access = url.startAccessingSecurityScopedResource()
            defer { if access { url.stopAccessingSecurityScopedResource() } }
            guard let data = try? Data(contentsOf: url) else { return }
            let filename = url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            onPicked(data, filename, mime)
        }
    }
}

struct ActivityShareSheet: UIViewControllerRepresentable {
    private let provider: NSItemProvider

    init(content: AttachmentContent) {
        provider = content.itemProvider()
    }

    init(file: MessageAttachmentDTO, url: URL, workspace: WorkspaceLease) {
        let item = NSItemProvider()
        item.suggestedName = sanitizeAttachmentFilename(file.filename)
        let type = UTType(mimeType: file.mediaType) ?? .data
        item.registerFileRepresentation(forTypeIdentifier: type.identifier, fileOptions: [], visibility: .all) { completion in
            if workspace.isCurrent && FileManager.default.fileExists(atPath: url.path) {
                completion(url, false, nil)
            } else {
                completion(nil, false, CancellationError())
            }
            return nil
        }
        provider = item
    }

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItemsConfiguration: UIActivityItemsConfiguration(itemProviders: [provider]))
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
