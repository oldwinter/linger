import { defineMessages } from "@/i18n/messages";

/** The message composer, its pickers and notices, and the errors of sending. */
export const composerMessages = defineMessages("composer", {
  // The input itself.
  messageRoom: "Message Room",
  messageThisRoom: "Message this Room",
  messageGroup: "Message the group, @ to mention an Agent",
  noAgentMentioned:
    "No Agent is mentioned, so this message will not start one. Type @ to wake an Agent.",
  messagePeer: "Message {name}",
  sendMessage: "Send message",
  sendQueueMessage: "Queue message",
  sendSteerMessage: "Steer message",
  deliveryModeLabel: "Delivery mode",
  deliveryModeQueue: "Queue",
  deliveryModeQueueHeldTooltip:
    "{queueShortcut} to queue · release {modifier} to steer",
  deliveryModeQueueHint: "Queue after the current response finishes",
  deliveryModeQueueTooltip:
    "Queue after the current response ({queueShortcut} or Enter)",
  deliveryModeSteer: "Steer",
  deliveryModeSteerHint: "Send into the active response immediately (default)",
  deliveryModeSteerTooltip: "Enter to steer · {queueShortcut} to queue",
  deliveryModeSwitchToQueue: "Switch to Queue ({queueShortcut})",
  deliveryModeSwitchToSteer: "Switch back to Steer",
  queuedMessagesLabel: "Queued messages",
  queuedMessagesCount: {
    one: "{count} queued",
    other: "{count} queued",
  },
  queuedMessageSteerNow: "Steer",
  queuedMessageSteerNowHint: "Move this queued message into the active run now",
  queuedMessageCancel: "Cancel queued message",
  queuedMessageCancelHint:
    "Cancel this queued message before the Agent claims it",
  queuedMessageActionFailed: "Could not update queued message.",
  queuedMessageAlreadyClaimed: "Already claimed by the Agent.",
  queuedMessageNotRunning: "No active run to steer into; kept in queue.",
  lengthCount: "{count} / {limit}",
  historyPosition: "History {index}/{total}",
  messageTooLong: "Message must be {limit} characters or fewer.",
  messageNotSent: "Message could not be sent",
  listSeparator: ", ",

  // Document contexts, references and the reply context above the input.
  artifactContexts: "Artifact contexts",
  openContextVersion: "Open {filename} Version {version}",
  contextVersion: "Version {version} · {room}",
  removeContextVersion: "Remove {filename} Version {version}",
  removeContext: "Remove context",
  composerReferences: "Composer references",
  openProfile: "Open {name} profile",
  openDocument: "Open {name}",
  replyContext: "Selected reply context",
  removeFromReplyContext: "Remove {name} from reply context",
  removeReplyContext: "Remove reply context",
  quotedReply: "Quoted reply",
  removeQuoteOf: "Remove quote of {name}",
  removeQuote: "Remove quote",

  // Attachments.
  attachFile: "Attach file",
  chooseAttachments: "Choose message attachments",
  pendingAttachments: "Pending attachments",
  previewFile: "Preview {name}",
  removeFile: "Remove {name}",
  uploadingFile: "Uploading {name}",
  uploadingPercent: "Uploading {percent}%",
  retryUpload: "Retry upload {name}",
  downloadFile: "Download {name}",
  closeImagePreview: "Close image preview",
  fileError: "{name}: {error}",
  uploadFailed: "Upload failed.",
  attachmentTooLarge:
    "Attachments can be up to {limit}, and this file is {size}.",
  attachmentLimit: "Attach up to {limit} files at a time.",
  attachmentCleanupFailed: "Attachment cleanup failed.",
  attachmentCleanupFailedDetail: "Attachment cleanup failed: {detail}",
  dropFilesTitle: "Release to add to the current message",
  dropFilesLimit: "Up to 5 files",

  // The mention picker.
  mentionPicker: "Mention people or documents",
  mentionTabAll: "all",
  mentionTabPeople: "people",
  mentionTabDocs: "docs",
  noMatchingResults: "No matching results",
  noMatchingPeople: "No matching people",
  noMatchingDocuments: "No matching documents",
  agent: "Agent",
  person: "Person",
  doc: "Doc",
  everyoneOptionLabel: "@everyone",
  everyoneOptionDescription: {
    one: "Notify {count} Agent in this group",
    other: "Notify all {count} Agents in this group",
  },
  everyoneOptionDescriptionZero: "Notify everyone in this group",
  everyoneBadge: "All",
  mentionJoinsRoom: "Joins room",
  updatedRecently: "Updated recently",
  updatedToday: "Updated today {time}",
  updatedYesterday: "Updated yesterday {time}",
  updatedDaysAgo: "Updated {days}d ago {time}",
  updatedOn: "Updated {date} {time}",

  // The Skill picker & slash command menu.
  roomActions: "Room actions",
  skillsAndCommands: "Skills & commands",
  skillsAndCommandsLabel: "Skills and commands",
  recentSkills: "Recent",
  allSkillsHeading: "Skills",
  skillFilterAll: "All",
  skillFilterCustom: "Custom",
  skillFilterBuiltin: "Built-in",
  skillFilterLocal: "Local",
  skillSourceCustom: "Custom",
  skillSourceBuiltin: "Built-in",
  skillSourceLocal: "Local",
  skillSourceLocalWithRuntime: "Local · {runtime}",
  skillTargetAgent: "Runs on {name}",
  skillAutoMentionHint: "Inserts @{name} automatically",
  skillLocalInvokeHint: "Runs locally via {runtime} ({origin})",
  manageSkillsAction: "Manage Skills",
  slashSkillsCommand: "/skills",
  slashSkillsTitle: "Manage Skills",
  slashSkillsDescription:
    "Browse, upload, edit, bind, or scan local Computer Skills",
  slashSkillsHint: "Opens the Agent Skills drawer or Skills Hub",
  slashPickerKeyboardHint: "↑↓ navigate · Enter/Tab select · Esc close",
  commandHintSlashLabel: "Commands",
  commandHintSlashAria: "Insert / for commands",
  commandHintSlashTooltip: "Type / for commands ({commands})",
  commandHintMentionLabel: "Mention",
  commandHintMentionAria: "Insert @ to mention people or Docs",
  commandHintMentionTooltip: "Type @ to mention people, Agents, or Docs",
  skill: "Skill",
  skillToken: "Skill {token}",
  skillsFor: "Skills for {name}",
  skillsForAgent: "Skills for <agent>{name}</agent>",
  noMatchingSkills: "No matching skills for {name}",
  noMatchingSkillsInCategory: "No matching skills in this category",
  selectedSkillDescription: "Selected Skill description",
  selectSkill: "Select a Skill.",
  noDescription: "No description available.",

  // Documents and mentions that cannot be sent as written.
  documentFallbackName: "Document",
  documentBindingNotEstablished: "Document binding was not established.",
  documentCannotBeShared: "Document cannot be shared in this Room.",
  documentNotEligibleForRoom: "Document is not eligible for this Room.",
  documentShareFailed:
    "Document could not be shared in this Room. Check your access and try again.",
  documentLinkLoading: "Document link is still loading.",
  documentReferencesUnavailable:
    "Document references are unavailable in this conversation.",
  documentsOutsideRoomFailed:
    "Documents outside this Room could not be loaded.",
  referencesLoadingRetry: "Message references are still loading. Try again.",
  referencesLoadingReview:
    "Message references are still loading. Exit to review the draft.",
  unavailableMentionsRemove: {
    one: "{names} is not available in this Room. Remove the mention to send.",
    other:
      "{names} are not available in this Room. Remove the mentions to send.",
  },
  unavailableMentionsReview: {
    one: "{names} is not available in this Room. Exit to review the draft.",
    other: "{names} are not available in this Room. Exit to review the draft.",
  },

  // Thinking depth labels shown in tooltips and Agent runtime settings.
  effortOff: "Off",
  effortNone: "None",
  effortMinimal: "Minimal",
  effortLow: "Low",
  effortMedium: "Medium",
  effortHigh: "High",
  effortExtraHigh: "Extra",
  effortMaximum: "Maximum",
  effortUltra: "Ultra",
  effortPersistent: "Persistent",

  // Notices above the input.
  agentsUnavailable: "Your agents are unavailable",
  localAgentStatusUnavailable: "Can't check this Agent's status right now.",
  agentStatusUnavailable: "Can't load this Agent right now.",
  agentDeleted: "This Agent was deleted.",
  lastConfirmedAt: "Last confirmed at {time}",
  reconnectingLocalComputer: "Reconnecting to {computer}…",
  checkingLocalComputer: "Checking {computer}…",
  checkLocalRuntime: "This Agent can't reply right now.",
  dismissAgentAvatar: "Dismiss {name} avatar",

  // Delivery: what a Message that did not go through says.
  outboxRestoreFailed:
    "Couldn't restore unsent messages. Check browser storage, then reload.",
  outboxRestoreFailedDetail:
    "Couldn't restore unsent messages: {detail} Check browser storage, then reload.",
  outboxNormalizationFailed:
    "Some unsent messages couldn't be restored. Check browser storage, then retry.",
  outboxNormalizationFailedDetail:
    "Some unsent messages couldn't be restored: {detail} Check browser storage, then retry.",
  outboxCleanupFailed: "Sent, but not cleared from this browser. Retry.",
  outboxCleanupFailedDetail:
    "Sent, but not cleared from this browser: {detail} Retry.",
  outboxCancelFailed:
    "Canceled, but not cleared from this browser. Cancel again.",
  outboxCancelFailedDetail:
    "Canceled, but not cleared from this browser: {detail} Cancel again.",
  deliveryUnconfirmed: "It may have sent. Retry won't send it twice.",
  deliveryInterrupted: "Interrupted. Retry won't send it twice.",
  saveLocallyStorageFull: "Browser storage is full. Free some space and retry.",
  saveLocallyFailed:
    "This Message could not be saved locally. Check browser storage and retry.",
  saveLocallyFailedDetail: "This Message could not be saved locally: {detail}",

  // The microphone when the composer starts voice input.
  microphoneInUse: "Another voice input is using the microphone",
  microphoneHardwareRecording: "Hardware recording is using the microphone",
  microphoneOtherTab: "The microphone is active in another tab",

  // External channel rooms synced from outside Linger (e.g. iMessage, WeChat).
  channelViewOnlyTitle: "View only",
  channelViewOnlyDescription:
    "Messages are synced from {channel}. Continue this conversation in {channel}.",
  channelIMessage: "iMessage",
  channelWeChat: "WeChat",
  channelTelegram: "Telegram",
  channelDiscord: "Discord",

  // Context occupancy ring & breakdown popover in the composer.
  contextGaugeAriaExact:
    "Context occupancy: {percent}% ({used} of {window} tokens)",
  contextGaugeAriaUsedOnly: "Context usage: {used} tokens",
  contextGaugeAriaCompacted: "Context compacted, awaiting next turn",
  contextGaugeAriaUnavailable: "Context occupancy unavailable",
  contextHeadlineExact: "{used} / {window} tokens · {percent}%",
  contextHeadlineUsedOnly: "{used} tokens used",
  contextHeadlineCompacted: "Compacted · awaiting next turn",
  contextHeadlineUnavailableByor: "Context unavailable (BYOR)",
  contextHeadlineUnavailableEmpty: "No turn usage yet",
  contextHeadlineUnavailableStep: "Context occupancy unavailable",
  contextCompactsNear: "Auto-compacts near {threshold}",
  contextHardwareTelemetryLink: "Hardware telemetry →",
  contextChannelLocal: "Local",
  contextChannelSubscription: "Subscription",
  contextChannelApi: "API",
  contextBarAria: "Token context breakdown",
  contextSegmentCacheRead: "Cache read",
  contextSegmentUncachedInput: "Uncached input",
  contextSegmentCacheWrite: "Cache write",
  contextSegmentOutput: "Output",
  contextSegmentOutputWithReasoning: "Output + reasoning",
  contextMetricCacheHit: "Cache hit",
  contextMetricSessionTotal: "Session total",
  contextMetricCompactions: "Compactions",
  contextMetricTier: "Context tier",
  contextSessionTokensValue: "{tokens} tok",
  contextTierFull: "Full",
  contextTierCompact: "Compact",
  contextTierMinimal: "Minimal",
  contextUnavailableDetailByor:
    "External BYOR runtimes do not report live token occupancy to LingerX.",
  contextUnavailableDetailEmpty:
    "Send a message to measure context window occupancy for this session.",
  contextUnavailableDetailStep:
    "Single-step context occupancy was unavailable for the latest turn. Session totals below remain accurate; occupancy refreshes on the next turn.",
  contextStaleDetail:
    "This session was compacted or reset. Occupancy updates after the next turn.",
  contextLiveUpdating: "Live · mid-turn",
  contextKvCacheHit: "KV {percent}%",
  contextKvWarningEvicted: "Local KV prefix cache evicted",
  contextKvWarningDegraded: "Local KV prefix cache degraded",
  contextKvWarningWithHit: "{label} ({percent}% hit)",
  contextEstimatedSourcesTitle: "Estimated Context Sources",
  contextEstimatedBadge: "Estimated",
  contextEstimatedTooltip:
    "Pre-send byte/token estimate (UTF-8 bytes / 4) across mounted context sources. Kept separate from exact provider billing counts.",
  contextEstimatedBarAria: "Estimated context source breakdown",
  contextEstimatedTotalValue: "~{tokens} tok",
  contextEstimatedSourceSystem: "System",
  contextEstimatedSourceMemory: "Memory",
  contextEstimatedSourceSkills: "Skills",
  contextEstimatedSourceMcpTools: "MCP Tools",
  contextEstimatedSourceHistoryInbox: "History & Inbox",
  contextEstimatedFootnote:
    "Pre-send byte estimate only; exact provider billing counts stay separate above.",
});
