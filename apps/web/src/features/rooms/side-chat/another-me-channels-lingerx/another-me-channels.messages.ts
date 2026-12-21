import { defineMessages } from "@/i18n/messages";

/**
 * Fork-only copy for unified Another Me channel side chats, 9-channel brand
 * labels, calm status cues, history folding, and channel chat breadcrumbs.
 */
export const anotherMeChannelsMessages = defineMessages("anotherMeChannels", {
  // 9-provider channel names
  channelWeChat: "WeChat",
  channelIMessage: "iMessage",
  channelTelegram: "Telegram",
  channelDiscord: "Discord",
  channelFeishu: "Feishu",
  channelSlack: "Slack",
  channelDingTalk: "DingTalk",
  channelMatrix: "Matrix",
  channelMattermost: "Mattermost",

  // Another Me '+' action menu & card context menu
  addMenuLabel: "New Side Chat or external channel for {name}",
  newSideChat: "New Side Chat",
  newSideChatDescription: "Start a separate parallel thread",
  connectExternalChannel: "Connect external channel…",
  connectExternalChannelDescription:
    "WeChat, iMessage, Telegram, Feishu and more",

  // Unified Another Me tree toggle & list a11y
  anotherMeSubItemsToggleExpand:
    "Expand Side Chats and channels for {name} ({count})",
  anotherMeSubItemsToggleCollapse:
    "Collapse Side Chats and channels for {name}",
  anotherMeSubItemsListAria: "Side Chats and channels for {name}",

  // Disconnected historical channels fold
  historyChannelsLabel: {
    one: "Past channel ({count})",
    other: "Past channels ({count})",
  },
  historyChannelsExpand: "Show past channels ({count})",
  historyChannelsCollapse: "Hide past channels",

  // Calm status labels & plain-language tooltips
  statusConnected: "Connected",
  statusStarting: "Connecting…",
  statusAirgapPaused: "Paused in Offline Mode",
  statusWaitingPairing: "Waiting to finish pairing",
  statusPairingExpired: "Pairing code expired",
  statusPairingLocked: "Pairing paused after failed attempts",
  statusCooldown: "Temporarily slowed down",
  statusAuthExpired: "Sign-in expired",
  statusConflict: "Signed in elsewhere",
  statusError: "Connection issue",
  statusDisconnectedHistory: "Disconnected · history only",
  statusSignedOut: "Signed out of Messages",
  statusNeedsSetup: "Setup needed",

  // Sidebar tooltip hints (zero jargon / zero error codes)
  tooltipAirgapPaused: "Paused while Offline Mode is on",
  tooltipWaitingPairing: "Waiting to finish pairing in Channel settings",
  tooltipPairingExpired:
    "Pairing code expired — open Channel settings to continue",
  tooltipPairingLocked:
    "Too many failed attempts — start a new pairing in Channel settings",
  tooltipCooldown: "Temporarily slowed down — will resume automatically",
  tooltipAuthExpired: "Sign-in expired — reconnect in Channel settings",
  tooltipConflict: "Signed in elsewhere — check Channel settings",
  tooltipError: "Connection issue — check Channel settings",
  tooltipDisconnectedHistory: "Disconnected · history only",
  tooltipSignedOut: "Messages is signed out on this Mac",
  tooltipNeedsSetup: "Finish setup in Channel settings",

  // Channel row context menu (safe guardrails only)
  channelActionsAria: "More actions for {name}",
  markAsRead: "Mark as read",
  copyConversationLink: "Copy conversation link",
  copiedLinkToast: "Conversation link copied",
  copyLinkFailedToast: "Could not copy link",
  openChannelSettings: "Channel settings",
  openChannelSettingsDescription:
    "Pause, reconnect, or disconnect this channel",

  // Channel chat header breadcrumb & banner
  backToMainChat: "Back to {name}",
  channelSettingsButton: "Channel settings",
  manageChannelAction: "Manage channel",
  fixChannelAction: "Open Channel settings",
  bannerAirgapTitle: "Paused in Offline Mode",
  bannerAirgapDescription:
    "Offline Mode is on, so {channel} sync is paused. Turn off Offline Mode to resume.",
  bannerAuthExpiredTitle: "{channel} sign-in expired",
  bannerAuthExpiredDescription:
    "Reconnect in Channel settings to keep syncing messages from {channel}.",
  bannerConflictTitle: "{channel} signed in elsewhere",
  bannerConflictDescription:
    "Another login took over this {channel} connection. Check Channel settings to reconnect.",
  bannerPairingTitle: "Finish {channel} pairing",
  bannerPairingDescription:
    "{channel} is waiting to complete pairing. Open Channel settings to finish setup.",
  bannerCooldownTitle: "{channel} temporarily paused",
  bannerCooldownDescription:
    "{channel} is temporarily slowed down and will resume syncing automatically.",
  bannerErrorTitle: "{channel} connection issue",
  bannerErrorDescription:
    "We could not keep {channel} connected. Open Channel settings to check or reconnect.",
  bannerDisconnectedTitle: "{channel} disconnected",
  bannerDisconnectedDescription:
    "{channel} is paused or disconnected. You can still read past messages here.",

  // Settings > Channels back-link & Global Search
  viewConversation: "View chat",
  searchChannelSubtitle: "Another Me external channel",
});
