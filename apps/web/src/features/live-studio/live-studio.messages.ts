import { defineMessages } from "@/i18n/messages";

/** Live Studio seven-state micro-office and overnight timelapse export strings. */
export const liveStudioMessages = defineMessages("liveStudio", {
  pageTitle: "Live Studio",
  pageSubtitle:
    "Live micro-office radar and 10-second overnight timelapse for your Agent team.",
  refreshSnapshot: "Refresh studio",
  refreshingSnapshot: "Refreshing…",
  tabFloor: "Micro-office",

  // Lighting & quota cooldown
  lightingDayLabel: "Daylight studio",
  lightingEveningLabel: "Evening studio",
  lightingNightLabel: "Late-night studio",
  lightingNightQuotaLabel: "Quota cooldown · Night light",
  quotaCountdownLabel: "Next quota window in {countdown}",
  quotaReadySoon: "Resuming shortly",

  // Summary pills
  activeCountLabel: "{count} working",
  needsYouCountLabel: "{count} needs you",
  lookAroundCountLabel: "{count} patrolling",
  errorCountLabel: "{count} error",
  doneCountLabel: "{count} done",
  handoffArcCountLabel: "{count} active handoffs",
  laneModeSmart: "Smart Active",
  laneModeXray: "X-Ray All Lanes",
  laneModeHidden: "Hidden",
  laneToggleAria: "Handoff lanes: {count}, mode {mode}. Click to switch view",
  handoffRoleOut: "Out",
  handoffRoleIn: "In",
  handoffRoleBoth: "Both",
  handoffFlightPillRoute: "{from} → {to}",
  handoffFlightOpenRoom: "Open Room",
  handoffKindLive: "Live handoff",
  handoffKindProtocol: "Protocol link",
  handoffJustNow: "Just now",
  handoffMinutesAgo: "{count}m ago",
  handoffHoursAgo: "{count}h ago",
  studioOverflowBadge: "+{count} more",
  studioOverflowAria: "{count} more Agents in studio roster below",
  studioRosterAria: "All studio Agents",

  // 7 unified states
  stateIdle: "Idle",
  stateWorking: "Working",
  stateLookAround: "Look Around",
  stateNeedsYou: "Needs you",
  stateError: "Error",
  stateWaitingQuota: "Waiting quota",
  stateDone: "Done",
  stateUnknown: "Unknown status",

  // Desk states & easter eggs
  deskCardAria: "{name}, {state}",
  deskContextOccupancyAria: "Context {percent}% full",
  deskContextOccupancyWithWindowAria: "Context {percent}% of {window} tokens",
  deskIdleHover: "{role} · Standing by",
  deskIdleNoRole: "Standing by",
  needsYouSignLabel: "Needs you",
  needsYouClickHint: "Click to review in place",
  errorStreakBadge: "Streak {count}",
  errorSmokeAria: "Repeated errors detected on monitor",
  compactingBadge: "Compacting context",
  robotVacuumAria: "Robot vacuum compacting desk context",
  paperPlaneArcAria: "Handoff from {from} to {to}",
  lookAroundPatrolLabel: "Patrolling scope",
  doneCalmLabel: "Completed",
  quotaDeskReset: "Resets in {countdown}",

  // Empty & unavailable states
  unavailableTitle: "Live Studio feed is not ready yet",
  unavailableBody:
    "This server has not enabled the Live Studio snapshot endpoint yet. Your Rooms and Agents continue running normally.",
  emptyAgentsTitle: "Studio desks are quiet",
  emptyAgentsBody:
    "No Agents are registered in this workspace yet. Add an Agent in any Room to see their desk appear here.",
  goToRooms: "Open Rooms",
  loadErrorTitle: "Could not load Live Studio",
  retryLoad: "Retry",

  // In-place approval & inspector drawer
  drawerClose: "Close panel",
  drawerNeedsYouTitle: "Quick review",
  drawerErrorTitle: "Agent error context",
  drawerAgentTitle: "Agent workstation",
  drawerLoadingDecision: "Loading pending review…",
  drawerNoMatchingDecision:
    "This item has already been handled or lives directly inside the Room.",
  drawerRiskStandard: "Standard check",
  drawerRiskHigh: "High risk · Review in Room",
  drawerHighRiskNotice:
    "High-risk changes, code diffs, scripts, and external sends require inspecting the full context in the Room before approving.",
  drawerApprove: "Approve",
  drawerApproving: "Approving…",
  drawerDecline: "Decline",
  drawerDeclining: "Declining…",
  drawerOpenRoom: "Open in Room",
  drawerOpenRoomDiff: "Review full diff in Room",
  drawerOpenWorkItem: "Open Work Item",
  drawerDecisionRoomLabel: "Room: {room}",
  drawerDiffLines: "+{added} / -{removed} lines",
  drawerErrorStreakDetail:
    "Consecutive error streak: {count}. Open the Room to inspect tool logs and resume.",
  drawerDecisionFailed: "Could not submit decision. Please try again.",
  drawerDecisionResolved: "Decision saved. {name} is resuming.",

  // Morning overnight banner
  morningBannerTitle: "While you slept · {hours}h {mins}m active",
  morningBannerCta: "Replay 10s timelapse",
  morningBannerDismiss: "Dismiss banner",

  // Timelapse studio
  timelapseHeading: "10-Second Overnight Timelapse",
  timelapseSubtitle:
    "20x replay of overnight Agent handoffs, sweeps, and milestones rendered locally in your browser.",
  timelapsePrivacyCheckbox: "Hide repo and client names (recommended)",
  timelapsePrivacyConfirmBody:
    "Showing unredacted labels may expose repository, Room, or client names in exported videos and GIFs.",
  timelapsePrivacyConfirmShow: "Show full labels",
  timelapsePrivacyConfirmKeep: "Keep hidden",
  timelapseAspectLabel: "Aspect ratio",
  timelapseAspectLandscape: "16:9 Landscape",
  timelapseAspectPortrait: "9:16 Vertical",
  timelapsePlay: "Play replay",
  timelapsePause: "Pause replay",
  timelapseReplay: "Replay",
  timelapseSoundOn: "Mute soundscape",
  timelapseSoundOff: "Enable soundscape",
  timelapseScrubAria: "Timelapse playback position",
  timelapseCanvasAria: "Overnight timelapse studio replay canvas",

  // Timelapse metrics (non-zero only)
  metricCompletedItems: "{count} tasks done",
  metricMergedPrs: "{count} PRs merged",
  metricLookAroundSweeps: "{count} sweeps",
  metricLocalSavings: "${amount} local saved",
  metricQuotaWaits: "{count} quota pauses",
  metricTokensProcessed: "{tokens} tokens processed",
  summaryActiveDurationLabel: "Active duration",
  summaryActiveDurationValue: "{hours}h {mins}m",
  summaryTokensProcessedLabel: "Tokens processed",
  summaryLocalSavingsLabel: "Local savings",

  // Timelapse empty state & sample preview
  timelapseEmptyTitle: "Quiet night in the studio",
  timelapseEmptyBody:
    "No overnight Agent runs were recorded in the last window. Schedule an Automation or preview a sample layout.",
  timelapsePreviewSample: "Preview sample layout",
  timelapseExitSample: "Close sample preview",
  timelapseSampleNotice: "Sample layout preview · Not live workspace data",
  timelapseConfigureRoutine: "Configure an Automation",

  // Export controls
  exportGif: "Export 10s GIF",
  exportVideo: "Export 10s Video",
  exportCancel: "Cancel export",
  exportProgress: "Rendering {percent}%",
  exportStageFrames: "Rendering storyboard frames · {percent}%",
  exportStagePalette: "Optimizing adaptive palette · {percent}%",
  exportGifSilentNote: "Exported GIF is silent",
  exportSuccessGif: "Saved lingerx-overnight-timelapse.gif",
  exportSuccessVideo: "Saved lingerx-overnight-timelapse.webm",
  exportVideoUnsupported:
    "WebM recording is unavailable in this browser. Export 10s GIF works everywhere.",
  exportFailed: "Export could not finish. Please try again.",

  // Canvas rendered labels (passed into canvas paint)
  canvasTitleNight: "While you slept",
  canvasActiveWindow: "{hours}h {mins}m active",
  canvasDawnTitle: "Morning handoff ready",
  canvasBrandMark: "LingerX",
  canvasRedactedBadge: "Redacted",
  canvasIdleReplayNote: "Team standing by overnight",

  // Localized sample preview fixture copy
  sampleArchitectName: "Architect",
  sampleReviewerName: "Reviewer",
  sampleBuilderName: "Builder",
  sampleInspectorName: "Inspector",
  sampleRunnerName: "Runner",
  sampleLookAroundLabel: "Scanned main workspace for regressions",
  sampleLookAroundRedacted: "Completed read-only Look Around sweep",
  sampleHandoffLabel: "Handed off build checklist to Reviewer",
  sampleHandoffRedacted: "Handed off task packet to teammate",
  sampleWorkingLabel: "Verified unit checks and patch integrity",
  sampleWorkingRedacted: "Verified test suite and patch checks",
  sampleNeedsYouLabel: "Requested review on release checklist",
  sampleNeedsYouRedacted: "Waiting for quick review confirmation",
  sampleErrorLabel: "Retried flaky CI build step three times",
  sampleErrorRedacted: "Detected repeated task retry alerts",
  sampleCompactingLabel: "Compacted session context window",
  sampleCompactingRedacted: "Compacted workspace context cleanly",
  sampleQuotaLabel: "Paused briefly for provider quota window",
  sampleQuotaRedacted: "Waited in night-light quota cooldown",
  sampleDoneLabel: "Finished overnight checks cleanly",
  sampleDoneRedacted: "Completed overnight verification pass",

  // Supervisor Whip interactive nudge
  whipModePickUp: "Pick up whip",
  whipModePutDown: "Put down whip",
  whipModePickUpAria:
    "Pick up supervisor whip to nudge Agents by clicking desks",
  whipModePutDownAria:
    "Put down supervisor whip and return to normal inspect mode",
  whipModeHint: "Click any desk to crack · Esc to put down",
  whipSoundOnAria: "Mute whip crack sound",
  whipSoundOffAria: "Unmute whip crack sound",
  whipDeskQuickLabel: "Crack whip",
  whipDeskQuickAria: "Crack whip on {name} to nudge them faster",
  whipDeskQuickCooldownAria:
    "Crack whip on {name} for visual boost (next real nudge in {seconds}s)",
  whipDeskCardWhipAria: "{name}, {state}. Click to crack whip and nudge",
  whipCrackStamp: "CRACK!",
  whipOverdriveBadge: "Turbo",
  whipOverdriveComboBadge: "Turbo ×{count}",
  whipCooldownTag: "{seconds}s cooldown",
  whipBadgeSending: "Nudging…",
  whipBadgeSteered: "Steer sent",
  whipBadgeWoken: "Woken up",
  whipBadgeRecovered: "Recovery nudged",
  whipBadgeVisualOnly: "Visual boost",
  whipBubbleBoosted: "On it! Kicking into high gear ⚡",
  whipBubbleWake: "Wide awake! Back on it ⚡",
  whipBubbleRecover: "Copy that — inspecting and recovering! 🔧",
  whipBubbleCombo2: "Typing as fast as I can! 💨",
  whipBubbleOverdrive: "Overdrive ×{count}! Shipping soon 🔥",
  whipBubbleNeedsYou: "Waiting on your approval — hit approve first! 😅",
  whipBubbleQuota: "Quota cooling down — sprinting the second it lifts! ⏳",
  whipBubbleNoRoom: "Visual boost on (no active Room to message) ⚡",
  whipBubbleSendFailed: "Could not send nudge — visual boost active ⚡",
  whipPromptSteer:
    "Please pick up the pace on the current task—focus on the critical path, verify thoroughly, and deliver promptly.",
  whipPromptWake:
    "Please check open follow-ups and continue pushing the next step forward.",
  whipPromptRecover:
    "Please inspect the recent error, recover or propose a concrete workaround, and continue.",
});
