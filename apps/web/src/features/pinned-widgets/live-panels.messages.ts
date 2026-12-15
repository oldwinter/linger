import { defineMessages } from "@/i18n/messages";

/**
 * Copy for persistent Live Panels & Interactive Pages (T09):
 * 4 built-in templates, natural-language generation, per-block Panel Reply,
 * auto-freshness Automation binding, safe declarative action buttons with
 * approval guardrails, and Public Garden snapshot / live-refresh sharing.
 */
export const livePanelsMessages = defineMessages("livePanels", {
  // Feature titles & navigation
  sectionTitle: "Live Panels",
  sectionSubtitle:
    "Persistent micro-apps and interactive pages that stay docked, refresh automatically, and can be revised block by block.",
  newPanelAction: "New Live Panel",
  createFirstPanel: "Create a Live Panel",
  openAllPanels: "All panels",
  emptyDockedTitle: "No Live Panels docked here",
  emptyDockedDescription:
    "Pin a daily to-do list, habit tracker, morning briefing, or quick actions bar right here.",
  quickTemplatesHeading: "Quick start templates",

  // 4 high-consistency templates + custom
  templateDailyTodo: "Daily To-Do List",
  templateDailyTodoDesc:
    "Add, check off, and remove tasks directly while syncing with assistant Work Items.",
  templateHabitTracker: "Habit & Goal Tracker",
  templateHabitTrackerDesc:
    "One-tap daily check-ins, continuous streaks, progress bars, and 7-day cadence.",
  templateBriefingDashboard: "Morning Briefing & Metrics",
  templateBriefingDashboardDesc:
    "Multi-source KPIs, interactive SVG charts, filter pills, and tabbed views.",
  templateQuickActions: "Quick Actions Bar",
  templateQuickActionsDesc:
    "Turn frequent prompts, Automations, or verified Skills into safe one-click buttons.",
  templateCustom: "Custom from prompt",
  templateCustomDesc:
    "Describe the micro-app you want in one sentence and generate a structured Live Panel.",

  // Creator dialog
  creatorTitle: "Create a Live Panel",
  creatorDescription:
    "Start from a consistent template or describe your panel in one sentence. Every panel stays script-free and persists across restarts.",
  creatorTemplateLabel: "Choose a template",
  creatorTitleLabel: "Panel title (optional)",
  creatorTitlePlaceholder: "Leave blank to use a smart title",
  creatorPromptLabel: "Describe what you want (optional)",
  creatorPromptPlaceholder:
    "e.g. Track my daily workout streak, water intake, and 7-day reading minutes",
  creatorPlacementLabel: "Persistent docking",
  creatorDockHome: "Home Action Center",
  creatorDockSidebar: "Right Sidebar Live Panels tab",
  creatorDockDesktop: "Standalone floating window",
  creatorAutomationLabel: "Auto-refresh Automation (optional)",
  creatorAutomationNone: "Manual refresh only",
  creatorSubmit: "Create panel",
  creatorSubmitting: "Creating…",
  creatorErrorGeneric: "Could not create Live Panel. Try again.",

  // Panel header, docking, freshness & automation binding
  livePanelBadge: "Live Panel",
  dockHomeToggle: "Home",
  dockSidebarToggle: "Sidebar",
  floatPanelToggle: "Float",
  unfloatPanelToggle: "Unfloat",
  dockHomeAria: "Dock panel in Home Action Center",
  dockSidebarAria: "Dock panel in Right Sidebar Live Panels tab",
  floatPanelAria: "Open panel as standalone floating window",
  refreshNow: "Refresh",
  refreshing: "Refreshing…",
  freshnessUpdated: "Fresh {time}",
  freshnessNever: "Not refreshed yet",
  freshnessFailed: "Refresh failed",
  automationLabel: "Auto-refresh",
  automationBoundPrefix: "Auto: {name}",
  automationUnbound: "Bind Automation…",
  automationNoneOption: "No bound Automation",
  shareAction: "Share",
  deleteAction: "Remove",
  confirmDeleteAction: "Confirm remove",
  savingState: "Saving…",
  savedState: "Saved",
  allTabsFilter: "All",
  allTagsFilter: "All",
  filterLabel: "Filter blocks",

  // Todo list block
  todoAddPlaceholder: "Add a task…",
  todoAddButton: "Add",
  todoEmpty: "All clear. Add a task below.",
  todoDeleteAria: "Delete task {text}",
  todoSyncWorkItem: "Sync to Work Items",
  todoSyncedBadge: "Synced",
  todoSyncing: "Syncing…",
  todoProgress: "{done} / {total} done",
  todoPriorityHigh: "High",
  todoPriorityMedium: "Medium",
  todoPriorityLow: "Low",

  // Habit tracker block
  habitCheckIn: "+1 check-in",
  habitDoneToday: "Done today",
  habitStreak: "{days}d streak",
  habitBestStreak: "Best {days}d",
  habitProgress: "{current} / {target} {unit}",
  habitAddPlaceholder: "Add a habit or goal…",
  habitAddTargetPlaceholder: "Target",
  habitAddUnitPlaceholder: "Unit",
  habitDefaultUnitSessions: "sessions",
  habitDefaultUnitTimes: "times",
  habitAddButton: "Add habit",
  habitEmpty: "No habits tracked yet.",

  // Chart block
  chartModeLine: "Line",
  chartModeBar: "Bar",
  chartModeArea: "Area",
  chartModeTable: "Table",
  chartEmpty: "No data points yet.",
  chartValueColumn: "Value",
  chartLabelColumn: "Point",
  chartCategoryColumn: "Category",
  chartNoteColumn: "Note",

  // Action bar block & approval guardrail
  actionSafetyReadOnly: "Read-only",
  actionSafetyApproval: "Needs approval",
  actionRun: "Run",
  actionRunning: "Running…",
  actionStatusSucceeded: "Ran",
  actionStatusFailed: "Failed",
  actionStatusPendingApproval: "Awaiting approval",
  actionAddToggle: "Add button",
  actionAddCancel: "Cancel",
  actionLabelInput: "Button label",
  actionLabelPlaceholder: "e.g. Run daily digest",
  actionKindLabel: "Action type",
  actionKindRefresh: "Refresh panel data (Read-only)",
  actionKindRoutine: "Run Automation",
  actionKindSkill: "Run verified Skill (Requires approval)",
  actionKindPrompt: "Room prompt action (Requires approval)",
  actionRoutineSelect: "Target Automation",
  actionSkillSelect: "Verified Skill",
  actionRoomSelect: "Target Room",
  actionPromptPlaceholder: "Prompt to send when approved…",
  actionSaveButton: "Save button",
  actionEmpty: "No quick actions configured yet.",
  approvalGuardrailTitle: "Approval required before running",
  approvalGuardrailHint:
    "This action can change state or notify a Room. Review the target before approving.",
  approvalTargetLabel: "Target",
  approvalPreviewLabel: "Preview",
  approvalApproveRun: "Approve & run",
  approvalDecline: "Decline",

  // Per-block Panel Reply
  replyButton: "Reply / Revise",
  replyCloseAria: "Close block reply",
  replyHeader: "Reply to “{title}”",
  replyPlaceholder:
    "Ask about this block or revise only this block (e.g. switch to bar chart, which day was highest?)",
  replyModeAuto: "Auto",
  replyModeRevise: "Revise block",
  replyModeAnswer: "Ask data",
  replySubmit: "Send",
  replySubmitting: "Applying…",
  replyQuickBarChart: "Switch to bar chart",
  replyQuickLineChart: "Switch to line chart",
  replyQuickAreaChart: "Switch to area chart",
  replyQuickTable: "Switch to table",
  replyQuickPeak: "Which point was highest?",
  replyQuickClearDone: "Clear completed tasks",
  replyQuickSummarize: "Summarize this block",
  replyModeRevisedBadge: "Revised",
  replyModeAnsweredBadge: "Answer",
  replySourceLocalModel: "Local model",
  replySourceStructured: "Data engine",
  replyPreservedNote:
    "Only this block is updated; sibling blocks and history stay intact.",

  // Share dialog & Public Garden
  shareDialogTitle: "Share Live Panel",
  shareDialogDescription:
    "Publish a read-only static snapshot with zero private credentials or source IDs exposed.",
  shareTitleLabel: "Public title",
  shareDescLabel: "Summary (optional)",
  shareDescPlaceholder: "Short note for viewers of this page",
  shareAllowTeamLive:
    "Allow signed-in members of this Space to switch to Live Refresh",
  shareAllowTeamLiveHint:
    "Anonymous visitors always see the frozen static snapshot only.",
  sharePublishCompanion: "Also publish static page to Companion Public Garden",
  sharePublishCompanionAirgap:
    "Flight Mode is enabled. Cloud Public Garden publishing is paused; you can still create a local snapshot link or download an offline static bundle.",
  shareLocalOnlyBundle: "Download offline static bundle (ZIP)",
  shareCreateButton: "Create snapshot link",
  shareCreating: "Publishing…",
  shareCopyLink: "Copy link",
  shareCopied: "Copied",
  shareOpenLink: "Open page",
  shareOpenCompanion: "Open Public Garden",
  shareActiveHeading: "Active share links",
  shareNoActive: "No active share links yet.",
  shareRevoke: "Revoke",
  shareRevoking: "Revoking…",
  shareTeamLiveEnabled: "Team live refresh enabled",
  shareSnapshotOnly: "Static snapshot only",
  shareSecretBlockedTitle: "Publishing blocked by secret scanner",
  shareSecretBlockedBody:
    "Remove sensitive values before sharing this panel publicly.",
  shareBundleDownloaded: "Downloaded static bundle ({count} files).",

  // Floating window host
  floatingWindowAria: "Floating Live Panel",
  floatingWindowClose: "Close floating window",
  floatingWindowOpenWall: "Open in Library",

  // Sidebar tab
  sidebarTabTitle: "Live Panels",
  sidebarTabEmpty: "No Live Panels yet",
  sidebarTabEmptyDesc:
    "Create a persistent to-do list, habit tracker, morning briefing, or quick actions bar right in your sidebar.",
  sidebarFilterDocked: "Docked here",
  sidebarFilterAll: "All panels",

  // Public shared Live Panel page (/s/panel/:token)
  sharedBadgeSnapshot: "Read-only Public Snapshot",
  sharedBadgeLive: "Live Team View",
  sharedHintSnapshot:
    "Zero private source credentials exposed. Safe declarative page.",
  sharedHintLive:
    "Showing live updates from your Space. Actions remain disabled on shared views.",
  sharedModeSnapshot: "Keep snapshot",
  sharedModeLive: "Allow live refresh",
  sharedRefreshLive: "Refresh now",
  sharedPublishedAt: "Published {time}",
  sharedLastRefreshed: "Last refreshed {time}",
  sharedLoading: "Loading shared Live Panel…",
  sharedUnavailableTitle: "Shared Live Panel unavailable",
  sharedUnavailableBody:
    "This link may have been revoked, expired, or mistyped.",
  sharedThemeLight: "Light",
  sharedThemeDark: "Dark",

  // Errors
  errorConflict:
    "This panel was updated in another window. Reloaded the latest state.",
  errorAirgapBlocked:
    "Blocked by Flight Mode. Disable Flight Mode to publish to cloud Public Garden.",
  errorGeneric: "Could not complete that Live Panel update. Try again.",
});
