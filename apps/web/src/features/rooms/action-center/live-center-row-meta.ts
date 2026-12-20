import type {
  TeamHubActorRef,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { delegatedSpecialistAgent } from "@/features/work-items/work-item-delegated-specialist";

import type { TenantRunningTask } from "../use-room-activity";
import type { LiveCenterView } from "./live-center-model";

export interface AgentIdentityLike {
  readonly displayName?: string | null;
  readonly id?: string | null;
}

export type LiveCenterRowExecutionState =
  | "running"
  | "waiting_for_approval"
  | null;

export interface LiveCenterRowAgentPresentation {
  /** Coordinator name when a task was delegated by an Agent to a specialist. */
  readonly delegatedCoordinatorName?: string;
  /**
   * Secondary executing Agent ONLY when genuinely different from `primaryAgent`.
   * Always undefined when the executing Agent matches `primaryAgent` so the
   * row never renders a duplicate avatar or name.
   */
  readonly delegatedExecutor?: TeamHubActorRef;
  /** Preserves specialist attribution ID for tooltips and diagnostics. */
  readonly delegatedSpecialistId?: string;
  /** Room label only when distinct from every rendered Agent display name. */
  readonly distinctRoomName?: string;
  /** Live execution start timestamp for duration tooltips, when available. */
  readonly liveExecutionStartedAt?: string;
  /** Active execution state for inline row status indication. */
  readonly liveExecutionState: LiveCenterRowExecutionState;
  /** Primary Agent rendered on the metadata rail (deduplicated). */
  readonly primaryAgent?: TeamHubActorRef;
}

export function normalizeAgentIdentityToken(
  value: string | null | undefined,
): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Compares two Agents by normalized actor ID when both IDs are available,
 * falling back to normalized display name when either ID is missing.
 */
export function isSameAgentIdentity(
  left: AgentIdentityLike | undefined,
  right: AgentIdentityLike | undefined,
): boolean {
  if (!left || !right) return false;
  const leftId = normalizeAgentIdentityToken(left.id);
  const rightId = normalizeAgentIdentityToken(right.id);
  if (leftId && rightId) {
    return leftId === rightId;
  }
  const leftName = normalizeAgentIdentityToken(left.displayName);
  const rightName = normalizeAgentIdentityToken(right.displayName);
  return Boolean(leftName && rightName && leftName === rightName);
}

function actorIdentity(
  actor: Pick<TeamHubActorRef, "display_name" | "id"> | undefined,
): AgentIdentityLike | undefined {
  if (!actor) return undefined;
  return { displayName: actor.display_name, id: actor.id };
}

function runningTaskActorRef(
  runningTask: TenantRunningTask | undefined,
  tenantId: string,
): TeamHubActorRef | undefined {
  if (!runningTask) return undefined;
  const id = runningTask.assignee_agent_id?.trim() ?? "";
  const displayName = runningTask.assignee_name?.trim() ?? "";
  if (!id && !displayName) return undefined;
  return {
    display_name: displayName || id,
    id,
    kind: "agent",
    tenant_id: tenantId,
  };
}

function resolveLiveExecutionState(
  item: Pick<TeamHubWorkItem, "state" | "task_execution">,
  runningTask: TenantRunningTask | undefined,
): LiveCenterRowExecutionState {
  if (runningTask?.status === "waiting_for_approval") {
    return "waiting_for_approval";
  }
  if (runningTask?.status === "running") {
    return "running";
  }
  if (item.state === "resolved") {
    return null;
  }
  const status = item.task_execution?.status;
  if (status === "waiting_for_approval") return "waiting_for_approval";
  if (status === "running") return "running";
  return null;
}

/**
 * Resolves deduplicated Agent presentation and live execution metadata for a
 * Live Center Work Item row.
 */
export function resolveLiveCenterRowAgentPresentation({
  agentActor,
  item,
  roomName,
  runningTask,
}: {
  agentActor?: TeamHubActorRef;
  item: Pick<
    TeamHubWorkItem,
    | "assignees"
    | "created_by"
    | "kind"
    | "state"
    | "task_execution"
    | "tenant_id"
  >;
  roomName?: string;
  runningTask?: TenantRunningTask;
}): LiveCenterRowAgentPresentation {
  const specialist = delegatedSpecialistAgent(item);
  const liveRunner = runningTaskActorRef(runningTask, item.tenant_id);
  const preferredRunner =
    liveRunner &&
    specialist &&
    !liveRunner.id &&
    isSameAgentIdentity(actorIdentity(liveRunner), actorIdentity(specialist))
      ? specialist
      : liveRunner;
  const executingCandidate = preferredRunner ?? specialist;
  const primaryAgent = agentActor ?? executingCandidate;

  let delegatedExecutor: TeamHubActorRef | undefined;
  if (
    primaryAgent &&
    executingCandidate &&
    !isSameAgentIdentity(
      actorIdentity(primaryAgent),
      actorIdentity(executingCandidate),
    )
  ) {
    delegatedExecutor = executingCandidate;
  } else if (
    primaryAgent &&
    specialist &&
    !isSameAgentIdentity(actorIdentity(primaryAgent), actorIdentity(specialist))
  ) {
    delegatedExecutor = specialist;
  }

  const delegatedSpecialistId = delegatedExecutor?.id || specialist?.id;
  const delegatedCoordinatorName =
    specialist && item.created_by?.kind === "agent"
      ? item.created_by.display_name
      : undefined;

  const trimmedRoom = typeof roomName === "string" ? roomName.trim() : "";
  const normalizedRoom = normalizeAgentIdentityToken(trimmedRoom);
  const distinctRoomName =
    trimmedRoom &&
    normalizedRoom !==
      normalizeAgentIdentityToken(primaryAgent?.display_name) &&
    normalizedRoom !==
      normalizeAgentIdentityToken(delegatedExecutor?.display_name)
      ? trimmedRoom
      : undefined;

  return {
    delegatedCoordinatorName,
    delegatedExecutor,
    delegatedSpecialistId,
    distinctRoomName,
    liveExecutionStartedAt: runningTask?.started_at,
    liveExecutionState: resolveLiveExecutionState(item, runningTask),
    primaryAgent,
  };
}

/**
 * Omits the "All" tab badge when every open item already belongs to a single
 * sibling status tab (`Needs you` or `Live`), preventing duplicate numeric
 * echoes across adjacent tabs.
 */
export function resolveAllTabCount({
  live,
  needsYou,
  totalOpen,
}: {
  live: number;
  needsYou: number;
  totalOpen: number;
}): number | undefined {
  if (totalOpen <= 0) return undefined;
  if (totalOpen === live || totalOpen === needsYou) return undefined;
  return totalOpen;
}

/**
 * Decides when redundant top-level section headers should be omitted because
 * only a single status group is visible and its meaning and count are already
 * expressed directly above in the segmented Tab bar.
 *
 * Always preserves section headers when multiple open groups coexist or when
 * search/filter criteria are active.
 */
export function resolveLiveCenterHeaderVisibility({
  actionHomeActive,
  filterActive,
  hasInProgressContent,
  hasNeedsYouContent,
  hasPlannedContent,
  hasRecentlyCompleted,
  hasSnoozedExtras,
  hasWaitingContent,
  view,
}: {
  actionHomeActive: boolean;
  filterActive: boolean;
  hasInProgressContent: boolean;
  hasNeedsYouContent: boolean;
  hasPlannedContent: boolean;
  hasRecentlyCompleted: boolean;
  hasSnoozedExtras: boolean;
  hasWaitingContent: boolean;
  view: LiveCenterView;
}): {
  hideInProgressHeader: boolean;
  hideNeedsYouHeader: boolean;
} {
  if (filterActive) {
    return { hideInProgressHeader: false, hideNeedsYouHeader: false };
  }

  if (view === "live") {
    return {
      hideInProgressHeader: hasInProgressContent && !hasRecentlyCompleted,
      hideNeedsYouHeader: false,
    };
  }

  if (view === "needs-you") {
    return {
      hideInProgressHeader: false,
      hideNeedsYouHeader:
        hasNeedsYouContent && !hasSnoozedExtras && !actionHomeActive,
    };
  }

  if (view === "all") {
    const visibleOpenGroupCount =
      Number(actionHomeActive) +
      Number(hasNeedsYouContent) +
      Number(hasInProgressContent) +
      Number(hasWaitingContent) +
      Number(hasPlannedContent) +
      Number(hasSnoozedExtras);
    if (visibleOpenGroupCount === 1) {
      return {
        hideInProgressHeader: hasInProgressContent,
        hideNeedsYouHeader: hasNeedsYouContent,
      };
    }
  }

  return { hideInProgressHeader: false, hideNeedsYouHeader: false };
}
