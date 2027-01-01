import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

public struct ChatComposerView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let roomId: String
    public let room: RoomListItemDTO?
    public let mentionableMembers: [ActorRefDTO]
    public let skills: [SkillManifestDTO]
    public let uploads: [ComposerUploadItem]
    public let replyTarget: MessageDTO?
    public let retractedNotice: RetractedQuoteNoticeState?
    public let targetComputers: [TargetComputerOptionDTO]
    public let selectedTargetComputerId: String?
    public let targetComputerProblem: TargetComputerProblem?
    public let targetComputerNoticeDismissed: Bool
    public let isStreaming: Bool
    @Binding public var draft: String
    @State private var queueGeneration: UInt64?
    public let onDraftChange: (String) -> Void
    public let onClearReply: () -> Void
    public let onDismissRetractedNotice: () -> Void
    public let onOpenTargetComputerPicker: () -> Void
    public let onDismissTargetComputerNotice: () -> Void
    public let onRetryTargetComputer: () -> Void
    public let onOpenAttach: () -> Void
    public let onOpenSkillPicker: (String) -> Void
    public let onCancelOrRemoveUpload: (String) -> Void
    public let onRetryUpload: (String) -> Void
    public let onSend: () -> Void
    public let onStopGenerating: () -> Void
    public let onStopTarget: ((_ runId: String?, _ expectedRequestId: String?, _ visitEpoch: UInt64) -> Void)?
    public let onStartVoice: () -> Void

    public init(
        store: LingerAppStore,
        roomId: String,
        room: RoomListItemDTO?,
        mentionableMembers: [ActorRefDTO],
        skills: [SkillManifestDTO],
        uploads: [ComposerUploadItem],
        replyTarget: MessageDTO?,
        retractedNotice: RetractedQuoteNoticeState? = nil,
        targetComputers: [TargetComputerOptionDTO] = [],
        selectedTargetComputerId: String? = nil,
        targetComputerProblem: TargetComputerProblem? = nil,
        targetComputerNoticeDismissed: Bool = false,
        isStreaming: Bool,
        draft: Binding<String>,
        onDraftChange: @escaping (String) -> Void,
        onClearReply: @escaping () -> Void,
        onDismissRetractedNotice: @escaping () -> Void = {},
        onOpenTargetComputerPicker: @escaping () -> Void = {},
        onDismissTargetComputerNotice: @escaping () -> Void = {},
        onRetryTargetComputer: @escaping () -> Void = {},
        onOpenAttach: @escaping () -> Void,
        onOpenSkillPicker: @escaping (String) -> Void,
        onCancelOrRemoveUpload: @escaping (String) -> Void,
        onRetryUpload: @escaping (String) -> Void,
        onSend: @escaping () -> Void,
        onStopGenerating: @escaping () -> Void,
        onStopTarget: ((_ runId: String?, _ expectedRequestId: String?, _ visitEpoch: UInt64) -> Void)? = nil,
        onStartVoice: @escaping () -> Void
    ) {
        self.store = store
        self.roomId = roomId
        self.room = room
        self.mentionableMembers = mentionableMembers
        self.skills = skills
        self.uploads = uploads
        self.replyTarget = replyTarget
        self.retractedNotice = retractedNotice
        self.targetComputers = targetComputers
        self.selectedTargetComputerId = selectedTargetComputerId
        self.targetComputerProblem = targetComputerProblem
        self.targetComputerNoticeDismissed = targetComputerNoticeDismissed
        self.isStreaming = isStreaming
        self._draft = draft
        self.onDraftChange = onDraftChange
        self.onClearReply = onClearReply
        self.onDismissRetractedNotice = onDismissRetractedNotice
        self.onOpenTargetComputerPicker = onOpenTargetComputerPicker
        self.onDismissTargetComputerNotice = onDismissTargetComputerNotice
        self.onRetryTargetComputer = onRetryTargetComputer
        self.onOpenAttach = onOpenAttach
        self.onOpenSkillPicker = onOpenSkillPicker
        self.onCancelOrRemoveUpload = onCancelOrRemoveUpload
        self.onRetryUpload = onRetryUpload
        self.onSend = onSend
        self.onStopGenerating = onStopGenerating
        self.onStopTarget = onStopTarget
        self.onStartVoice = onStartVoice
    }

    private var canSend: Bool {
        isComposerSendEnabled(draft: draft, uploads: uploads)
    }

    private var showTargetComputerSelector: Bool {
        TargetComputerGuard.shouldShowSelector(
            room: room,
            mentionableMembers: mentionableMembers,
            targetComputerId: selectedTargetComputerId,
            computers: targetComputers
        )
    }

    private var activeMentionQuery: AtMentionQuery? {
        MentionPickerLogic.findActiveMentionQuery(in: draft)
    }

    private var matchedMentions: [ActorRefDTO] {
        guard let q = activeMentionQuery else { return [] }
        return MentionPickerLogic.filterMembers(mentionableMembers, query: q.query)
    }

    private var activeSlashQuery: SlashSkillQuery? {
        SkillPickerLogic.findActiveSlashQuery(in: draft)
    }

    private var matchedSkills: [SkillManifestDTO] {
        guard let q = activeSlashQuery else { return [] }
        return SkillPickerLogic.filterSkills(skills, query: q.query)
    }

    private var matchedStopRetryState: RunStopRetryState? {
        guard let activeRun = store.activeStopTargetRun(forRoomId: roomId) else { return nil }
        let current = store.runStopRetryState
        return current.matchesRun(roomId: roomId, runId: activeRun.runId) ? current : nil
    }

    public var body: some View {
        VStack(spacing: 6) {
            if let stopState = matchedStopRetryState,
               stopState.phase == .stopping || stopState.phase == .retryRequired
            {
                runStopFeedbackStrip(stopState)
            }

            if let problem = targetComputerProblem, !targetComputerNoticeDismissed {
                TargetComputerNoticeBannerView(
                    problem: problem,
                    onSwitchComputer: onOpenTargetComputerPicker,
                    onKeepDraft: onDismissTargetComputerNotice,
                    onRetryComputer: onRetryTargetComputer
                )
            }

            if showTargetComputerSelector {
                HStack {
                    TargetComputerChipView(
                        selectedComputerId: selectedTargetComputerId,
                        computers: targetComputers,
                        problem: targetComputerProblem,
                        onTap: onOpenTargetComputerPicker
                    )
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
            }

            if let retractedNotice {
                retractedNoticeBanner(retractedNotice)
            }

            if let replyTarget {
                replyPreviewBanner(replyTarget)
            }

            if !uploads.isEmpty {
                AttachmentSourceLabel(
                    target: selectedTargetComputerId, computers: targetComputers, problem: targetComputerProblem,
                    ink: colors.inkMuted, onSwitch: onOpenTargetComputerPicker
                )
                .padding(.horizontal, 12)
            }
            ComposerUploadStripView(
                uploads: uploads,
                onCancelOrRemove: onCancelOrRemoveUpload,
                onRetry: onRetryUpload
            )

            if let mentionQ = activeMentionQuery, !matchedMentions.isEmpty {
                inlineMentionStrip(query: mentionQ, members: matchedMentions)
            } else if let slashQ = activeSlashQuery, !matchedSkills.isEmpty {
                inlineSkillStrip(query: slashQ, matches: matchedSkills)
            }

            HStack(alignment: .bottom, spacing: 3) {
                Button(action: onOpenAttach) {
                    TownIcon(.townPlus, size: 17, tint: colors.ink)
                        .frame(width: 40, height: 40)
                        .background(Circle().fill(colors.hubDetail))
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("chat_attach_a11y", language: language))

                TextField(
                    TownL10n.string("chat_composer_placeholder", language: language),
                    text: Binding(
                        get: { draft },
                        set: { next in
                            draft = next
                            onDraftChange(next)
                        }
                    ),
                    axis: .vertical
                )
                .lineLimit(1 ... 5)
                .font(.body)
                .foregroundStyle(colors.ink)
                .tint(.blue)
                .padding(.vertical, 8)
                .frame(minHeight: 44)
                .accessibilityIdentifier("chat.draft")

                primaryActionButton
            }
            .padding(4)
            .background(colors.hubPanel, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
        .background(colors.hubDetail)
    }

    private var primaryActionButton: some View {
        let activeRunId = store.activeStopTargetRun(forRoomId: roomId)?.runId
        let matchedState = matchedStopRetryState
        let stopPhase = matchedState?.phase ?? .idle
        let capturedRequestId = stopPhase == .retryRequired ? matchedState?.requestId : nil
        let capturedVisitEpoch = store.runStopVisitEpoch
        return Group {
            if isStreaming {
                if stopPhase == .stopping {
                    ProgressView()
                        .tint(colors.onPrimary)
                        .frame(width: 40, height: 40)
                        .background(Circle().fill(colors.danger.opacity(0.65)))
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                        .accessibilityLabel(TownL10n.string("run_stop_stopping_a11y", table: "StopRetry", language: language))
                } else {
                    Button {
                        if let onStopTarget {
                            onStopTarget(activeRunId, capturedRequestId, capturedVisitEpoch)
                        } else {
                            onStopGenerating()
                        }
                    } label: {
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(colors.onPrimary)
                            .frame(width: 13, height: 13)
                            .frame(width: 40, height: 40)
                            .background(Circle().fill(colors.danger))
                            .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(
                        stopPhase == .retryRequired
                            ? TownL10n.string("run_stop_retry_a11y", table: "StopRetry", language: language)
                            : TownL10n.string("ios_chat_stop_a11y", language: language)
                    )
                }
            } else if canSend {
                sendButton
            } else {
                Button(action: onStartVoice) {
                    TownIcon(.townWaveform, size: 18, tint: colors.ink)
                        .frame(width: 40, height: 40)
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("chat_voice_a11y", language: language))
            }
        }
    }

    private func runStopFeedbackStrip(_ stopState: RunStopRetryState) -> some View {
        let isRetry = stopState.phase == .retryRequired
        let capturedRunId = stopState.runId
        let capturedRequestId = stopState.requestId
        let capturedVisitEpoch = store.runStopVisitEpoch
        let labelKey: String = {
            if !isRetry { return "run_stop_stopping" }
            switch stopState.failureReason {
            case .offline:
                return "run_stop_offline_hint"
            case .timeout:
                return "run_stop_timeout_hint"
            default:
                return "run_stop_not_delivered"
            }
        }()
        return HStack(spacing: 8) {
            if !isRetry {
                ProgressView()
                    .controlSize(.mini)
                    .tint(colors.inkMuted)
            }
            Text(TownL10n.string(labelKey, table: "StopRetry", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(isRetry ? colors.danger : colors.inkSecondary)
                .lineLimit(2)
            Spacer(minLength: 4)
            if isRetry {
                Button {
                    if let onStopTarget {
                        onStopTarget(capturedRunId, capturedRequestId, capturedVisitEpoch)
                    } else {
                        onStopGenerating()
                    }
                } label: {
                    Text(TownL10n.string("run_stop_retry_action", table: "StopRetry", language: language))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.onPrimary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Capsule().fill(colors.danger))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(TownL10n.string("run_stop_retry_a11y", table: "StopRetry", language: language))
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(isRetry ? colors.dangerSoft : colors.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(isRetry ? colors.danger.opacity(0.35) : colors.borderHairline, lineWidth: 0.75)
                )
        )
        .padding(.horizontal, 12)
    }

    private var sendButton: some View {
        let offline = store.isEffectivelyOffline
        let canQueue = offline && store.canQueueOfflineMessage(in: room)
        let targetBlocked = targetComputerProblem != nil
        let disabled = targetBlocked || (offline && !canQueue)
        let queueTitle = store.hubText("queue")
        return Button {
            guard !targetBlocked else { return }
            if canQueue { queueGeneration = store.hubGeneration }
            else if !store.isEffectivelyOffline { onSend() }
        } label: {
            Group {
                if canQueue {
                    Image(systemName: "clock.arrow.circlepath").foregroundStyle(.white)
                } else {
                    TownIcon(.townSendUp, size: 17, tint: disabled ? colors.hubHint : .white)
                }
            }
            .frame(width: 40, height: 40)
            .background(Circle().fill(disabled ? colors.hubDetail : .blue))
            .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityIdentifier("chat.send")
        .accessibilityLabel(canQueue ? queueTitle : TownL10n.string("chat_send_a11y", language: language))
        .accessibilityHint(disabled ? TownL10n.string("ios_chat_offline_bar", language: language) : "")
        .confirmationDialog(queueTitle, isPresented: Binding(
            get: { queueGeneration != nil },
            set: { if !$0 { queueGeneration = nil } }
        ), titleVisibility: .visible) {
            Button(queueTitle) {
                guard queueGeneration == store.hubGeneration, store.canQueueOfflineMessage(in: room),
                      room?.id == roomId, canSend else { return }
                onSend()
            }
            Button(TownL10n.string("common_cancel", language: language), role: .cancel) {}
        } message: { Text(store.hubText("queueHint")) }
    }

    private func retractedNoticeBanner(_ notice: RetractedQuoteNoticeState) -> some View {
        HStack(spacing: 8) {
            Text(TownL10n.string(notice.kind.localizationKey, language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button(action: onDismissRetractedNotice) {
                TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                    .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(TownL10n.string("chat_retracted_notice_dismiss_a11y", language: language))
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(colors.attentionSurface)
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(colors.warn.opacity(0.35), lineWidth: 0.75)
                )
        )
        .padding(.horizontal, 12)
    }

    private func replyPreviewBanner(_ target: MessageDTO) -> some View {
        HStack(spacing: 8) {
            RoundedRectangle(cornerRadius: 2, style: .continuous)
                .fill(colors.info)
                .frame(width: 3, height: 28)
            VStack(alignment: .leading, spacing: 1) {
                Text(TownL10n.format("ios_chat_replying_to", language: language, target.author.displayName))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.inkSecondary)
                Text(MarkdownParser.stripMarkdownPreview(target.displayText))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Button(action: onClearReply) {
                TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
        .padding(.horizontal, 12)
    }

    private func inlineMentionStrip(query: AtMentionQuery, members: [ActorRefDTO]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(TownL10n.string("chat_actions_mention_inline_label", language: language))
                .font(TownTypography.eyebrow)
                .foregroundStyle(colors.inkMuted)
                .padding(.horizontal, 12)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(members.prefix(8)) { member in
                        Button {
                            let updated = MentionPickerLogic.insertMention(
                                into: draft,
                                displayName: member.displayName,
                                activeQuery: query
                            )
                            draft = updated
                            onDraftChange(updated)
                        } label: {
                            HStack(spacing: 6) {
                                TownAgentAvatarView(
                                    spec: store.avatarSpec(forActorId: member.id, fallbackSeed: member.displayName),
                                    size: 20
                                )
                                Text("@\(member.displayName)")
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.ink)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.5)
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
            }
        }
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
        .padding(.horizontal, 12)
    }

    private func inlineSkillStrip(query: SlashSkillQuery, matches: [SkillManifestDTO]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(TownL10n.string("room_admin_skill_picker_inline_label", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                if matches.count > 3 {
                    Button {
                        onOpenSkillPicker(query.query)
                    } label: {
                        Text(TownL10n.format("room_admin_skill_picker_browse", language: language, Int64(matches.count)))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkSecondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(matches.prefix(6)) { skill in
                        Button {
                            let updated = SkillPickerLogic.insertSkill(
                                into: draft,
                                skill: skill,
                                activeQuery: query
                            )
                            draft = updated
                            onDraftChange(updated)
                        } label: {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(SkillPickerLogic.formatSkillToken(skill))
                                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(colors.ink)
                                if !skill.description.isEmpty {
                                    Text(skill.description)
                                        .font(.system(size: 11))
                                        .foregroundStyle(colors.inkMuted)
                                        .lineLimit(1)
                                }
                            }
                            .frame(maxWidth: 200, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(colors.muted)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(colors.borderHairline, lineWidth: 0.5)
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 10)
            }
        }
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
        .padding(.horizontal, 12)
    }
}
