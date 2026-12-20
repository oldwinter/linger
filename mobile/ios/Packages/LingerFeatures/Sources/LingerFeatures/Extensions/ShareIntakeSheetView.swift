import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Presents a validated external Share / App Group Handoff payload so the user can route it
/// directly into an active Room Chat draft or save it as a new Library Docs Markdown note.
public struct ShareIntakeSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let payload: ShareHandoffPayload
    public let onSendToChat: (ShareHandoffPayload) -> Void
    public let onSaveToLibrary: (ShareHandoffPayload) -> Void
    public let onDiscard: (ShareHandoffPayload) -> Void

    public init(
        payload: ShareHandoffPayload,
        onSendToChat: @escaping (ShareHandoffPayload) -> Void,
        onSaveToLibrary: @escaping (ShareHandoffPayload) -> Void,
        onDiscard: @escaping (ShareHandoffPayload) -> Void
    ) {
        self.payload = payload
        self.onSendToChat = onSendToChat
        self.onSaveToLibrary = onSaveToLibrary
        self.onDiscard = onDiscard
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    SettingsDepthCard {
                        if let title = payload.title, !title.isEmpty {
                            Text(title)
                                .font(TownTypography.subScreenTitle)
                                .foregroundStyle(colors.ink)
                        }
                        if let text = payload.text, !text.isEmpty {
                            Text(text)
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSecondary)
                        }
                        if let url = payload.sharedURL, !url.isEmpty {
                            HStack(spacing: 6) {
                                TownIcon(.townLink, size: 14, tint: colors.inkMuted)
                                Text(url)
                                    .font(TownTypography.code)
                                    .foregroundStyle(colors.inkMuted)
                                    .lineLimit(2)
                            }
                        }
                        if !payload.files.isEmpty {
                            TownHairline()
                            ForEach(payload.files) { file in
                                HStack {
                                    Text(file.filename)
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.ink)
                                    Spacer()
                                    Text(formatDiskByteSize(file.byteSize))
                                        .font(TownTypography.badge)
                                        .foregroundStyle(colors.inkMuted)
                                }
                            }
                        }
                    }

                    VStack(spacing: 10) {
                        TownPrimaryButton(
                            label: TownL10n.string("ios_w9_ext_share_to_chat", language: language),
                            leadingIcon: .townRooms
                        ) {
                            onSendToChat(payload)
                        }
                        TownSecondaryButton(
                            label: TownL10n.string("ios_w9_ext_share_to_library", language: language),
                            leadingIcon: .townLibrary
                        ) {
                            onSaveToLibrary(payload)
                        }
                        TownSecondaryButton(
                            label: TownL10n.string("ios_w9_ext_share_discard", language: language),
                            destructive: true
                        ) {
                            onDiscard(payload)
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(TownL10n.string("ios_w9_ext_share_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(TownL10n.string("common_cancel", language: language)) {
                        onDiscard(payload)
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}
