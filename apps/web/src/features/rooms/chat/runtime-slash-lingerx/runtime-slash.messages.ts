import { defineMessages } from "@/i18n/messages";

/**
 * User-facing copy for the layered `/` slash command menu, Everyday/Engineering
 * dual-mode labels, and Layer 2/3 guidance notices.
 *
 * Copy discipline: zero developer jargon (no git/worktree/project/daemon/ACP/
 * JSON-RPC/Stop Hook/TUI/stdin).
 */
export const runtimeSlashMessages = defineMessages("runtimeSlashLingerx", {
  // Section headers.
  sectionEngineModes: "Engine modes",
  sectionRoomActions: "Room actions",
  sectionSessionShortcuts: "Session shortcuts",

  // Monochrome badges.
  badgeQuotaHeavy: "Quota heavy",
  badgePaidPlan: "Paid plan",

  // Everyday-visible Layer 1 Engine modes.
  cmdGoalTitle: "Goal mode",
  cmdGoalDescription: "Keep working until the goal is verified done",
  cmdGoalHint: "Describe your final goal and acceptance criteria",

  cmdPlanTitle: "Plan first",
  cmdPlanDescription: "Explore first and draft a reviewable plan",
  cmdPlanHint: "Describe what to plan",

  cmdCompactTitle: "Compact context",
  cmdCompactDescription: "Summarize history to free context space",
  cmdCompactHint: "Optional focus to keep & continue",

  cmdBrowserTitle: "Browser assistant",
  cmdBrowserDescription: "Use a browser assistant for web checks",
  cmdBrowserHint: "URL or web task to check",

  // Engineering-only Layer 1 Engine modes.
  cmdGrillMeTitle: "Clarify by questions",
  cmdGrillMeDescription: "Interview you step by step to lock down requirements",
  cmdGrillMeHint: "Topic to clarify with questions",

  cmdScheduleTitle: "Session timer",
  cmdScheduleDescription:
    "Set a timer or reminder within this active chat (use Automations for long-term schedules)",
  cmdScheduleHint: "When and what to check in this chat",

  cmdSwarmTitle: "Parallel helpers",
  cmdSwarmDescription:
    "Split a task across parallel helpers and combine their results",
  cmdSwarmHint: "Task to split across parallel helpers",

  cmdTeamworkTitle: "Team workflow",
  cmdTeamworkDescription:
    "Coordinate a large multi-step effort with dedicated specialists",
  cmdTeamworkHint: "Large multi-step effort",

  cmdBoostTitle: "Deep reasoning",
  cmdBoostDescription:
    "Run deeper multi-pass analysis and verification on hard problems",
  cmdBoostHint: "Hard problem needing deep multi-pass reasoning",

  cmdLearnTitle: "Capture lesson",
  cmdLearnDescription:
    "Save a correction or reusable preference for future tasks",
  cmdLearnHint: "Optional correction or lesson to capture",

  cmdRunWorkflowTitle: "Run workflow",
  cmdRunWorkflowDescription:
    "Orchestrate a multi-step automated workflow in this session",
  cmdRunWorkflowHint: "Multi-step workflow to script and run",

  cmdAgyCustomizationsTitle: "Customizations guide",
  cmdAgyCustomizationsDescription:
    "Explain or configure custom skills, rules, and extensions",
  cmdAgyCustomizationsHint: "Optional customization question",

  cmdAntigravityGuideTitle: "Antigravity guide",
  cmdAntigravityGuideDescription:
    "Answer questions about Antigravity features, plans, and models",
  cmdAntigravityGuideHint: "Optional Antigravity usage question",

  // Dynamic workspace/plugin commands discovered at runtime.
  dynamicCommandFallbackDescription: "Run the /{name} assistant command",
  dynamicCommandFallbackHint: "Optional details for /{name}",

  // Layer 2 cross-runtime Session shortcuts.
  cmdContextTitle: "Context window",
  cmdContextDescription:
    "Inspect how much conversation context is currently in use",
  cmdContextHint: "Opens the context gauge",

  cmdModelTitle: "Switch model",
  cmdModelDescription: "Change the active AI model for this conversation",
  cmdModelHint: "Opens model settings",

  cmdEffortTitle: "Thinking effort",
  cmdEffortDescription:
    "Adjust how deeply the assistant reasons before replying",
  cmdEffortHint: "Opens model and thinking effort controls",

  cmdUsageTitle: "Usage & context",
  cmdUsageDescription: "View session token usage and context breakdown",
  cmdUsageHint: "Opens the usage and context panel",

  cmdClearTitle: "Start fresh chat",
  cmdClearDescription:
    "Open a clean conversation while keeping earlier messages saved",
  cmdClearHint: "Asks for confirmation before opening a fresh chat",

  cmdNewTitle: "New conversation",
  cmdNewDescription: "Open a fresh conversation alongside the current room",
  cmdNewHint: "Asks for confirmation before opening a fresh chat",

  cmdDiffTitle: "Turn changes",
  cmdDiffDescription: "Inspect file changes from the latest turn",
  cmdDiffHint: "Opens the latest turn diff drawer when available",

  // Detail inspector helpers.
  detailPrefixInsertHint: "Press Enter or Tab to insert prefix",
  detailActionRunHint: "Press Enter or Tab to run",
  detailUsageLabel: "Hint",

  // Layer 2 fresh chat confirmation & action feedback.
  confirmFreshChatTitle: "Start a fresh conversation?",
  confirmFreshChatBody:
    "Your earlier messages stay saved here, and you will switch to a clean conversation.",
  confirmFreshChatAction: "Start fresh",
  confirmFreshChatCancel: "Cancel",
  freshChatUnavailable:
    "Starting a fresh conversation is not available in this room.",
  freshChatFailed: "Could not start a fresh conversation right now.",

  compactStarted: "Compacting conversation context...",
  compactDone: "Conversation context compacted.",
  compactNothing: "Context is already compact — nothing to summarize.",
  compactBusy: "Wait for the current reply to finish before compacting.",
  compactUnavailable:
    "Context compaction is not available for this assistant right now.",
  compactFailed: "Could not compact conversation context right now.",

  modelSwitcherUnavailable:
    "Model switching is available in direct assistant chats you manage.",
  contextPanelUnavailable:
    "Context details will appear once this conversation has session usage.",
  diffUnavailable: "No turn diff is available in this room yet.",

  // Layer 3 gentle guidance notices (CLI-only commands intercepted cleanly).
  layer3Voice:
    "/{command} is not needed here — use the microphone button in the composer to start voice input.",
  layer3Settings:
    "/{command} is managed in Settings — open Settings from the sidebar to adjust appearance and preferences.",
  layer3Window:
    "/{command} is only for command-line sessions — use your app window or browser tab controls instead.",
  layer3Session:
    "/{command} is built into LingerX side chats and conversation history in the room header and sidebar.",
  layer3Integrations:
    "/{command} is configured in LingerX Settings under Skills, Agents, and Permissions.",
  layer3UsageQuota:
    "/{command} can be viewed inside LingerX — open the context gauge or Settings › Models to inspect usage.",
  layer3Help:
    "/{command} is not a chat command here — type / to browse available commands or open Settings › About.",
  layer3OpenSettingsAction: "Open Settings",

  // Active Goal Status Bar and two-tier cancellation copy.
  goalStatusActive: "Goal in progress",
  goalStatusWrappingUp: "Wrapping up…",
  goalStatusCompleted: "Goal completed",
  goalStatusCancelled: "Goal stopped",
  goalStopAction: "Stop goal",
  goalStopAriaLabel: "Stop active goal",
  goalForceStopAction: "Force stop",
  goalForceStopAriaLabel: "Force stop active goal",
  goalDismissAriaLabel: "Dismiss goal status",
  goalElapsedAriaLabel: "Elapsed time: {duration}",
  goalSoftCancelInstruction:
    "Please wrap up and stop the current goal gracefully.",
  goalSoftCancelFailed:
    "Could not ask the assistant to stop right now. You can try again or force stop.",
  goalForceStopFailed:
    "Could not force stop the active goal right now. Please try again.",
  goalErrorDismissAriaLabel: "Dismiss goal error",
});
