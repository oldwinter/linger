import { defineMessages } from "@/i18n/messages";

/** Labels and tooltips for Agent host computer tags and sidebar computer groups. */
export const agentComputerMessages = defineMessages("agentComputer", {
  thisComputer: "This computer",
  offline: "Offline",
  groupOther: "Other",
  hostTagLocalNamed: "{name} · This computer",
  hostTagTeammate: "{owner} · {name}",
  groupCollapseAria: "Collapse {name} ({count})",
  groupExpandAria: "Expand {name} ({count})",
  tooltipLocalOnline: "Runs on {name} (This computer · Online)",
  tooltipLocalOnlineRuntime:
    "Runs on {name} (This computer · Online · {runtime})",
  tooltipLocalOffline: "Runs on {name} (This computer · Offline)",
  tooltipLocalOfflineRuntime:
    "Runs on {name} (This computer · Offline · {runtime})",
  tooltipRemoteOnline: "Runs on {name} (Remote · Online)",
  tooltipRemoteOnlineRuntime: "Runs on {name} (Remote · Online · {runtime})",
  tooltipRemoteOffline: "Runs on {name} (Remote · Offline)",
  tooltipRemoteOfflineRuntime: "Runs on {name} (Remote · Offline · {runtime})",
  tooltipTeammateOnline: "Runs on {name} ({owner} · Online)",
  tooltipTeammateOnlineRuntime: "Runs on {name} ({owner} · Online · {runtime})",
  tooltipTeammateOffline: "Runs on {name} ({owner} · Offline)",
  tooltipTeammateOfflineRuntime:
    "Runs on {name} ({owner} · Offline · {runtime})",
});
