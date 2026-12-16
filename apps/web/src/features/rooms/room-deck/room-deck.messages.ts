import { defineMessages } from "@/i18n/messages";

/** Shared messages for the Room Deck family: Surprise me, Catch up, and Who is awake. */
export const roomDeckMessages = defineMessages("roomDeck", {
  // Style & sound controls
  styleGroupLabel: "Stage style",
  styleIndexDeck: "Index Deck",
  styleOrbitalDial: "Orbital Dial",
  styleSplitFlap: "Split-Flap",
  soundOn: "Sound on",
  soundOff: "Sound muted",
  soundToggleLabel: "Toggle mechanical sound effects",

  // Cross-page navigation switcher
  switcherLabel: "Discovery views",
  switcherCatchUp: "Catch up",
  switcherSurprise: "Surprise me",
  switcherAwake: "Who is awake",

  // Time-of-day greetings for Surprise me
  greetingMorning: "Morning wander — pick a Room to start the day.",
  greetingAfternoon: "Afternoon break — let serendipity pick a Room.",
  greetingEvening: "Evening stroll — see what your Rooms have been up to.",
  greetingLateNight: "Quiet hours — revisit a calm Room or an awake Agent.",

  // Catch up subtitle
  catchUpDescription:
    "Walk through unread chats one card at a time and clear as you go.",

  // Room types & statuses
  kindGroup: "Group Room",
  kindDirect: "Agent Chat",
  kindDirectHuman: "Direct Chat",
  kindChannelWeChat: "WeChat",
  kindChannelIMessage: "iMessage",
  kindChannelTelegram: "Telegram",
  kindChannelDiscord: "Discord",
  kindChannelExternal: "External Channel",
  badgePinned: "Pinned",
  badgeWaitingApproval: "Waiting for approval",
  badgeWorking: "Working",
  badgeFailed: "Last run failed",
  badgeOnline: "Online",
  badgeUnread: {
    one: "{count} unread",
    other: "{count} unread",
  },
  badgeMentions: {
    one: "{count} mention",
    other: "{count} mentions",
  },
  badgeQuiet: "Quiet",
  badgeCleared: "Marked read",

  // Deterministic reasons
  reasonMentions: {
    one: "{count} unread mention waiting for you",
    other: "{count} unread mentions waiting for you",
  },
  reasonWaitingApproval: "An Agent is waiting on your approval here",
  reasonWorking: "Active work is running in this Room right now",
  reasonFailed: "A recent run failed here and may need a look",
  reasonUnread: {
    one: "{count} new message since you last checked",
    other: "{count} new messages since you last checked",
  },
  reasonRevisit: {
    one: "Quiet for {count} day · {messages} messages in history",
    other: "Quiet for {count} days · {messages} messages in history",
  },
  reasonAwakeAgent: "Online now and ready for a quick chat",
  reasonPinned: "One of your pinned focus Rooms",
  reasonActiveToday: "Recent activity within the last 24 hours",
  reasonFreshRoom: "A fresh space ready for its next conversation",
  reasonSerendipity: {
    one: "{count} message in this Room",
    other: "{count} messages in this Room",
  },
  noMessagesYet: "No messages yet — open this Room to start the conversation.",
  messageDepth: {
    one: "{count} message",
    other: "{count} messages",
  },
  memberCount: {
    one: "{count} member",
    other: "{count} members",
  },

  // Quick Peek drawer
  quickPeekOpen: "Peek context",
  quickPeekClose: "Hide context",
  quickPeekLoading: "Loading recent messages…",
  quickPeekFailed: "Could not load recent context.",
  quickPeekEmpty: "No messages in this Room yet.",
  quickPeekHeading: "Recent messages",
  quickPeekDocs: {
    one: "{count} doc",
    other: "{count} docs",
  },
  quickPeekRoutines: {
    one: "{count} automation",
    other: "{count} automations",
  },
  quickPeekPins: {
    one: "{count} pin",
    other: "{count} pins",
  },

  // Surprise modes & controls
  modeGroupLabel: "Stroll mode",
  modeAll: "Serendipity",
  modeActive: "Fresh & Active",
  modeRevisit: "Dust Off",
  modeAgents: "Awake Agents",
  modePinned: "Pinned",
  modeEmptyTitle: "No Rooms match this mode",
  modeEmptyBody:
    "Try switching back to Serendipity or relaxing your Room filters.",
  modeEmptyReset: "Switch to Serendipity",
  filterExcludeChannels: "Hide channels",
  filterExcludeAnotherMe: "Hide Another Me",
  singleRoomNote: "Only one Room matches right now — no spin needed.",
  skipTodayAction: "Skip today",
  skippedTodayToast: "Skipped {title} for today",
  skippedTodayReset: {
    one: "{count} skipped today · Reset",
    other: "{count} skipped today · Reset",
  },
  spinFastForwardHint: "Press Space or click the card to land immediately.",
  trailLabel: "Recent trail",
  emptyCreateRoom: "Create Room",
  emptyBrowseAwake: "See who is awake",
  orbitalLegend: "Dial key",
  orbitalReady: "Ready to spin",
  orbitalCandidateCount: {
    one: "{count} room in orbit",
    other: "{count} rooms in orbit",
  },
  flapModeTag: "MODE",
  flapQueueTag: "QUEUE",
  flapAwakeTag: "ROSTER",
  flapRoomCount: {
    one: "{count} Room",
    other: "{count} Rooms",
  },

  // Catch up controls & Inbox Zero
  sortPriority: "Priority",
  sortOriginal: "Original order",
  sortGroupLabel: "Queue order",
  scopeAll: "All",
  scopeMentions: "Mentions",
  scopeDirect: "Direct",
  scopeGroups: "Groups",
  scopeGroupLabel: "Filter unread queue",
  scopeEmptyTitle: "Nothing left in this filter",
  scopeEmptyBody: "Every unread chat in this slice is already clear.",
  scopeReset: "Show all unread",
  markReadAndNext: "Mark read & next",
  markReadUnavailable: "Open the Room to clear this unread count.",
  markReadFailed: "Could not mark {title} as read.",
  markReadSuccess: "Marked {title} as read",
  skipForNow: "Skip",
  undoAction: "Undo",
  snoozeAction: "Snooze",
  snoozeHour: "Snooze 1 hour",
  snoozeMorning: "Until tomorrow morning",
  snoozedToast: "Snoozed {title}",
  pinAction: "Pin",
  unpinAction: "Unpin",
  pinnedToast: "Pinned {title}",
  unpinnedToast: "Unpinned {title}",
  pinFailed: "Could not update pin state.",
  markAllReadAction: "Mark all read",
  markAllReadConfirmTitle: "Mark all unread Rooms as read?",
  markAllReadConfirmBody: {
    one: "This will clear unread counts for {count} Room.",
    other: "This will clear unread counts for {count} Rooms.",
  },
  markAllReadConfirmButton: "Mark all read",
  markAllReadDone: {
    one: "Marked {count} Room as read",
    other: "Marked {count} Rooms as read",
  },
  markAllReadFailed: {
    one: "Could not mark {count} Room as read. Try again.",
    other: "Could not mark {count} Rooms as read. Try again.",
  },
  markAllReadPartial:
    "{read} marked read, {failed} failed. Failed Rooms stay in your queue.",
  queueRemaining: {
    one: "{count} left",
    other: "{count} left",
  },
  inboxZeroSubtitle:
    "Every unread conversation is accounted for. Take a breath or wander into a Room.",
  inboxZeroClearedStat: {
    one: "{count} marked read",
    other: "{count} marked read",
  },
  inboxZeroOpenedStat: {
    one: "{count} opened",
    other: "{count} opened",
  },
  inboxZeroSnoozedStat: {
    one: "{count} snoozed",
    other: "{count} snoozed",
  },
  inboxZeroGoSurprise: "Wander in Surprise me",
  worldRadioBreakLink: "Take a 5-min World Radio break",
  inboxZeroShowList: "Review walked chats ({count})",
  inboxZeroHideList: "Hide walked chats",

  // Who is awake filters & metadata
  awakeFilterLabel: "Filter Agents",
  awakeFilterAll: "All",
  awakeFilterOnline: "Online only",
  awakeFilterLocal: "Local computer",
  awakeFilterWorking: "Working",
  awakeLocalBadge: "Local",
  awakeCloudBadge: "Cloud",
  awakeSkillsCount: {
    one: "{count} skill",
    other: "{count} skills",
  },
  awakeEmptyFilterTitle: "No Agents match this filter",
  awakeEmptyFilterReset: "Show all Agents",
  awakeNoRoomYet: "No direct Room yet",
  awakeConstellationOnline: "{online} of {total} awake",

  // Keyboard shortcut legend
  shortcutSpin: "Spin / Land",
  shortcutOpen: "Open",
  shortcutPeek: "Peek",
  shortcutMarkRead: "Mark read",
  shortcutNext: "Skip",
  shortcutPrev: "Prev",
  shortcutSnooze: "Snooze",
  shortcutPin: "Pin",
  shortcutSkipToday: "Skip today",
  shortcutUndo: "Undo",
  shortcutSound: "Sound",
  shortcutBack: "Back",
});
