import { defineMessages } from "@/i18n/messages";

/**
 * Fork-owned Live Center subtitle, inline execution tooltip, and cross-agent
 * delegation messages (backed by `lingerx/live-center-layout.zh-CN.json`).
 */
export const liveCenterLayoutMessages = defineMessages(
  "liveCenterLayoutLingerx",
  {
    rowAction: "{action} {target}",
    subtitleRunningWithAgents: "{running} running now · {agents} active Agents",
    subtitleRunningOnly: "{running} running now",
    subtitleActiveAgents: {
      one: "{count} active Agent · nothing needs you",
      other: "{count} active Agents · nothing needs you",
    },
    subtitleNeedsYouAndRunning: "{needsYou} need you · {running} running now",
    subtitleNeedsYouWithAgents: {
      one: "Waiting for your input · {count} active Agent",
      other: "Waiting for your input · {count} active Agents",
    },
    subtitleNeedsYouQuiet: "Waiting for your input",
    subtitleNoLiveRunsWithAgents: {
      one: "{count} active Agent · no live runs",
      other: "{count} active Agents · no live runs",
    },
    subtitleNoLiveRuns: "No live runs right now",
    runningByAgentTooltip: "{agent} is running now",
    runningByAgentDurationTooltip: "{agent} is running · {duration}",
    awaitingApprovalByAgentTooltip: "{agent} is awaiting approval",
    delegatedExecutionTooltip: "Owned by {owner} · Executing Agent: {executor}",
  },
);
