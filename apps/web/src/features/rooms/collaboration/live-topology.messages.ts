import { defineMessages } from "@/i18n/messages";

/**
 * Multi-Agent team.md Live Collaboration Topology View: overlays live Room
 * members (Human Sponsor and General Agents), live execution states, delegated
 * tasks, worktrees, and handoff/reporting edges onto team.md.
 */
export const liveTopologyMessages = defineMessages("collaborationTopology", {
  viewSwitcherLabel: "Collaboration view",
  tabProtocol: "Protocol",
  tabLiveTopology: "Live topology",
  canvasLabel: "Live multi-agent collaboration topology",
  statusWorking: "Working",
  statusWaiting: "Waiting",
  statusNeedsYou: "Needs you",
  statusIdle: "Idle",
  humanSponsor: "Human sponsor",
  coordinator: "Coordinator",
  roomAgent: "Room Agent",
  summaryWorking: "{count} working",
  summaryWaiting: "{count} waiting",
  summaryNeedsYou: "{count} needs you",
  summaryActiveTasks: {
    one: "{count} active task",
    other: "{count} active tasks",
  },
  summaryWorktrees: { one: "{count} worktree", other: "{count} worktrees" },
  legendLabel: "Topology legend",
  legendSponsor: "Sponsor",
  legendHandoff: "Handoff",
  legendReport: "Report",
  selectNodePrompt:
    "Select any Human or Agent node to inspect live status, delegated tasks, and worktrees.",
  openProfile: "Open Agent profile",
  roleHeading: "Role in team.md",
  noRoleDefined: "No specific role listed in team.md.",
  humanSponsorNote:
    "Human Sponsor overseeing decisions and approvals in this Room.",
  activeTasksHeading: "Delegated tasks",
  noActiveTasks: "No active delegated tasks assigned right now.",
  pendingDecisionsCount: {
    one: "{count} pending approval",
    other: "{count} pending approvals",
  },
  worktreeCountBadge: { one: "{count} worktree", other: "{count} worktrees" },
  taskCountBadge: { one: "{count} task", other: "{count} tasks" },
  waitReasonLabel: "Waiting: {reason}",
  taskStateOpen: "Open",
  taskStateInProgress: "In progress",
  taskStateWaiting: "Waiting",
  taskStateResolved: "Resolved",
  receivesFrom: "Receives from",
  sendsTo: "Sends to",
  none: "None",
  nodeAriaLabel: "{name} · {role} · {status}",
  telemetryLoading: "Loading live task & approval telemetry…",
  telemetryLoadError: "Live task or approval overlay could not be refreshed.",
  emptyTopology:
    "No members are listed in this Room's collaboration topology yet.",
  selectNeighborNode: "Inspect {name}",
  zoomControlsLabel: "Topology view controls",
  zoomOut: "Zoom out topology",
  zoomIn: "Zoom in topology",
  fitToWidth: "Fit",
  fitToWidthAria: "Fit topology to width",
  actualSizeAria: "Show topology at 100%",
  scrollOverflowHint: "Scroll horizontally for more",
  openExternalLink: "External link",
  openExternalLinkAria: "Open {label} in a new tab",
});
