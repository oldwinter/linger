import type { components } from "@linger/wire-contracts/teamhub-public/types";
import type {
  TeamHubActorRef,
  TeamHubRoomBackgroundTask,
  TeamHubRunStatus,
  TeamHubTeamMdDocument,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { type Translate, translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { normalizeNeedsYouInbox } from "../action-center/normalize-needs-you-inbox";
import { teamEdges, type Relationship } from "../task-sidebar/team-graph";
import { liveTopologyMessages as m } from "./live-topology.messages";

export type NeedsYouInboxSnapshot =
  components["schemas"]["NeedsYouInboxResponse"];

export type LiveTopologyNodeState =
  | "needs_you"
  | "working"
  | "waiting"
  | "idle";

export type LiveTopologyEdgeKind = "sponsor" | Relationship;

export interface LiveTopologyExternalLink {
  kind: string;
  label: string;
  url: string;
}

export interface LiveTopologyTaskSummary {
  id: string;
  title: string;
  state: "open" | "in_progress" | "waiting" | "resolved";
  executionStatus?: NonNullable<TeamHubWorkItem["task_execution"]>["status"];
  waitReason?: string;
  worktrees: string[];
  externalUrl?: string;
  externalLinks?: LiveTopologyExternalLink[];
}

/**
 * Reports whether a Work Item should count as live workload on the topology
 * graph. Managed delegated Tasks only remain active while running, awaiting
 * approval, or explicitly waiting; idle/failed/canceled managed Tasks do not
 * mark their Agent busy.
 */
export function isLiveTopologyWorkItemActive(item: TeamHubWorkItem): boolean {
  if (item.archived_at || item.state === "resolved") return false;
  if (item.task_execution) {
    return (
      item.task_execution.status === "running" ||
      item.task_execution.status === "waiting_for_approval" ||
      item.state === "waiting"
    );
  }
  return true;
}

/** Reports whether a topology task summary represents actively executing work. */
export function isLiveTopologyTaskWorking(
  task: LiveTopologyTaskSummary,
): boolean {
  if (task.executionStatus !== undefined) {
    return task.executionStatus === "running";
  }
  return task.state === "in_progress";
}

/** Reports whether a topology task summary is waiting on an external dependency or approval. */
export function isLiveTopologyTaskWaiting(
  task: LiveTopologyTaskSummary,
): boolean {
  return (
    task.state === "waiting" || task.executionStatus === "waiting_for_approval"
  );
}

/** Accepts only explicit http(s) URLs so untrusted schemes cannot render as links. */
export function isSafeExternalHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  const trimmed = url.trim();
  if (!/^https?:\/\/[^/\s]\S*$/iu.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export interface LiveTopologyNode {
  actorId: string;
  name: string;
  kind: "human" | "agent";
  roleLabel: string;
  roleDescription?: string;
  isCoordinator: boolean;
  inTeamMd: boolean;
  state: LiveTopologyNodeState;
  activeTaskCount: number;
  worktreeCount: number;
  needsYouCount: number;
  tasks: LiveTopologyTaskSummary[];
  x: number;
  y: number;
  column: number;
}

export interface LiveTopologyEdge {
  id: string;
  from: string;
  to: string;
  kind: LiveTopologyEdgeKind;
  active: boolean;
}

export interface LiveTopologyPath extends LiveTopologyEdge {
  d: string;
  arrow: string;
}

export interface LiveTopologySummary {
  workingCount: number;
  waitingCount: number;
  needsYouCount: number;
  idleCount: number;
  totalActiveTasks: number;
  totalWorktrees: number;
}

export interface LiveTopologyGraph {
  nodes: LiveTopologyNode[];
  edges: LiveTopologyEdge[];
  paths: LiveTopologyPath[];
  summary: LiveTopologySummary;
  width: number;
  height: number;
  nodeWidth: number;
  nodeHeight: number;
}

export interface LiveTopologyInput {
  document: TeamHubTeamMdDocument;
  actors: readonly TeamHubActorRef[];
  runStatuses: readonly TeamHubRunStatus[];
  backgroundTasks: readonly TeamHubRoomBackgroundTask[];
  workItems: readonly TeamHubWorkItem[];
  needsYou?: NeedsYouInboxSnapshot;
  roomId: string;
  width: number;
  t?: Translate;
}

export const liveTopologyStateLabels: Record<
  LiveTopologyNodeState,
  Message<string>
> = {
  needs_you: m.statusNeedsYou,
  working: m.statusWorking,
  waiting: m.statusWaiting,
  idle: m.statusIdle,
};

const NODE_WIDTH = 128;
const NODE_HEIGHT = 76;
const COLUMN_GAP = 48;
const ROW_GAP = 22;
const PAD_X = 20;
const PAD_Y = 20;

/**
 * Builds a responsive layered SVG/HTML topology model by combining team.md
 * roles and handoff/reporting edges with live Room members, active Runs,
 * delegated Work Items/worktrees, and Needs You pending approvals.
 */
export function buildLiveTopologyGraph({
  document,
  actors,
  runStatuses,
  backgroundTasks,
  workItems,
  needsYou,
  roomId,
  width,
  t = translate,
}: LiveTopologyInput): LiveTopologyGraph {
  const actorById = new Map(actors.map((actor) => [actor.id, actor]));
  const members = Array.isArray(document.members) ? document.members : [];
  const coordinatorId = document.orchestrator.actor_id;
  const teamMdEdges = teamEdges(document);

  // Collect per-actor telemetry from live runs, tasks, work items, and inbox.
  const workingRunActors = new Set<string>();
  const queuedRunActors = new Set<string>();
  for (const run of runStatuses) {
    if (run.status !== "active" || run.replied) continue;
    if (run.queued) {
      queuedRunActors.add(run.agent.id);
    } else {
      workingRunActors.add(run.agent.id);
    }
  }

  const needsYouCountByActor = new Map<string, number>();
  const bumpNeedsYou = (actorId: string | undefined) => {
    if (!actorId) return;
    needsYouCountByActor.set(
      actorId,
      (needsYouCountByActor.get(actorId) ?? 0) + 1,
    );
  };

  if (needsYou) {
    const normalizedNeedsYou = normalizeNeedsYouInbox(needsYou);
    for (const decision of normalizedNeedsYou.decisions) {
      if (decision.room_id !== roomId && decision.parent_room_id !== roomId) {
        continue;
      }
      if (decision.card?.status !== "pending") continue;
      bumpNeedsYou(decision.card.requester?.id);
      bumpNeedsYou(decision.card.decision_owner?.id);
    }
    for (const entry of normalizedNeedsYou.waiting_work_items) {
      const item = entry.work_item;
      if (!item) continue;
      if (item.origin_room_id !== roomId && item.work_room_id !== roomId) {
        continue;
      }
      const assignees = Array.isArray(item.assignees) ? item.assignees : [];
      for (const assignment of assignees) {
        bumpNeedsYou(assignment?.actor?.id);
      }
    }
    for (const terminal of normalizedNeedsYou.herdr_terminals) {
      if (terminal.room_id === roomId) {
        bumpNeedsYou(coordinatorId);
      }
    }
  }

  const tasksByActor = new Map<string, LiveTopologyTaskSummary[]>();
  const worktreesByActor = new Map<string, Set<string>>();
  const seenWorkItemIds = new Set<string>();

  const attachTask = (actorId: string, summary: LiveTopologyTaskSummary) => {
    const existing = tasksByActor.get(actorId) ?? [];
    if (existing.some((item) => item.id === summary.id)) return;
    existing.push(summary);
    tasksByActor.set(actorId, existing);
    if (summary.worktrees.length > 0) {
      const set = worktreesByActor.get(actorId) ?? new Set<string>();
      for (const wt of summary.worktrees) set.add(wt);
      worktreesByActor.set(actorId, set);
    }
  };

  for (const item of workItems) {
    if (!isLiveTopologyWorkItemActive(item)) continue;
    seenWorkItemIds.add(item.id);
    const worktrees: string[] = [];
    let externalUrl: string | undefined;
    const externalLinks: LiveTopologyExternalLink[] = [];
    const seenLinkUrls = new Set<string>();
    for (const link of Array.isArray(item.external_links)
      ? item.external_links
      : []) {
      if (link.kind === "worktree") {
        worktrees.push(link.label || link.ref || "worktree");
      }
      if (isSafeExternalHttpUrl(link.url)) {
        const normalizedUrl = link.url.trim();
        if (!externalUrl) {
          externalUrl = normalizedUrl;
        }
        if (!seenLinkUrls.has(normalizedUrl)) {
          seenLinkUrls.add(normalizedUrl);
          externalLinks.push({
            kind: link.kind,
            label: link.label?.trim() || link.ref?.trim() || normalizedUrl,
            url: normalizedUrl,
          });
        }
      }
    }
    const summary: LiveTopologyTaskSummary = {
      id: item.id,
      title: item.title,
      state: item.state,
      ...(item.task_execution
        ? { executionStatus: item.task_execution.status }
        : {}),
      waitReason: item.wait_reason,
      worktrees,
      externalUrl,
      ...(externalLinks.length > 0 ? { externalLinks } : {}),
    };
    const assignees = Array.isArray(item.assignees) ? item.assignees : [];
    const assigneeIds = assignees
      .map((assignment) => assignment?.actor?.id)
      .filter((id): id is string => Boolean(id));
    const targets = assigneeIds.length > 0 ? assigneeIds : [coordinatorId];
    for (const targetId of targets) {
      attachTask(targetId, summary);
    }
  }

  // Overlay room-level background tasks not already represented by work items.
  // TeamHub's background-tasks endpoint only lists running or approval-waiting Tasks.
  for (const bg of backgroundTasks) {
    if (seenWorkItemIds.has(bg.id)) continue;
    attachTask(coordinatorId, {
      id: bg.id,
      title: bg.title,
      state: "in_progress",
      executionStatus: "running",
      worktrees: [],
    });
  }

  const resolveState = (
    actorId: string,
    kind: "human" | "agent",
  ): LiveTopologyNodeState => {
    const needsCount = needsYouCountByActor.get(actorId) ?? 0;
    if (needsCount > 0) return "needs_you";
    if (kind === "human") return "idle";
    const actorTasks = tasksByActor.get(actorId) ?? [];
    if (
      workingRunActors.has(actorId) ||
      actorTasks.some(isLiveTopologyTaskWorking)
    ) {
      return "working";
    }
    if (
      queuedRunActors.has(actorId) ||
      actorTasks.some(isLiveTopologyTaskWaiting)
    ) {
      return "waiting";
    }
    return "idle";
  };

  // Compute DAG columns: [Human Sponsors?] -> [Coordinator] -> [team.md members by depth] -> [Other Room Agents?]
  const humans = actors.filter((actor) => actor.kind === "human");
  const hasHumans = humans.length > 0;
  const memberLinks = teamMdEdges.filter(
    (edge) =>
      edge.kinds.includes("handoff") &&
      edge.from !== coordinatorId &&
      edge.to !== coordinatorId &&
      edge.from !== edge.to,
  );
  const memberDepths = computeDepths(
    members.map((member) => member.actor_id),
    memberLinks,
  );
  const maxMemberDepth =
    members.length > 0 ? Math.max(0, ...memberDepths.values()) : -1;

  const teamMdActorIds = new Set<string>([
    coordinatorId,
    ...members.map((member) => member.actor_id),
  ]);
  const extraAgents = actors.filter(
    (actor) => actor.kind === "agent" && !teamMdActorIds.has(actor.id),
  );

  const columnsList: Array<
    Array<{
      actorId: string;
      name: string;
      kind: "human" | "agent";
      roleLabel: string;
      roleDescription?: string;
      isCoordinator: boolean;
      inTeamMd: boolean;
    }>
  > = [];

  if (hasHumans) {
    columnsList.push(
      humans.map((human) => ({
        actorId: human.id,
        name: human.display_name,
        kind: "human",
        roleLabel: t(m.humanSponsor),
        roleDescription: t(m.humanSponsorNote),
        isCoordinator: false,
        inTeamMd: false,
      })),
    );
  }

  columnsList.push([
    {
      actorId: coordinatorId,
      name:
        actorById.get(coordinatorId)?.display_name ??
        document.orchestrator.name,
      kind: "agent",
      roleLabel: t(m.coordinator),
      roleDescription: document.orchestrator.role,
      isCoordinator: true,
      inTeamMd: true,
    },
  ]);

  if (maxMemberDepth >= 0) {
    const memberColumns = Array.from(
      { length: maxMemberDepth + 1 },
      () => [] as (typeof columnsList)[number],
    );
    for (const member of members) {
      const depth = memberDepths.get(member.actor_id) ?? 0;
      memberColumns[depth]!.push({
        actorId: member.actor_id,
        name: actorById.get(member.actor_id)?.display_name ?? member.name,
        kind: "agent",
        roleLabel: t(m.roomAgent),
        roleDescription: member.role,
        isCoordinator: false,
        inTeamMd: true,
      });
    }
    columnsList.push(...memberColumns);
  }

  if (extraAgents.length > 0) {
    columnsList.push(
      extraAgents.map((agent) => ({
        actorId: agent.id,
        name: agent.display_name,
        kind: "agent",
        roleLabel: t(m.roomAgent),
        isCoordinator: false,
        inTeamMd: false,
      })),
    );
  }

  const colCount = Math.max(1, columnsList.length);
  const maxRows = Math.max(1, ...columnsList.map((col) => col.length));
  const minWidth =
    PAD_X * 2 + colCount * NODE_WIDTH + Math.max(0, colCount - 1) * COLUMN_GAP;
  const graphWidth = Math.max(width, minWidth);
  const graphHeight =
    PAD_Y * 2 + maxRows * NODE_HEIGHT + Math.max(0, maxRows - 1) * ROW_GAP;

  const colCenterX = (colIndex: number) => {
    if (colCount === 1) return graphWidth / 2;
    const usable = graphWidth - PAD_X * 2 - NODE_WIDTH;
    return PAD_X + NODE_WIDTH / 2 + (colIndex * usable) / (colCount - 1);
  };

  const nodes: LiveTopologyNode[] = [];
  const nodeById = new Map<string, LiveTopologyNode>();

  for (const [colIdx, column] of columnsList.entries()) {
    const colHeight =
      column.length * NODE_HEIGHT + Math.max(0, column.length - 1) * ROW_GAP;
    const startY = (graphHeight - colHeight) / 2 + NODE_HEIGHT / 2;
    for (const [rowIdx, entry] of column.entries()) {
      const state = resolveState(entry.actorId, entry.kind);
      const tasks = tasksByActor.get(entry.actorId) ?? [];
      const worktreeCount = worktreesByActor.get(entry.actorId)?.size ?? 0;
      const needsYouCount = needsYouCountByActor.get(entry.actorId) ?? 0;
      const node: LiveTopologyNode = {
        actorId: entry.actorId,
        name: entry.name,
        kind: entry.kind,
        roleLabel: entry.roleLabel,
        roleDescription: entry.roleDescription,
        isCoordinator: entry.isCoordinator,
        inTeamMd: entry.inTeamMd,
        state,
        activeTaskCount: tasks.length,
        worktreeCount,
        needsYouCount,
        tasks,
        x: colCenterX(colIdx),
        y: startY + rowIdx * (NODE_HEIGHT + ROW_GAP),
        column: colIdx,
      };
      nodes.push(node);
      nodeById.set(node.actorId, node);
    }
  }

  // Build directed edges: Human Sponsor -> Coordinator + team.md handoff/report edges.
  const edges: LiveTopologyEdge[] = [];
  const edgeKeys = new Set<string>();
  const addEdge = (from: string, to: string, kind: LiveTopologyEdgeKind) => {
    if (from === to) return;
    const src = nodeById.get(from);
    const dst = nodeById.get(to);
    if (!src || !dst) return;
    const id = `${kind}:${from}->${to}`;
    if (edgeKeys.has(id)) return;
    edgeKeys.add(id);
    const active =
      src.state === "working" ||
      dst.state === "working" ||
      src.state === "needs_you" ||
      dst.state === "needs_you";
    edges.push({ id, from, to, kind, active });
  };

  for (const human of humans) {
    addEdge(human.id, coordinatorId, "sponsor");
  }
  for (const edge of teamMdEdges) {
    if (edge.kinds.includes("handoff")) {
      addEdge(edge.from, edge.to, "handoff");
    }
    if (edge.kinds.includes("report")) {
      addEdge(edge.from, edge.to, "report");
    }
  }

  const paths: LiveTopologyPath[] = edges.map((edge) => {
    const src = nodeById.get(edge.from)!;
    const dst = nodeById.get(edge.to)!;
    const halfW = NODE_WIDTH / 2;
    const halfH = NODE_HEIGHT / 2;

    if (dst.x > src.x + 1) {
      const sx = src.x + halfW;
      const ex = dst.x - halfW - 3;
      const midX = (sx + ex) / 2;
      const d = `M ${sx} ${src.y} C ${midX} ${src.y}, ${midX} ${dst.y}, ${ex} ${dst.y}`;
      const arrow = `M ${ex - 5} ${dst.y - 4} L ${ex} ${dst.y} L ${ex - 5} ${dst.y + 4}`;
      return { ...edge, d, arrow };
    }
    // Backward report/loop edge: smooth arc above or below nodes.
    const arcY =
      edge.kind === "report"
        ? Math.max(src.y, dst.y) + halfH + 14
        : Math.min(src.y, dst.y) - halfH - 14;
    const startY = edge.kind === "report" ? src.y + halfH : src.y - halfH;
    const endY = edge.kind === "report" ? dst.y + halfH + 3 : dst.y - halfH - 3;
    const d = `M ${src.x} ${startY} C ${src.x} ${arcY}, ${dst.x} ${arcY}, ${dst.x} ${endY}`;
    const arrow =
      edge.kind === "report"
        ? `M ${dst.x - 4} ${endY + 5} L ${dst.x} ${endY} L ${dst.x + 4} ${endY + 5}`
        : `M ${dst.x - 4} ${endY - 5} L ${dst.x} ${endY} L ${dst.x + 4} ${endY - 5}`;
    return { ...edge, d, arrow };
  });

  const summary: LiveTopologySummary = {
    workingCount: 0,
    waitingCount: 0,
    needsYouCount: 0,
    idleCount: 0,
    totalActiveTasks: 0,
    totalWorktrees: 0,
  };
  const allWorktrees = new Set<string>();
  const allTaskIds = new Set<string>();
  for (const node of nodes) {
    if (node.kind === "agent") {
      if (node.state === "working") summary.workingCount++;
      else if (node.state === "waiting") summary.waitingCount++;
      else if (node.state === "needs_you") summary.needsYouCount++;
      else summary.idleCount++;
    }
    for (const task of node.tasks) {
      allTaskIds.add(task.id);
      for (const wt of task.worktrees) allWorktrees.add(wt);
    }
  }
  summary.totalActiveTasks = allTaskIds.size;
  summary.totalWorktrees = allWorktrees.size;

  return {
    nodes,
    edges,
    paths,
    summary,
    width: graphWidth,
    height: graphHeight + 24,
    nodeWidth: NODE_WIDTH,
    nodeHeight: NODE_HEIGHT,
  };
}

function computeDepths(
  memberIds: readonly string[],
  edges: ReadonlyArray<{ from: string; to: string }>,
): Map<string, number> {
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (id: string): number => {
    const known = depths.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const parents = edges.filter((e) => e.to === id && e.from !== id);
    const next = parents.length
      ? 1 + Math.max(...parents.map((e) => depthOf(e.from)))
      : 0;
    visiting.delete(id);
    depths.set(id, next);
    return next;
  };
  for (const id of memberIds) depthOf(id);
  return depths;
}
