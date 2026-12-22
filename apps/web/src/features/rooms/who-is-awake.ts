import { translate, type Translate } from "@/i18n/language";

import { roomActionsMessages as m } from "./room-actions.messages";

export type AwakeAgentFilter = "all" | "online" | "local" | "working";

export interface AwakeAgent {
  actorId: string;
  label: string;
  name: string;
  online: boolean;
  roomId?: string;
  /** Optional rich metadata populated by WhoIsAwakePage. */
  avatarKey?: string;
  description?: string;
  diagnosticDetail?: string;
  diagnosticInstanceKey?: string;
  diagnosticNotice?: boolean;
  local?: boolean;
  model?: string;
  skillsCount?: number;
  summary?: string;
  working?: boolean;
}

export function whoIsAwakePath(tenantId: string) {
  return `/t/${encodeURIComponent(tenantId)}/awake`;
}

export function arrangeAwakeAgents(agents: readonly AwakeAgent[]) {
  return [...agents].sort((left, right) => {
    if (Boolean(left.working) !== Boolean(right.working)) {
      return left.working ? -1 : 1;
    }
    if (left.online !== right.online) return left.online ? -1 : 1;
    const leftName = typeof left.name === "string" ? left.name : "";
    const rightName = typeof right.name === "string" ? right.name : "";
    return leftName.localeCompare(rightName);
  });
}

export function filterAwakeAgents(
  agents: readonly AwakeAgent[],
  filter: AwakeAgentFilter,
): AwakeAgent[] {
  switch (filter) {
    case "all":
      return [...agents];
    case "online":
      return agents.filter((agent) => agent.online);
    case "local":
      return agents.filter((agent) => Boolean(agent.local));
    case "working":
      return agents.filter((agent) => Boolean(agent.working));
  }
}

export function countAwakeFilters(
  agents: readonly AwakeAgent[],
): Record<AwakeAgentFilter, number> {
  return {
    all: agents.length,
    local: filterAwakeAgents(agents, "local").length,
    online: filterAwakeAgents(agents, "online").length,
    working: filterAwakeAgents(agents, "working").length,
  };
}

export function awakeSummary(
  agents: readonly AwakeAgent[],
  t: Translate = translate,
) {
  const online = agents.filter((agent) => agent.online).length;
  if (online === 0) return t(m.whoIsAwakeNone);
  return t(m.whoIsAwakeCount, { count: online });
}
