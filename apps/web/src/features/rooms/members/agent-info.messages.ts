import { defineMessages } from "@/i18n/messages";

/** The Agent info panel, its edit dialogs, and a Human's profile panel. */
export const agentInfoMessages = defineMessages("agentInfo", {
  // The panel's tabs and the identity header.
  settingsTabs: "Agent settings",
  tabDetails: "Details",
  tabTasks: "Tasks",
  tabRoutines: "Automations",
  tabLookAround: "Look Around",
  tabConnectors: "Connectors",
  tabSkills: "Skills",
  tabMemory: "Memory",
  routinesNeedRoom: "Open this Agent from a Room to see its automations there.",
  editAvatar: "Edit avatar",
  agentName: "Agent name",
  editName: "Edit name {name}",

  // The status line and the avatar's status popover.
  online: "Online",
  tasksInProgress: {
    one: "{count} task in progress",
    other: "{count} tasks in progress",
  },
  openStatus: "Open {name} status",
  openProfile: "Open {name} profile",
  viewActivity: "View activity",

  // Instructions.
  instructions: "Instructions",
  agentInstructions: "Agent instructions",
  editInstructions: "Edit instructions",
  instructionsContent: "Instructions content",
  instructionsUnset:
    "Instructions haven't been set yet. They'll be written from the first conversation.",
  showMore: "Show more",
  showLess: "Show less",
  builtInSummaryAnotherMe:
    "Your private delegate across Rooms — helps organize work, coordinate with other Agents, and asks for your approval before acting outside policy.",
  builtInSummaryResearch:
    "Gathers primary-source evidence from Rooms, Documents, and authorized tools, separating confirmed facts from open questions.",
  builtInSummaryReview:
    "Reviews code changes read-only for correctness, security, and maintainability, reporting concrete findings by severity.",
  viewSystemInstructions: "View system instructions",
  hideSystemInstructions: "Hide system instructions",
  neverRedlinesHeading: "Never boundaries",
  permanentRulesHeading: "Saved permanent rules",

  // Where the Agent runs.
  runtimeConfiguration: "Runtime configuration",
  runsOn: "Runs on",
  runsOnLocal: "Local · {computer}",
  runsOnLocalOnline: "Local · {computer} · Online",
  runsOnLocalOffline: "Local · {computer} · Offline",
  localComputer: "Local Computer",
  modelAndRuntime: "Model & Runtime",
  runtimeAndContext: "Runtime & Context",
  runtimeContextOccupancyValue: "{used} / {window} tokens",
  runtimeContextTokensOnly: "{used} tokens used",
  runtimeContextNoRoomData: "No active Room context yet",
  runtimeContextCacheHit: "Cache {percent}%",
  runtimeContextKvWarning: "KV degraded",
  runtimeRecentRunsTitle: "Last 10 runs",
  runtimeRecentRunsSummary: "{runs} runs · {tokens} tok",
  runtimeNoRecentRuns: "No runs recorded in the last 30 days.",
  runtimeRecentRunsSparklineAria: "Token usage across the last {count} runs",
  mountedCapabilitiesTitle: "Mounted capabilities",
  capabilitySkillsCount: "Skills ({count})",
  capabilityMcpCount: "MCP Servers ({count})",
  capabilityAppsCount: "Connected Apps ({count})",
  capabilityMemoryActive: "Memory",
  privacyAirlockTitle: "Privacy Airlock",
  privacyAirlockRequests: {
    one: "{count} request",
    other: "{count} requests",
  },
  privacyAirlockAria: "Privacy Airlock request disposition breakdown",
  airlockAllowed: "Allowed",
  airlockMasked: "Masked",
  airlockBlocked: "Blocked",
  modelWithEffort: "{model} · {effort}",
  runtimeDetails: "Runtime details",
  runtimeStatus: "<term>Status:</term> <value>{status}</value>",
  runtimeVersion: "<term>Version:</term> <value>{version}</value>",
  runtimeBusy: "Runtime settings can't change while this Agent is working.",
  skillsAndCapabilities: "Skills & capabilities",
  skillsAndCapabilitiesHint: "View built-in defaults and toggle custom skills",
  localMirrorAndRecovery: "Local files & Time Machine",
  localMirrorAndRecoveryHint:
    "Browse mirrored SOUL/MEMORY files and restore past snapshots",
  agentActions: "Agent actions",
  exportAgent: "Export Agent…",
  profileUnavailable: "Agent profile is unavailable.",

  // The avatar editor and the profile dialog.
  chooseAvatar: "Choose avatar",
  avatars: "Avatars",
  avatarOption: "Avatar {number}",
  uploadImage: "Upload image",
  avatarImageFile: "Avatar image file",
  avatarBackgroundColor: "Avatar background color",
  avatarUnusable: "This image could not be used. Try a JPEG, PNG, or WebP.",
  editProfile: "Edit profile",
  editAgentName: "Edit agent name",
  avatarSaveFailed: "The avatar could not be saved. Try again.",

  // The Agent's activity list in the side panel.
  activityHistory: "Agent activity history",
  recentActivity: "Recent activity in this conversation",
  viewAgentActivity: "View {name} activity: {prompt}",
  noRecentActivity: "No recent activity",
  activityPages: "Activity pages",
  previous: "Previous",
  next: "Next",

  // A Human's profile panel.
  profileLabel: "{name} profile",
  closeProfile: "Close profile",
  noPublicHandle: "No public handle",
  member: "Member",
  handleMember: "{handle} · Member",
  human: "Human",
  agent: "Agent",
  noDescription: "No description",
  role: "Role",
  joined: "Joined",
  createdAgents: "Created Agents",
  noCreatedAgents: "No created Agents.",
});
