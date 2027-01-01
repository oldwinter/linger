import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Clock01Icon,
  Loading03Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { suppressFollowUpClick } from "@/components/ui/suppress-follow-up-click";
// LingerX: shared dynamic activity loading ring for live streaming dock.
import { AgentActivityLoadingRing } from "../activity-ring-lingerx/agent-activity-loading-ring";
import { deriveLiveActivityKindFromPresentationEvents } from "../activity-ring-lingerx/activity-ring-classifier";
import { useRoomRenderTiming } from "../room-render-timing";
import { cn } from "@/lib/cn";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { LazyRoomOpenKitchenDockSlot } from "./lazy-room-open-kitchen-dock-slot";
import { useT } from "@/i18n/use-translation";
import { isRunWorking } from "@/features/teamhub/run-status";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRoomRunCancelResult,
  TeamHubRoomRunRedeliverResult,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import {
  isRuntimePhaseNotice,
  livePhasePriority,
  projectRuntimeChatPresentation,
  type RuntimeActivityPresentation,
  type RuntimeChatPresentation,
  type RuntimeExecutionFailure,
  type RuntimeOutputPresentation,
  type RuntimePlanPresentation,
  type RuntimeStatusMark,
  type RuntimeStatusStage,
} from "@/features/rooms/runtime-status/runtime-presentation-events";
import {
  activityPhaseLabel,
  activityStatusLine,
  toolAppearance,
  toolInputFromEntries,
  toolPresentation,
} from "../runtime-status/runtime-tool-presentation";
import {
  isRunWaitingOnDecision,
  runtimeBackgroundLabel,
  runtimeFollowUpWarning,
  runtimeQueueLabel,
  runtimeQueuedStatusLabel,
} from "../runtime-status/runtime-live-status";
import { runtimeStatusMessages as m } from "../runtime-status/runtime-status.messages";
import {
  isRunInterruption,
  runtimeFailureMessage,
  runtimeFailureReason,
} from "../runtime-status/runtime-failure-message";
import {
  RestartResumePill,
  resumableAbortFallback,
  type ResumeRoomRunFn,
} from "../runtime-status/restart-resume-button";
import {
  buildWaitingBackgroundSummary,
  evaluateWaitingBackgroundElapsed,
  extractWaitingBackgroundTiming,
  waitingBackgroundCommandPreview,
  waitingBackgroundPrimaryLabel,
  waitingBackgroundUnresponsiveLabel,
  type WaitingBackgroundElapsedState,
  type WaitingBackgroundSummary,
  type WaitingBackgroundTiming,
} from "../runtime-status/waiting-background-presentation";
import type { AgentAvatarStatus } from "../members/agent-avatar-status-context";
import { ActorAvatar } from "../members/actor-avatar";
import type { TenantRunningTask } from "../use-room-activity";
import {
  BackgroundTasksPopover,
  cancelRoomBackgroundTask,
  runningFor,
  sortBackgroundTasks,
  type OpenActionCenterTab,
} from "./background-tasks-indicator";
import { CancelTaskButton } from "./cancel-task-button";
import {
  DockQueueAndElapsedBadges,
  StatusLineRoll,
} from "./dock-elapsed-badges";
import { liveRunCapsuleMessages } from "./live-run-capsule.messages";
import type { MessageComposition } from "./message-composer";
import { AgentRunStopButton } from "./room-run-controls";
import { clearRoomStopRetryState } from "./stop-retry-lingerx/use-run-stop-retry";
import {
  useAgentStatusLine,
  type AgentStatusLineContent,
  type AgentStatusLineItem,
  type AgentStatusLineShown,
} from "./agent-status-line";
import type {
  LocalPrefillContextInput,
  LocalPrefillRunInput,
} from "./local-prefill-progress-lingerx/local-prefill-progress-model";
import { localPrefillProgressMessages } from "./local-prefill-progress-lingerx/local-prefill-progress.messages";
import {
  LocalPrefillProgressPill,
  useLocalPrefillProgress,
} from "./local-prefill-progress-lingerx/local-prefill-progress-pill";
import { TerminalRunNoticeRows } from "./terminal-run-notice-rows";
import {
  getThreadTailNarration,
  isDockNarrationDuplicatedByThread,
  makeLiveNarrationRoomKey,
  subscribeThreadTailNarration,
} from "./reading-flow-lingerx/live-narration-sync";

const LiveRunDetailsPanel = lazy(async () => ({
  default: (await import("./live-run-capsule")).LiveRunDetailsPanel,
}));

const TaskConversationDialog = lazy(() =>
  import("../task-sidebar/adapters/task-conversation-dialog").then(
    (module) => ({
      default: module.TaskConversationDialog,
    }),
  ),
);

export interface AgentStreamingLiveRunControls {
  client: TeamHubClient;
  onSendSteer: (composition: MessageComposition) => Promise<void> | void;
  roomId: string;
  roomKind?: "direct" | "room" | "thread";
  tenantId: string;
}

export interface RoomExecutionBackgroundTaskControls {
  client?: TeamHubClient;
  /** Optional clock override for deterministic relative time rendering in tests. */
  now?: number;
  onCancelTask?: (task: TenantRunningTask) => Promise<void>;
  onOpenActionCenter?: (tab: OpenActionCenterTab) => void;
  onOpenTask?: (task: TenantRunningTask) => void;
  roomId: string;
  roomNamesById?: Readonly<Record<string, string>>;
  tenantId: string;
}

const EMPTY_BACKGROUND_TASKS: readonly TenantRunningTask[] = [];
const EMPTY_RUN_STATUSES: TeamHubRunStatus[] = [];
const EMPTY_RUNTIME_EVENTS: Readonly<
  Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
> = {};
const RELATIVE_TIME_TICK_MS = 30_000;

/**
 * Each Run's last view, kept while the Run stays listed. A Run is projected
 * again only when its status or its event list is a new object, so one Run's
 * runtime event does not re-project every other Run. A view holds the words
 * of the language it was projected in, so a language switch projects again.
 */
export type RuntimeTimelineViewCache = Map<
  string,
  {
    records: readonly TeamHubRuntimePresentationEventRecord[] | undefined;
    runStatus: TeamHubRunStatus;
    t: Translate;
    view: AgentRunStatusView | undefined;
  }
>;

export function buildRuntimeTimelineViews({
  cache,
  runStatuses,
  runtimePresentationEventsByRunStatusId,
  t,
}: {
  /** Reused and pruned to the given Runs on every pass. */
  cache?: RuntimeTimelineViewCache;
  runStatuses: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  t: Translate;
}) {
  const runtimeStatusViews: AgentRunStatusView[] = [];
  const listed = new Set<string>();
  for (const runStatus of runStatuses) {
    const records = runtimePresentationEventsByRunStatusId[runStatus.id];
    const cached = cache?.get(runStatus.id);
    const cacheHit =
      cached !== undefined &&
      cached.runStatus === runStatus &&
      cached.records === records &&
      cached.t === t;
    const view = cacheHit
      ? cached.view
      : runtimeTimelineView(runStatus, records, t);
    listed.add(runStatus.id);
    if (!cacheHit) {
      cache?.set(runStatus.id, { records, runStatus, t, view });
    }
    if (view) runtimeStatusViews.push(view);
  }
  for (const runStatusId of cache?.keys() ?? []) {
    if (!listed.has(runStatusId)) cache?.delete(runStatusId);
  }
  return runtimeStatusViews;
}

function runtimeTimelineView(
  runStatus: TeamHubRunStatus,
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
  t: Translate,
) {
  const presentation = records
    ? projectRuntimeChatPresentation(records)
    : undefined;
  const waitingBackgroundTiming = records
    ? extractWaitingBackgroundTiming(records)
    : undefined;
  const history = resolveAgentRunStatusHistory({
    runStatus,
    presentation,
    t,
    waitingBackgroundTiming,
  });
  if (history.length === 0) return undefined;
  return createAgentRunStatusView(runStatus, history, history.at(-1)!.key);
}

function TypingDots({ className = "" }: { className?: string }) {
  return (
    <span aria-hidden="true" className={`town-dots shrink-0 ${className}`}>
      <span />
      <span />
      <span />
    </span>
  );
}

// Compared in code; `stateLabels` holds the words shown for each.
type AgentRuntimeState =
  | "Canceled"
  | "Completed"
  | "Failed"
  | "Needs attention"
  | "Recovering"
  | "Responding"
  | "Stopped"
  | "Thinking"
  | "Waiting for background command"
  | "Waiting for background work"
  | "Waiting for your input"
  | "Working";

const stateLabels: Record<AgentRuntimeState, Message<string>> = {
  Canceled: m.stateCanceled,
  Completed: m.stateCompleted,
  Failed: m.stateFailed,
  "Needs attention": m.stateNeedsAttention,
  Recovering: m.stateRecovering,
  // An Agent writing its reply reads as typing, like a person.
  Responding: m.stateTyping,
  Stopped: m.stateStopped,
  Thinking: m.stateThinking,
  "Waiting for background command": m.stateWaitingBackgroundCommand,
  "Waiting for background work": m.stateWaitingBackground,
  "Waiting for your input": m.stateWaitingForInput,
  Working: m.stateWorking,
};

interface AgentRuntimeStatusSegment {
  activities: readonly RuntimeActivityPresentation[];
  failure?: RuntimeExecutionFailure;
  key: string;
  /** What the Dock's status line shows for this Agent. */
  line: AgentStatusLineContent;
  /** The entries of the line's current group, ending with `line`. */
  lineQueue?: readonly AgentStatusLineItem[];
  outputs: readonly RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  state: AgentRuntimeState;
  /** The Run ended with follow-ups whose delivery is unconfirmed. */
  unconfirmedFollowUps?: true;
  /** Summary of open background command/work when in `waiting_background`. */
  waitingBackground?: WaitingBackgroundSummary;
}

export type AgentRunStatusView = AgentRuntimeStatusSegment & {
  runStatus: TeamHubRunStatus;
  highlightedSegmentKey: string;
  history: readonly AgentRuntimeStatusSegment[];
};

function isCompactionActivity(activity: RuntimeActivityPresentation): boolean {
  return (
    activity.kind === "recovery" && activity.title === "context_compaction"
  );
}

function hasCompactionContinuation(runtimeStatus: AgentRunStatusView): boolean {
  if (runtimeStatus.activities.some(isCompactionActivity)) return true;
  return runtimeStatus.history.some((segment) =>
    segment.activities.some(isCompactionActivity),
  );
}

export function isLiveAgentRunStatus(runtimeStatus: AgentRunStatusView) {
  const activeRun =
    isRunWorking(runtimeStatus.runStatus) ||
    (runtimeStatus.runStatus.status === "active" &&
      hasCompactionContinuation(runtimeStatus));
  return (
    activeRun &&
    runtimeStatus.state !== "Canceled" &&
    runtimeStatus.state !== "Completed" &&
    runtimeStatus.state !== "Failed" &&
    runtimeStatus.state !== "Stopped" &&
    runtimeStatus.state !== "Needs attention"
  );
}

function resolveAgentRunStatusHistory({
  runStatus,
  presentation,
  t,
  waitingBackgroundTiming,
}: {
  runStatus: Pick<
    TeamHubRunStatus,
    | "failure"
    | "queue_ahead"
    | "queued"
    | "replied"
    | "resume_available"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >;
  presentation?: RuntimeChatPresentation;
  t: Translate;
  waitingBackgroundTiming?: WaitingBackgroundTiming;
}): readonly AgentRuntimeStatusSegment[] {
  if (presentation) {
    const statusItems = presentation.items.filter(
      (item) => item.type === "status",
    );
    const history = statusItems.map((item, index) =>
      resolveAgentRuntimeStatusSegment({
        activities: item.activities,
        first: index === 0,
        key: item.key,
        marks: item.marks,
        outputs: item.outputs,
        plan: item.plan,
        queueAhead: item.queueAhead,
        runStatus: index === statusItems.length - 1 ? runStatus : undefined,
        stage: item.stage,
        status: item.status,
        t,
        ...(index === statusItems.length - 1 && waitingBackgroundTiming
          ? { waitingBackgroundTiming }
          : {}),
        ...resumableAbortFallback(
          runStatus,
          index === statusItems.length - 1,
          item.terminalOutcome,
          item.failure,
        ),
        title: item.title,
        unconfirmedInputIds: item.unconfirmedInputIds,
      }),
    );
    if (history.length > 0) return history;
    if (!presentation.currentStatus) {
      return runStatus.status === "active"
        ? [fallbackAgentRuntimeStatusSegment(runStatus, t)]
        : runStatus.status === "aborted"
          ? [stoppedAgentRuntimeStatusSegment(runStatus, t)]
          : [];
    }
    return [
      resolveAgentRuntimeStatusSegment({
        ...resumableAbortFallback(runStatus, true),
        first: true,
        key: "snapshot",
        runStatus,
        queueAhead: presentation.currentQueueAhead,
        stage: presentation.currentStage,
        status: presentation.currentStatus,
        t,
        title: presentation.currentTitle,
        ...(waitingBackgroundTiming ? { waitingBackgroundTiming } : {}),
      }),
    ];
  }

  return runStatus.status === "active"
    ? [fallbackAgentRuntimeStatusSegment(runStatus, t)]
    : runStatus.status === "aborted"
      ? [stoppedAgentRuntimeStatusSegment(runStatus, t)]
      : [];
}

function fallbackAgentRuntimeStatusSegment(
  runStatus: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "queued"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >,
  t: Translate,
): AgentRuntimeStatusSegment {
  return resolveAgentRuntimeStatusSegment({
    first: true,
    key: "snapshot",
    runStatus,
    status:
      runStatus.queued || (runStatus.queue_ahead ?? 0) > 0
        ? "queued"
        : "working",
    t,
  });
}

// An aborted Run status covers both failed and canceled Runs; when structured
// terminal failure is already carried on the Run status, surface it even before
// (or without) presentation events.
function stoppedAgentRuntimeStatusSegment(
  runStatus: Pick<
    TeamHubRunStatus,
    | "failure"
    | "queue_ahead"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >,
  t: Translate,
): AgentRuntimeStatusSegment {
  if (runStatus.failure) {
    return resolveAgentRuntimeStatusSegment({
      failure: runStatus.failure,
      first: true,
      key: "stopped",
      runStatus,
      status: "working",
      t,
      terminalOutcome: "failed",
    });
  }
  return {
    activities: [],
    key: "stopped",
    line: { tone: "warn", text: t(m.runStopped) },
    outputs: [],
    state: "Stopped",
  };
}

function visibilityLineContent(
  runStatus: Pick<
    TeamHubRunStatus,
    "queue_ahead" | "visibility_kind" | "visibility_title"
  >,
  t: Translate,
): AgentStatusLineContent | undefined {
  const kind: string | undefined = runStatus.visibility_kind;
  if (!kind || kind === "foreground") return undefined;
  if (kind === "starting") {
    return {
      tone: "wait",
      ...(runStatus.queue_ahead && runStatus.queue_ahead > 0
        ? { queueAhead: runStatus.queue_ahead }
        : {}),
    };
  }
  return {
    tone: "muted",
    indicator:
      kind === "background_routine"
        ? "clock"
        : kind === "background_callback" || kind === "background_check"
          ? "dot"
          : "sparkle",
    text: runtimeBackgroundLabel(t, runStatus),
  };
}

function resolveAgentRuntimeStatusSegment({
  activities = [],
  first = false,
  key,
  marks = [],
  outputs = [],
  plan,
  queueAhead,
  runStatus,
  stage,
  status,
  t,
  terminalOutcome,
  title,
  unconfirmedInputIds,
  failure,
  waitingBackgroundTiming,
}: {
  activities?: readonly RuntimeActivityPresentation[];
  /** The Run's first Segment, before which the Agent has done nothing. */
  first?: boolean;
  key: string;
  /** Thinking and Activity starts in order, for the Dock's status line. */
  marks?: readonly RuntimeStatusMark[];
  outputs?: readonly RuntimeOutputPresentation[];
  plan?: RuntimePlanPresentation;
  queueAhead?: number;
  runStatus?: Pick<
    TeamHubRunStatus,
    | "queue_ahead"
    | "queued"
    | "replied"
    | "status"
    | "visibility_kind"
    | "visibility_title"
  >;
  stage?: RuntimeStatusStage;
  status: "queued" | "working" | "thinking" | "waiting_background";
  t: Translate;
  terminalOutcome?: "canceled" | "completed" | "failed";
  failure?: RuntimeExecutionFailure;
  /** The thinking summary while the status is thinking. */
  title?: string;
  unconfirmedInputIds?: readonly string[];
  waitingBackgroundTiming?: WaitingBackgroundTiming;
}): AgentRuntimeStatusSegment {
  const activeActivities = activities
    .filter((activity) => activity.outcome === undefined)
    .reverse();
  let phase: RuntimeActivityPresentation | undefined;
  for (const activity of activeActivities) {
    const priority = livePhasePriority(activity);
    if (
      priority === 1 &&
      (status === "queued" || status === "waiting_background")
    )
      continue;
    if (priority > (phase ? livePhasePriority(phase) : 0)) phase = activity;
  }
  const waitingBackground =
    !terminalOutcome && !phase && status === "waiting_background"
      ? buildWaitingBackgroundSummary(activities, waitingBackgroundTiming)
      : undefined;
  const waitingCommandHint = waitingBackground
    ? waitingBackgroundCommandPreview(t, waitingBackground, "dock")
    : undefined;
  const unconfirmed = Boolean(terminalOutcome && unconfirmedInputIds?.length);
  const state: AgentRuntimeState =
    unconfirmed && terminalOutcome !== "failed"
      ? "Needs attention"
      : terminalOutcome === "completed"
        ? "Completed"
        : terminalOutcome === "canceled"
          ? "Canceled"
          : terminalOutcome === "failed"
            ? isRunInterruption(failure)
              ? "Stopped"
              : "Failed"
            : phase?.kind === "interaction"
              ? "Waiting for your input"
              : phase?.kind === "recovery"
                ? "Recovering"
                : phase?.kind === "response" &&
                    phase.title !== "awaiting_model" &&
                    phase.title !== "prefilling_context"
                  ? "Responding"
                  : phase
                    ? "Working"
                    : status === "waiting_background"
                      ? waitingBackground?.hasCommand
                        ? "Waiting for background command"
                        : "Waiting for background work"
                      : status === "thinking"
                        ? "Thinking"
                        : "Working";
  // Like grok-bot's, the status line names what the Agent did last and plays
  // the entries of its current group in order (see statusLineQueue). Dots
  // wait for the Agent's first Activity or thinking, and Working follows a
  // message once it has gone out (an output closes its Segment).
  const queue = statusLineQueue(marks, activities, t);
  const failureReason =
    state === "Failed" ? runtimeFailureReason(t, failure) : undefined;
  const failedText = failureReason
    ? t(m.runFailedWith, { reason: failureReason })
    : t(m.runFailed);
  const stoppedText = runtimeFailureMessage(t, failure);
  const countAhead = queueAhead ?? runStatus?.queue_ahead;
  const working: AgentStatusLineContent = {
    tone: "live",
    text: t(m.stateWorking),
    indicator: "clock",
    transient: "fallback",
  };
  const baseLine: AgentStatusLineContent =
    state === "Failed"
      ? {
          tone: "danger",
          text: unconfirmed
            ? runtimeFollowUpWarning(t, failedText)
            : failedText,
        }
      : state === "Stopped"
        ? {
            tone: "warn",
            text: unconfirmed
              ? runtimeFollowUpWarning(t, stoppedText)
              : stoppedText,
          }
        : state === "Needs attention"
          ? {
              tone: "warn",
              text:
                terminalOutcome === "canceled"
                  ? runtimeFollowUpWarning(t, t(m.runCanceled))
                  : t(m.followUpUnconfirmed),
            }
          : phase && !terminalOutcome
            ? {
                tone: "live",
                text: toolPresentation(
                  t,
                  phase.kind,
                  phase.title,
                  phase.entries,
                  {
                    activityId: phase.activityId,
                    progress: phase.progress,
                  },
                ).summary,
                ...(isRuntimePhaseNotice(phase)
                  ? { indicator: "clock" as const }
                  : { iconKind: phase.kind }),
                ...(phase.kind === "response" &&
                phase.title === "prefilling_context"
                  ? { progressKey: `prefilling_context:${phase.activityId}` }
                  : {}),
                activityId: phase.activityId,
                phase: true,
              }
            : status === "queued" && stage === "loading_local_model"
              ? {
                  tone: "live",
                  indicator: "clock",
                  text: t(m.loadingLocalModel),
                  phase: true,
                  transient: "fallback",
                }
              : status === "queued" && stage === "yielded"
                ? {
                    tone: "live",
                    indicator: "clock",
                    text: runtimeQueuedStatusLabel(t, countAhead),
                    phase: true,
                    transient: "fallback",
                  }
                : status === "queued"
                  ? {
                      tone: "wait",
                      ...(countAhead && countAhead > 0
                        ? { queueAhead: countAhead }
                        : {}),
                    }
                  : status === "waiting_background"
                    ? {
                        tone: "live",
                        indicator: "clock",
                        text: waitingBackgroundPrimaryLabel(
                          t,
                          waitingBackground,
                        ),
                        ...(waitingCommandHint
                          ? { detail: waitingCommandHint }
                          : {}),
                        ...(waitingBackground?.fullCommandTooltip
                          ? { tooltip: waitingBackground.fullCommandTooltip }
                          : {}),
                        phase: true,
                        transient: "fallback",
                      }
                    : outputs.length > 0 &&
                        !activeActivities.some(
                          (activity) => activity.kind !== "message",
                        )
                      ? working
                      : queue.length > 0
                        ? queue.at(-1)!.content
                        : status === "thinking" &&
                            (!marks.length || marks.at(-1)?.type === "thinking")
                          ? {
                              tone: "live",
                              text: title?.trim() || t(m.stateThinking),
                            }
                          : first && activities.length === 0
                            ? { tone: "wait" }
                            : working;
  const visibilityLine =
    runStatus && runStatus.status === "active" && !runStatus.replied
      ? visibilityLineContent(runStatus, t)
      : undefined;
  const applyVisibilityOverride =
    visibilityLine !== undefined &&
    !terminalOutcome &&
    state !== "Failed" &&
    state !== "Stopped" &&
    state !== "Needs attention" &&
    !phase &&
    status !== "waiting_background" &&
    stage !== "loading_local_model" &&
    stage !== "yielded" &&
    (runStatus?.visibility_kind !== "starting" ||
      (status !== "thinking" &&
        activities.length === 0 &&
        status !== "queued"));
  const line = applyVisibilityOverride ? visibilityLine : baseLine;
  const lineQueue =
    !applyVisibilityOverride &&
    queue.length > 0 &&
    line === queue.at(-1)!.content
      ? queue
      : undefined;
  return {
    activities,
    ...(failure ? { failure } : {}),
    key,
    line,
    ...(lineQueue ? { lineQueue } : {}),
    outputs,
    plan,
    state,
    ...(unconfirmed ? { unconfirmedFollowUps: true as const } : {}),
    ...(waitingBackground ? { waitingBackground } : {}),
  };
}

/**
 * The status line's entries since the latest group began. Thinking, with its
 * title, and a Runtime's own description of an Activity start a group; the
 * steps of each Activity follow. An unnamed command keeps the preceding
 * description. Delivery closes finished steps when the message reaches the Room.
 */
function statusLineQueue(
  marks: readonly RuntimeStatusMark[],
  activities: readonly RuntimeActivityPresentation[],
  t: Translate,
): AgentStatusLineItem[] {
  const byId = new Map(
    activities.map((activity) => [activity.activityId, activity]),
  );
  const marked = new Set(
    marks.flatMap((mark) =>
      mark.type === "activity" ? [mark.activityId] : [],
    ),
  );
  const carried: RuntimeStatusMark[] = [];
  for (const activity of activities) {
    if (activity.outcome === undefined && !marked.has(activity.activityId))
      carried.push({ type: "activity", activityId: activity.activityId });
  }
  const lastActivity = [...marks]
    .reverse()
    .find((mark) => mark.type === "activity");
  let items: {
    key: string;
    text: string;
    iconKind?: string;
    activityId?: string;
    startsGroup?: boolean;
    transient?: "compose";
  }[] = [];
  const isRunning = (item: (typeof items)[number]) =>
    item.activityId !== undefined &&
    byId.get(item.activityId)?.outcome === undefined;
  for (const mark of [...carried, ...marks]) {
    if (mark.type === "thinking") {
      items.push({
        key: mark.key,
        text: mark.title?.trim() || t(m.stateThinking),
        startsGroup: true,
      });
      continue;
    }
    const activity = byId.get(mark.activityId);
    if (!activity) continue;
    if (
      activity.kind === "message" ||
      activity.kind === "response" ||
      activity.kind === "review" ||
      activity.kind === "recovery" ||
      activity.kind === "interaction"
    ) {
      items = items.filter(isRunning);
      continue;
    }
    const compose =
      activity.kind === "tool" && activity.activityId.startsWith("phase-");
    if (compose && activity.outcome === "succeeded" && mark !== lastActivity)
      continue;
    const phaseLabel = activityPhaseLabel(t, activity);
    const named = phaseLabel
      ? { steps: [phaseLabel] }
      : activityStatusLine(
          t,
          activity.kind,
          toolInputFromEntries(activity.entries),
          activity.title,
        );
    const appearance = {
      activityId: activity.activityId,
      iconKind: named.iconKind ?? activity.kind,
      ...(compose ? { transient: "compose" as const } : {}),
    };
    if (named.title) {
      items.push({
        key: `${activity.activityId}:title`,
        text: named.title,
        startsGroup: true,
        ...appearance,
      });
      continue;
    }
    // A quiet command keeps an existing description. Without one, its kind
    // is more informative than the inter-turn Working placeholder.
    const steps =
      !named.steps.length && !items.length && activity.kind === "command"
        ? [t(m.summaryCommand)]
        : named.steps;
    steps.forEach((text, index) => {
      items.push({
        key: `${activity.activityId}:${index}`,
        text,
        ...appearance,
      });
    });
  }
  // A finished sibling must not hide an older tool that is still running,
  // even when the finished tool's title started a new group.
  if (items.some(isRunning))
    items = items.filter((item) => !item.activityId || isRunning(item));
  const queue: AgentStatusLineItem[] = [];
  for (const { key, startsGroup, ...content } of items) {
    if (startsGroup) queue.length = 0;
    const previous = queue.at(-1);
    if (
      !startsGroup &&
      previous?.content.tone === "live" &&
      previous.content.text === content.text
    ) {
      previous.content = { tone: "live", ...content };
    } else {
      queue.push({ key, content: { tone: "live", ...content } });
    }
  }
  return queue;
}

function activitySummary(activity: RuntimeActivityPresentation, t: Translate) {
  const phaseLabel = activityPhaseLabel(t, activity);
  if (phaseLabel) return phaseLabel;
  if (activity.kind === "interaction") return t(m.stateWaitingForInput);
  if (activity.kind === "response") return t(m.preparingReply);
  return toolPresentation(t, activity.kind, undefined, activity.entries)
    .summary;
}

function createAgentRunStatusView(
  runStatus: TeamHubRunStatus,
  history: readonly AgentRuntimeStatusSegment[],
  highlightedSegmentKey: string,
): AgentRunStatusView {
  const highlighted =
    history.find((segment) => segment.key === highlightedSegmentKey) ??
    history[history.length - 1]!;
  return {
    ...highlighted,
    runStatus,
    highlightedSegmentKey: highlighted.key,
    history,
  };
}

export function avatarStatus(
  row: AgentRunStatusView,
  t: Translate,
): AgentAvatarStatus {
  return {
    status: t(stateLabels[row.state]),
    activities: row.activities.flatMap((activity) =>
      activity.outcome
        ? []
        : [{ id: activity.activityId, label: activitySummary(activity, t) }],
    ),
  };
}

interface AgentStreamingDockEntry {
  agent: {
    display_name: string;
    id: string;
    kind: "agent";
  };
  key: string;
  /** The Run the entry shows; a local typing entry has none. */
  runKey?: string;
  runId?: string;
  runtimeStatus?: AgentRunStatusView;
  waitingForDecision?: boolean;
}

/** An Agent the Dock shows as starting without a Run, such as paced setup. */
export interface AgentStreamingTypingAgent {
  display_name: string;
  id: string;
}

export const EMPTY_SCOPE_KEY: readonly string[] = [];
export const EMPTY_AGENT_RUNTIME_UPDATED_AT: Readonly<Record<string, string>> =
  {};

export function hasAgentStreamingStatusDockEntries({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  backgroundTasks = EMPTY_BACKGROUND_TASKS,
  cache,
  runStatuses = EMPTY_RUN_STATUSES,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  t,
  typingAgent,
  waitingDecisionSince,
}: {
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  backgroundTasks?: readonly TenantRunningTask[];
  cache?: RuntimeTimelineViewCache;
  runStatuses?: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  t: Translate;
  typingAgent?: AgentStreamingTypingAgent;
  waitingDecisionSince?: ReadonlyMap<string, string>;
}): boolean {
  if (typingAgent || backgroundTasks.length > 0) return true;
  return (
    dockRuntimeStatuses(
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      cache,
      t,
      agentRuntimeUpdatedAtByActorId,
      waitingDecisionSince,
    ).length > 0
  );
}

export const hasRoomExecutionDockEntries = hasAgentStreamingStatusDockEntries;

export function AgentTerminalRunNotices({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  onOpenAgentActivity,
  redeliverRoomRun,
  resumeRoomRun,
  runStatuses = EMPTY_RUN_STATUSES,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  scopeKey = EMPTY_SCOPE_KEY,
  waitingDecisionSince,
}: {
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  onOpenAgentActivity?: (
    actorId: string,
    runStatusId?: string,
    runId?: string,
  ) => void;
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  resumeRoomRun?: ResumeRoomRunFn;
  runStatuses?: readonly TeamHubRunStatus[];
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  scopeKey?: readonly string[];
  waitingDecisionSince?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const runtimeViewCache = useRef<RuntimeTimelineViewCache>(new Map());
  const rows = useMemo(
    () =>
      timelineTerminalRunStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        runtimeViewCache.current,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  return (
    <TerminalRunNoticeRows
      onOpenAgentActivity={onOpenAgentActivity}
      redeliverRoomRun={redeliverRoomRun}
      resumeRoomRun={resumeRoomRun}
      rows={rows}
      scopeKey={scopeKey}
      t={t}
    />
  );
}

export { TerminalRunNoticeRows } from "./terminal-run-notice-rows";

export interface RoomExecutionDockProps {
  /** Timestamp when each Agent's runtime config changed; stale Failed/Stopped dock entries older than this are omitted. */
  agentRuntimeUpdatedAtByActorId?: Readonly<Record<string, string>>;
  /** Deduplicated background Tasks associated with the current Room. */
  backgroundTasks?: readonly TenantRunningTask[];
  /** Controls for inspecting, canceling, and linking background Tasks to Action Center. */
  backgroundTaskControls?: RoomExecutionBackgroundTaskControls;
  cache?: RuntimeTimelineViewCache;
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  /** Enables the in-place expandable plan checklist and quick steer drawer. */
  liveRunControls?: AgentStreamingLiveRunControls;
  /** Read-only local model & input length hints for >10s silent reading feedback. */
  localPrefillContext?: LocalPrefillContextInput;
  /** Optional clock override (unix ms) for deterministic wait-duration tests. */
  now?: number;
  /** Resends a finished Run's unconfirmed follow-ups to its Agent. */
  redeliverRoomRun?: (runId: string) => Promise<TeamHubRoomRunRedeliverResult>;
  resumeRoomRun?: ResumeRoomRunFn;
  runStatuses?: readonly TeamHubRunStatus[];
  onViewActivity?: (
    runStatusId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
    runId?: string,
    focusActivityId?: string,
  ) => void;
  runtimePresentationEventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  /** Scopes the Stop state to the Room or Thread that shows the Dock. */
  scopeKey?: readonly string[];
  /** Shown only while that Agent has no Run status; it offers no Stop. */
  typingAgent?: AgentStreamingTypingAgent;
  /** Optional override for the silent waiting_background soft-warning threshold. */
  waitingBackgroundStaleThresholdMs?: number;
  /**
   * For each Agent with a decision card still waiting on the current Human,
   * when its newest one was posted.
   */
  waitingDecisionSince?: ReadonlyMap<string, string>;
}

/**
 * Single in-flow bottom execution dock above the composer combining foreground
 * streaming Runs and deduplicated Room background Tasks across all 4 runtime
 * states (foreground only, background only, combined, and waiting approval).
 */
export function RoomExecutionDock({
  agentRuntimeUpdatedAtByActorId = EMPTY_AGENT_RUNTIME_UPDATED_AT,
  backgroundTasks = EMPTY_BACKGROUND_TASKS,
  backgroundTaskControls,
  cache,
  cancelRoomRun,
  liveRunControls,
  localPrefillContext,
  now,
  runStatuses = EMPTY_RUN_STATUSES,
  onViewActivity,
  runtimePresentationEventsByRunStatusId = EMPTY_RUNTIME_EVENTS,
  scopeKey = EMPTY_SCOPE_KEY,
  typingAgent,
  waitingBackgroundStaleThresholdMs,
  waitingDecisionSince,
}: RoomExecutionDockProps) {
  const t = useT();
  const queryClient = useContext(QueryClientContext);
  const [fallbackRuntimeViewCache] = useState<RuntimeTimelineViewCache>(
    () => new Map(),
  );
  // Keep an opened Task dialog mounted even after the Task finishes and leaves the dock.
  const [openedTask, setOpenedTask] = useState<TenantRunningTask | null>(null);
  const activeRuntimeViewCache = cache ?? fallbackRuntimeViewCache;
  const runtimeStatuses = useMemo(
    () =>
      dockRuntimeStatuses(
        runStatuses,
        runtimePresentationEventsByRunStatusId,
        activeRuntimeViewCache,
        t,
        agentRuntimeUpdatedAtByActorId,
        waitingDecisionSince,
      ),
    [
      activeRuntimeViewCache,
      agentRuntimeUpdatedAtByActorId,
      runStatuses,
      runtimePresentationEventsByRunStatusId,
      t,
      waitingDecisionSince,
    ],
  );
  const entries = useMemo<AgentStreamingDockEntry[]>(() => {
    const next: AgentStreamingDockEntry[] = runtimeStatuses.map(
      ({ runtimeStatus, waitingForDecision }) => ({
        agent: runtimeStatus.runStatus.agent,
        key: runtimeStatus.runStatus.agent.id,
        runKey: JSON.stringify([
          runtimeStatus.runStatus.id,
          runtimeStatus.runStatus.run_id,
        ]),
        runId: runtimeStatus.runStatus.run_id,
        runtimeStatus,
        waitingForDecision,
      }),
    );
    if (!typingAgent) return next;
    // A new request replaces the Agent's old failure, but never a live Run.
    const existing = next.findIndex((entry) => entry.key === typingAgent.id);
    const typing = {
      agent: { ...typingAgent, kind: "agent" as const },
      key: typingAgent.id,
    };
    if (existing < 0) next.push(typing);
    else if (
      !next[existing]!.waitingForDecision &&
      !isLiveAgentRunStatus(next[existing]!.runtimeStatus!)
    )
      next[existing] = typing;
    return next;
  }, [runtimeStatuses, typingAgent]);
  const workingEntries = entries.filter(
    (entry) =>
      !entry.waitingForDecision &&
      (!entry.runtimeStatus || !isTerminalDockStatus(entry.runtimeStatus)),
  );
  const scopeKeySignature = scopeKey.join("\u001f");
  const hasLiveStoppableRun = entries.some(
    (entry) => entry.runtimeStatus && isLiveAgentRunStatus(entry.runtimeStatus),
  );
  useEffect(() => {
    if (!hasLiveStoppableRun) {
      clearRoomStopRetryState(queryClient, scopeKeySignature);
    }
  }, [hasLiveStoppableRun, queryClient, scopeKeySignature]);
  useEffect(() => {
    return () => {
      clearRoomStopRetryState(queryClient, scopeKeySignature);
    };
  }, [queryClient, scopeKeySignature]);
  useRoomRenderTiming("dock", {
    result:
      workingEntries.length || backgroundTasks.length ? "working" : "stopped",
    runStatusIds: workingEntries.flatMap((entry) =>
      entry.runtimeStatus ? [entry.runtimeStatus.runStatus.id] : [],
    ),
    runIds: workingEntries.flatMap((entry) =>
      entry.runId ? [entry.runId] : [],
    ),
  });

  const handleOpenTask = backgroundTaskControls?.onOpenTask
    ? backgroundTaskControls.onOpenTask
    : backgroundTaskControls?.tenantId
      ? (task: TenantRunningTask) => setOpenedTask(task)
      : undefined;

  const handleCancelTask = backgroundTaskControls?.onCancelTask
    ? backgroundTaskControls.onCancelTask
    : backgroundTaskControls?.client
      ? (task: TenantRunningTask) =>
          cancelRoomBackgroundTask({
            client: backgroundTaskControls.client!,
            queryClient,
            roomId: backgroundTaskControls.roomId,
            task,
            tenantId: backgroundTaskControls.tenantId,
          })
      : undefined;

  const taskDialog =
    openedTask && backgroundTaskControls?.tenantId ? (
      <Suspense fallback={null}>
        <TaskConversationDialog
          onClose={() => setOpenedTask(null)}
          originRoomId={
            openedTask.origin_room_id || backgroundTaskControls.roomId
          }
          taskId={openedTask.task_id}
          tenantId={backgroundTaskControls.tenantId}
          title={openedTask.title}
        />
      </Suspense>
    ) : null;

  const roomId = liveRunControls?.roomId ?? backgroundTaskControls?.roomId;
  const empty = entries.length === 0 && backgroundTasks.length === 0;
  const activeKitchenAgent = workingEntries[0]?.agent ?? entries[0]?.agent;
  const onSendHandoffNote = liveRunControls?.onSendSteer
    ? (
        note: string,
        sessionAgent?: { readonly display_name: string; readonly id: string },
      ) => {
        const trimmed = note.trim();
        if (!trimmed) return;
        const targetAgent = sessionAgent ?? activeKitchenAgent;
        const requiresMention =
          Boolean(targetAgent) &&
          (liveRunControls.roomKind === "room" ||
            liveRunControls.roomKind === "thread");
        const mentionPrefix = targetAgent ? `@${targetAgent.display_name}` : "";
        const needsMention =
          requiresMention &&
          !trimmed.toLowerCase().includes(mentionPrefix.toLowerCase());
        const body = needsMention ? `${mentionPrefix} ${trimmed}` : trimmed;
        const mentions =
          requiresMention && targetAgent
            ? [
                {
                  display_name: targetAgent.display_name,
                  id: targetAgent.id,
                  kind: "agent" as const,
                  tenant_id: liveRunControls.tenantId,
                },
              ]
            : [];
        return liveRunControls.onSendSteer({
          body,
          deliveryMode: "steer",
          files: [],
          mentions,
        });
      }
    : undefined;
  const kitchen = {
    cancelRoomRun,
    entries,
    onSendHandoffNote,
    roomId,
    standalone: empty,
  };
  return (
    <>
      <LazyRoomOpenKitchenDockSlot dock={kitchen} />
      {!empty && (
        <RoomExecutionDockBody
          backgroundTaskControls={backgroundTaskControls}
          backgroundTasks={backgroundTasks}
          cancelRoomRun={cancelRoomRun}
          entries={entries}
          liveRunControls={liveRunControls}
          localPrefillContext={localPrefillContext}
          nowOverride={now ?? backgroundTaskControls?.now}
          onCancelTask={handleCancelTask}
          onOpenTask={handleOpenTask}
          onViewActivity={onViewActivity}
          runtimePresentationEventsByRunStatusId={
            runtimePresentationEventsByRunStatusId
          }
          scopeKey={scopeKey}
          t={t}
          waitingBackgroundStaleThresholdMs={waitingBackgroundStaleThresholdMs}
        />
      )}
      {taskDialog}
    </>
  );
}

/** Backwards-compatible alias for RoomExecutionDock. */
export const AgentStreamingStatusDock = RoomExecutionDock;

function RoomExecutionDockBody({
  backgroundTaskControls,
  backgroundTasks,
  cancelRoomRun,
  entries,
  liveRunControls,
  localPrefillContext,
  nowOverride,
  onCancelTask,
  onOpenTask,
  onViewActivity,
  runtimePresentationEventsByRunStatusId,
  scopeKey,
  t,
  waitingBackgroundStaleThresholdMs,
}: {
  backgroundTaskControls?: RoomExecutionBackgroundTaskControls;
  backgroundTasks: readonly TenantRunningTask[];
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  entries: readonly AgentStreamingDockEntry[];
  liveRunControls?: AgentStreamingLiveRunControls;
  localPrefillContext?: LocalPrefillContextInput;
  nowOverride?: number;
  onCancelTask?: (task: TenantRunningTask) => Promise<void>;
  onOpenTask?: (task: TenantRunningTask) => void;
  onViewActivity?: (
    runStatusId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
    runId?: string,
    focusActivityId?: string,
  ) => void;
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  scopeKey: readonly string[];
  t: Translate;
  waitingBackgroundStaleThresholdMs?: number;
}) {
  const [hovered, setHovered] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [clockNow, setClockNow] = useState(Date.now);
  const dockRef = useRef<HTMLDivElement>(null);
  const tasksPopoverId = useId();

  const hasForeground = entries.length > 0;
  const hasBackground = backgroundTasks.length > 0;
  if (!hasBackground && tasksOpen) {
    setTasksOpen(false);
  }
  const dockMode =
    hasForeground && hasBackground
      ? "combined"
      : hasForeground
        ? "foreground"
        : "background";

  const sortedBackgroundTasks = useMemo(
    () => sortBackgroundTasks(backgroundTasks),
    [backgroundTasks],
  );
  const waitingApprovalCount = useMemo(
    () =>
      sortedBackgroundTasks.filter(
        (task) => task.status === "waiting_for_approval",
      ).length,
    [sortedBackgroundTasks],
  );
  const latestRunningTask = useMemo(() => {
    if (sortedBackgroundTasks.length === 0) return undefined;
    return sortedBackgroundTasks.reduce((latest, candidate) => {
      const latestMs = Date.parse(latest.started_at);
      const candidateMs = Date.parse(candidate.started_at);
      if (!Number.isNaN(latestMs) && !Number.isNaN(candidateMs)) {
        return candidateMs >= latestMs ? candidate : latest;
      }
      return candidate.started_at >= latest.started_at ? candidate : latest;
    });
  }, [sortedBackgroundTasks]);

  const tasksPopoverVisible = tasksOpen && hasBackground;
  const trackTime = backgroundTaskControls?.now === undefined && hasBackground;
  useEffect(() => {
    if (!trackTime) return;
    const timer = window.setInterval(
      () => setClockNow(Date.now()),
      RELATIVE_TIME_TICK_MS,
    );
    return () => window.clearInterval(timer);
  }, [trackTime]);
  const currentNow = backgroundTaskControls?.now ?? clockNow;

  useEffect(() => {
    if (!tasksPopoverVisible && !detailsOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (!tasksPopoverVisible) return;
      if (dockRef.current?.contains(event.target as Node)) return;
      if ((event.button ?? 0) === 0) suppressFollowUpClick(event);
      setTasksOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      event.preventDefault();
      if (tasksPopoverVisible) setTasksOpen(false);
      if (detailsOpen) setDetailsOpen(false);
    };
    if (tasksPopoverVisible) {
      document.addEventListener("pointerdown", closeOutside);
    }
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      if (tasksPopoverVisible) {
        document.removeEventListener("pointerdown", closeOutside);
      }
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [detailsOpen, tasksPopoverVisible]);

  const toggleTasksPopover = () => {
    setTasksOpen((open) => {
      const next = !open;
      if (next) setDetailsOpen(false);
      return next;
    });
  };
  const toggleDetailsPanel = () => {
    setDetailsOpen((open) => {
      const next = !open;
      if (next) setTasksOpen(false);
      return next;
    });
  };

  const backgroundChip = hasBackground ? (
    <button
      aria-controls={tasksPopoverVisible ? tasksPopoverId : undefined}
      aria-expanded={tasksPopoverVisible}
      aria-label={
        waitingApprovalCount > 0
          ? t(m.waitingApprovalCount, { count: waitingApprovalCount })
          : t(m.backgroundTasksRunning, { count: sortedBackgroundTasks.length })
      }
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-2xs font-medium whitespace-nowrap tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
        waitingApprovalCount > 0
          ? "border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) text-(--app-status-warning-text) hover:brightness-95"
          : "bg-muted text-foreground hover:bg-accent",
      )}
      data-testid="room-execution-bg-chip"
      data-tone={waitingApprovalCount > 0 ? "warning" : "running"}
      onClick={toggleTasksPopover}
      type="button"
    >
      {waitingApprovalCount > 0 ? (
        <>
          <Icon className="shrink-0" icon={Alert02Icon} size={12} />
          <span className="@max-[520px]:hidden">
            {t(m.backgroundChipApproval, { count: waitingApprovalCount })}
          </span>
          <span className="hidden @max-[520px]:inline">
            {waitingApprovalCount}
          </span>
        </>
      ) : (
        <>
          <span
            aria-hidden="true"
            className="size-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-app-border-strong border-t-app-link motion-reduce:animate-none"
          />
          <span className="@max-[520px]:hidden">
            {t(m.backgroundChipRunning, {
              count: sortedBackgroundTasks.length,
            })}
          </span>
          <span className="hidden @max-[520px]:inline">
            {sortedBackgroundTasks.length}
          </span>
        </>
      )}
      <Icon
        className={cn(
          "shrink-0 transition-transform duration-150",
          waitingApprovalCount === 0 && "text-app-muted",
          tasksPopoverVisible && "rotate-180",
        )}
        icon={ArrowUp01Icon}
        size={12}
      />
    </button>
  ) : null;

  return (
    // Sits directly above the composer in document flow so it never paints a
    // solid box over the latest Message or collides with JumpToLatestButton.
    // Keep BackgroundTasksPopover outside `.room-notice-enter` so the row's
    // enter animation never clips the upward-anchored popover.
    <div
      className="@container relative room-readable pb-1"
      data-dock-mode={dockMode}
      data-testid="agent-streaming-status-dock"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setHovered(false);
      }}
      onFocus={() => setHovered(true)}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      ref={dockRef}
    >
      {tasksPopoverVisible ? (
        <BackgroundTasksPopover
          id={tasksPopoverId}
          now={currentNow}
          onCancel={onCancelTask}
          onClose={() => setTasksOpen(false)}
          onOpen={onOpenTask}
          onOpenActionCenter={backgroundTaskControls?.onOpenActionCenter}
          roomId={backgroundTaskControls?.roomId}
          roomNamesById={backgroundTaskControls?.roomNamesById}
          tasks={sortedBackgroundTasks}
        />
      ) : null}
      <div className="room-notice-enter">
        {hasForeground ? (
          <ForegroundExecutionSection
            backgroundChip={backgroundChip}
            cancelRoomRun={cancelRoomRun}
            clockNowOverride={nowOverride}
            detailsOpen={detailsOpen}
            entries={entries}
            hasBackground={hasBackground}
            liveRunControls={liveRunControls}
            localPrefillContext={localPrefillContext}
            onToggleDetails={toggleDetailsPanel}
            onViewActivity={onViewActivity}
            pauseRotation={hovered || tasksPopoverVisible}
            runtimePresentationEventsByRunStatusId={
              runtimePresentationEventsByRunStatusId
            }
            scopeKey={scopeKey}
            t={t}
            waitingBackgroundStaleThresholdMs={
              waitingBackgroundStaleThresholdMs
            }
          />
        ) : (
          <BackgroundOnlyExecutionRow
            currentNow={currentNow}
            latestRunningTask={latestRunningTask}
            onCancelTask={onCancelTask}
            onOpenTask={onOpenTask}
            onTogglePopover={toggleTasksPopover}
            popoverId={tasksPopoverId}
            popoverOpen={tasksPopoverVisible}
            roomId={backgroundTaskControls?.roomId}
            roomNamesById={backgroundTaskControls?.roomNamesById}
            sortedTasks={sortedBackgroundTasks}
            t={t}
            waitingApprovalCount={waitingApprovalCount}
          />
        )}
      </div>
    </div>
  );
}

function BackgroundOnlyExecutionRow({
  currentNow,
  latestRunningTask,
  onCancelTask,
  onOpenTask,
  onTogglePopover,
  popoverId,
  popoverOpen,
  roomId,
  roomNamesById,
  sortedTasks,
  t,
  waitingApprovalCount,
}: {
  currentNow: number;
  latestRunningTask?: TenantRunningTask;
  onCancelTask?: (task: TenantRunningTask) => Promise<void>;
  onOpenTask?: (task: TenantRunningTask) => void;
  onTogglePopover: () => void;
  popoverId: string;
  popoverOpen: boolean;
  roomId?: string;
  roomNamesById?: Readonly<Record<string, string>>;
  sortedTasks: readonly TenantRunningTask[];
  t: Translate;
  waitingApprovalCount: number;
}) {
  const totalCount = sortedTasks.length;

  // Highest-priority override: surface approval-blocked background tasks in amber.
  if (waitingApprovalCount > 0) {
    const label =
      waitingApprovalCount === totalCount
        ? t(m.waitingApprovalCount, { count: waitingApprovalCount })
        : t(m.waitingApprovalWithTotal, {
            total: totalCount,
            waiting: waitingApprovalCount,
          });
    return (
      <div
        className="flex min-h-8 max-w-full items-center gap-1 rounded-lg border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-2 text-(--app-status-warning-text)"
        data-testid="room-execution-warning-row"
      >
        <button
          aria-controls={popoverOpen ? popoverId : undefined}
          aria-expanded={popoverOpen}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onTogglePopover}
          type="button"
        >
          <Icon className="shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 truncate">{label}</span>
        </button>
        <button
          aria-controls={popoverOpen ? popoverId : undefined}
          aria-expanded={popoverOpen}
          aria-label={t(
            popoverOpen
              ? m.collapseBackgroundTasksAria
              : m.reviewBackgroundTasksAria,
          )}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium whitespace-nowrap transition-colors hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          onClick={onTogglePopover}
          type="button"
        >
          <span>
            {t(
              popoverOpen ? m.collapseBackgroundTasks : m.reviewBackgroundTasks,
            )}
          </span>
          <Icon
            className={cn(
              "shrink-0 transition-transform duration-150",
              popoverOpen && "rotate-180",
            )}
            icon={ArrowUp01Icon}
            size={12}
          />
        </button>
      </div>
    );
  }

  if (totalCount === 1) {
    const task = sortedTasks[0]!;
    const isCrossRoom = Boolean(
      roomId && task.origin_room_id && task.origin_room_id !== roomId,
    );
    const originRoomName = isCrossRoom
      ? roomNamesById?.[task.origin_room_id]?.trim()
      : undefined;
    const elapsed = runningFor(task.started_at, currentNow, t);
    return (
      <div className="flex min-h-8 max-w-full items-center gap-1">
        <button
          aria-label={
            onOpenTask
              ? t(m.openTask, { title: task.title })
              : t(m.backgroundTaskSingle, { title: task.title })
          }
          className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 text-left text-xs text-app-muted transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => (onOpenTask ? onOpenTask(task) : onTogglePopover())}
          type="button"
        >
          <span
            aria-hidden="true"
            className="size-[11px] shrink-0 animate-spin rounded-full border-[1.5px] border-app-border-strong border-t-app-link motion-reduce:animate-none"
          />
          <span className="min-w-0 truncate text-app-ink">
            {t(m.backgroundTaskSingle, { title: task.title })}
          </span>
          {isCrossRoom ? (
            <span className="shrink-0 truncate text-app-muted">
              ·{" "}
              {originRoomName
                ? t(m.fromRoom, { room: originRoomName })
                : t(m.delegatedFromOtherRoom)}
            </span>
          ) : null}
          <span className="shrink-0 text-app-subtle tabular-nums">
            · {elapsed}
          </span>
        </button>
        {onCancelTask ? (
          <span className="shrink-0">
            <CancelTaskButton
              cancel={() => onCancelTask(task)}
              title={task.title}
            />
          </span>
        ) : null}
        <button
          aria-controls={popoverOpen ? popoverId : undefined}
          aria-expanded={popoverOpen}
          aria-label={t(
            popoverOpen
              ? m.collapseBackgroundTasksAria
              : m.expandBackgroundTasksAria,
          )}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium whitespace-nowrap text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
          onClick={onTogglePopover}
          type="button"
        >
          <span>
            {t(
              popoverOpen ? m.collapseBackgroundTasks : m.expandBackgroundTasks,
            )}
          </span>
          <Icon
            className={cn(
              "shrink-0 transition-transform duration-150",
              popoverOpen && "rotate-180",
            )}
            icon={ArrowUp01Icon}
            size={12}
          />
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-8 max-w-full items-center gap-1">
      <button
        aria-controls={popoverOpen ? popoverId : undefined}
        aria-expanded={popoverOpen}
        className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-xs text-app-muted transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onTogglePopover}
        type="button"
      >
        <span
          aria-hidden="true"
          className="size-[11px] shrink-0 animate-spin rounded-full border-[1.5px] border-app-border-strong border-t-app-link motion-reduce:animate-none"
        />
        <span className="min-w-0 truncate text-app-ink">
          {latestRunningTask
            ? t(m.backgroundTasksCountWithLatest, {
                count: totalCount,
                title: latestRunningTask.title,
              })
            : t(m.backgroundTasksRunning, { count: totalCount })}
        </span>
      </button>
      <button
        aria-controls={popoverOpen ? popoverId : undefined}
        aria-expanded={popoverOpen}
        aria-label={t(
          popoverOpen
            ? m.collapseBackgroundTasksAria
            : m.expandBackgroundTasksAria,
        )}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium whitespace-nowrap text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        onClick={onTogglePopover}
        type="button"
      >
        <span>
          {t(popoverOpen ? m.collapseBackgroundTasks : m.expandBackgroundTasks)}
        </span>
        <Icon
          className={cn(
            "shrink-0 transition-transform duration-150",
            popoverOpen && "rotate-180",
          )}
          icon={ArrowUp01Icon}
          size={12}
        />
      </button>
    </div>
  );
}

function ForegroundExecutionSection({
  backgroundChip,
  cancelRoomRun,
  clockNowOverride,
  detailsOpen,
  entries,
  hasBackground,
  liveRunControls,
  localPrefillContext,
  onToggleDetails,
  onViewActivity,
  pauseRotation,
  runtimePresentationEventsByRunStatusId,
  scopeKey,
  t,
  waitingBackgroundStaleThresholdMs,
}: {
  backgroundChip: ReactNode;
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  clockNowOverride?: number;
  detailsOpen: boolean;
  entries: readonly AgentStreamingDockEntry[];
  hasBackground: boolean;
  liveRunControls?: AgentStreamingLiveRunControls;
  localPrefillContext?: LocalPrefillContextInput;
  onToggleDetails: () => void;
  onViewActivity?: (
    runStatusId: string,
    agent: {
      display_name: string;
      id: string;
      kind: "agent";
    },
    runId?: string,
    focusActivityId?: string,
  ) => void;
  pauseRotation: boolean;
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  scopeKey: readonly string[];
  t: Translate;
  waitingBackgroundStaleThresholdMs?: number;
}) {
  // Mounted only while foreground entries exist, so dismissing the last entry
  // resets menu/selection state automatically without leaving rotation paused.
  const [menuOpen, setMenuOpen] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [waitingNowMs, setWaitingNowMs] = useState(
    () => clockNowOverride ?? Date.now(),
  );
  const observedWaitingRef = useRef<
    Map<
      string,
      {
        waitingOrdinal: string;
        progressOrdinal: string;
        waitingSinceMs: number;
        lastProgressAtMs: number;
      }
    >
  >(new Map());
  const menuWrapperRef = useRef<HTMLSpanElement>(null);
  const workingEntries = useMemo(
    () =>
      entries.filter(
        (entry) =>
          !entry.waitingForDecision &&
          (!entry.runtimeStatus || !isTerminalDockStatus(entry.runtimeStatus)),
      ),
    [entries],
  );
  const hasAnyWaitingBackground = useMemo(
    () =>
      entries.some((entry) =>
        Boolean(
          !entry.waitingForDecision &&
          entry.runtimeStatus &&
          isLiveAgentRunStatus(entry.runtimeStatus) &&
          entry.runtimeStatus.waitingBackground,
        ),
      ),
    [entries],
  );
  useEffect(() => {
    if (!hasAnyWaitingBackground || clockNowOverride !== undefined) return;
    setWaitingNowMs(Date.now());
    const timer = window.setInterval(() => {
      setWaitingNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [clockNowOverride, hasAnyWaitingBackground]);

  const effectiveWaitingNowMs = clockNowOverride ?? waitingNowMs;
  const waitingElapsedByEntryKey = useMemo(() => {
    const result = new Map<string, WaitingBackgroundElapsedState>();
    const activeKeys = new Set<string>();
    for (const entry of entries) {
      const wb =
        !entry.waitingForDecision &&
        entry.runtimeStatus &&
        isLiveAgentRunStatus(entry.runtimeStatus)
          ? entry.runtimeStatus.waitingBackground
          : undefined;
      if (!wb) continue;
      const key = `${entry.key}:${entry.runKey ?? ""}`;
      activeKeys.add(key);
      let observed = observedWaitingRef.current.get(key);
      if (wb.timing) {
        if (
          !observed ||
          observed.waitingOrdinal !== wb.timing.waitingEventOrdinal
        ) {
          observed = {
            waitingOrdinal: wb.timing.waitingEventOrdinal,
            progressOrdinal: wb.timing.latestProgressOrdinal,
            waitingSinceMs: effectiveWaitingNowMs,
            lastProgressAtMs: effectiveWaitingNowMs,
          };
          observedWaitingRef.current.set(key, observed);
        } else if (
          observed.progressOrdinal !== wb.timing.latestProgressOrdinal
        ) {
          observed.progressOrdinal = wb.timing.latestProgressOrdinal;
          observed.lastProgressAtMs = effectiveWaitingNowMs;
        }
      }
      result.set(
        entry.key,
        evaluateWaitingBackgroundElapsed({
          timing: wb.timing,
          fallbackWaitingSinceMs: observed?.waitingSinceMs,
          fallbackLastProgressAtMs: observed?.lastProgressAtMs,
          nowMs: effectiveWaitingNowMs,
          staleThresholdMs: waitingBackgroundStaleThresholdMs,
          t,
        }),
      );
    }
    for (const staleKey of observedWaitingRef.current.keys()) {
      if (!activeKeys.has(staleKey)) {
        observedWaitingRef.current.delete(staleKey);
      }
    }
    return result;
  }, [entries, effectiveWaitingNowMs, t, waitingBackgroundStaleThresholdMs]);
  const hasMultipleWorking = workingEntries.length > 1;
  const selectedEntry =
    hasMultipleWorking && selectedAgentId
      ? workingEntries.find((entry) => entry.key === selectedAgentId)
      : undefined;
  useEffect(() => {
    if (!hasMultipleWorking) {
      setMenuOpen(false);
      return;
    }
    const node = menuWrapperRef.current;
    if (!node || typeof MutationObserver === "undefined") return;
    const sync = () =>
      setMenuOpen(Boolean(node.querySelector('[aria-expanded="true"]')));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(node, {
      attributes: true,
      attributeFilter: ["aria-expanded"],
      subtree: true,
    });
    return () => observer.disconnect();
  }, [hasMultipleWorking]);
  const lineTargets = useMemo(
    () =>
      entries.map((entry) => {
        const waitingBg =
          !entry.waitingForDecision &&
          entry.runtimeStatus &&
          isLiveAgentRunStatus(entry.runtimeStatus)
            ? entry.runtimeStatus.waitingBackground
            : undefined;
        const waitingElapsed = waitingBg
          ? waitingElapsedByEntryKey.get(entry.key)
          : undefined;
        const content =
          waitingBg && waitingElapsed?.isStale
            ? {
                tone: "live" as const,
                text: waitingBackgroundUnresponsiveLabel(
                  t,
                  waitingBg,
                  waitingElapsed.durationLabel,
                ),
                ...(waitingBackgroundCommandPreview(t, waitingBg, "dock")
                  ? {
                      detail: waitingBackgroundCommandPreview(
                        t,
                        waitingBg,
                        "dock",
                      ),
                    }
                  : {}),
                ...(waitingBg.fullCommandTooltip
                  ? { tooltip: waitingBg.fullCommandTooltip }
                  : {}),
                phase: true as const,
                staleWarning: true as const,
              }
            : dockEntryLine(entry, t);
        return {
          id: entry.key,
          runKey: entry.runKey,
          content,
          activeActivityIds: entry.runtimeStatus?.activities
            .filter((activity) => activity.outcome === undefined)
            .map((activity) => activity.activityId),
          ...(!entry.waitingForDecision && entry.runtimeStatus?.lineQueue
            ? { queue: entry.runtimeStatus.lineQueue }
            : {}),
        };
      }),
    [entries, t, waitingElapsedByEntryKey],
  );
  const activeLineTargets = useMemo(
    () =>
      selectedEntry
        ? lineTargets.filter((target) => target.id === selectedEntry.key)
        : lineTargets,
    [lineTargets, selectedEntry],
  );
  const line = useAgentStatusLine(
    activeLineTargets,
    menuOpen || detailsOpen || pauseRotation || Boolean(selectedEntry),
  );

  const openActivityLabel = t(
    entries.some((entry) => entry.waitingForDecision)
      ? m.openAgentStatusActivity
      : m.openAgentsWorkingActivity,
  );
  const shownEntry =
    entries.find(
      (entry) =>
        entry.key === line.current?.id && entry.runKey === line.current.runKey,
    ) ??
    entries.find((entry) => entry.key === line.current?.id) ??
    workingEntries[0];
  const shownLiveRun =
    shownEntry?.runtimeStatus && isLiveAgentRunStatus(shownEntry.runtimeStatus)
      ? shownEntry.runtimeStatus.runStatus
      : undefined;
  const scopeKeySignature = scopeKey.join("\u001f");
  const localPrefillRuns = useMemo<readonly LocalPrefillRunInput[]>(
    () =>
      entries.flatMap((entry) => {
        if (!entry.runtimeStatus || !entry.runKey) return [];
        return [
          {
            activities: entry.runtimeStatus.activities,
            outputsCount: entry.runtimeStatus.outputs.length,
            records:
              runtimePresentationEventsByRunStatusId[
                entry.runtimeStatus.runStatus.id
              ],
            runKey: entry.runKey,
            runStatus: entry.runtimeStatus.runStatus,
            state: entry.runtimeStatus.state,
            waitingForDecision: entry.waitingForDecision,
          },
        ];
      }),
    [entries, runtimePresentationEventsByRunStatusId],
  );
  const localPrefillView = useLocalPrefillProgress({
    clockNowOverride,
    localPrefillContext,
    runs: localPrefillRuns,
    scopeSignature: scopeKeySignature,
    shownRunKey: shownEntry?.runKey,
  });
  const lineCurrent = line.current;
  const displayLineCurrent = useMemo<AgentStatusLineShown | undefined>(() => {
    if (
      !localPrefillView ||
      !lineCurrent ||
      lineCurrent.content.tone !== "live" ||
      !lineCurrent.content.progressKey?.startsWith("prefilling_context:")
    ) {
      return lineCurrent;
    }
    return {
      ...lineCurrent,
      content: {
        ...lineCurrent.content,
        text: t(localPrefillProgressMessages.readingShortLabel),
      },
    };
  }, [lineCurrent, localPrefillView, t]);
  const planSteps = shownEntry?.runtimeStatus?.plan?.steps ?? [];
  const completedPlanSteps = planSteps.filter(
    (step) => step.status === "completed",
  ).length;
  const detailsVisible = Boolean(
    detailsOpen && liveRunControls && shownLiveRun,
  );
  const tuckActivityOnNarrow = Boolean(
    hasBackground && liveRunControls && shownLiveRun,
  );
  const shownWaitingBackground =
    shownEntry && shownLiveRun
      ? shownEntry.runtimeStatus?.waitingBackground
      : undefined;
  const shownWaitingElapsed =
    shownEntry && shownWaitingBackground
      ? waitingElapsedByEntryKey.get(shownEntry.key)
      : undefined;
  const shownWaitingStale = Boolean(shownWaitingElapsed?.isStale);
  const shownLiveRunEvents = shownLiveRun
    ? runtimePresentationEventsByRunStatusId[shownLiveRun.id]
    : undefined;
  const canShowLiveActivityRing = Boolean(
    shownLiveRun && !shownEntry?.waitingForDecision && !shownWaitingStale,
  );
  // LingerX: upgrade the dock leading glyph into the live >_ / Python activity ring
  // while executing shell or Python commands, keeping Activity Sidebar glyphs intact
  // for generic thinking, reading, searching, and runtime phase notices.
  // Depend only on the displayed Run's eligibility and its own event slice so
  // updates to sibling Runs do not re-scan an unchanged Run's presentation log.
  const shownLiveActivityRingKind = useMemo(() => {
    if (!canShowLiveActivityRing || !shownLiveRunEvents?.length) {
      return undefined;
    }
    const kind =
      deriveLiveActivityKindFromPresentationEvents(shownLiveRunEvents);
    return kind === "shell" || kind === "python" ? kind : undefined;
  }, [canShowLiveActivityRing, shownLiveRunEvents]);
  const shownActivity = shownEntry?.runtimeStatus
    ? {
        runStatusId: shownEntry.runtimeStatus.runStatus.id,
        runId: shownEntry.runtimeStatus.runStatus.run_id,
      }
    : undefined;
  const openShownActivity = (focusActivityId?: string) => {
    if (!shownActivity || !shownEntry) return;
    const resolvedFocusId =
      typeof focusActivityId === "string"
        ? focusActivityId
        : shownWaitingBackground?.primaryActivityId;
    if (shownActivity.runId) {
      if (resolvedFocusId) {
        onViewActivity?.(
          shownActivity.runStatusId,
          shownEntry.agent,
          shownActivity.runId,
          resolvedFocusId,
        );
      } else {
        onViewActivity?.(
          shownActivity.runStatusId,
          shownEntry.agent,
          shownActivity.runId,
        );
      }
    } else if (resolvedFocusId) {
      onViewActivity?.(
        shownActivity.runStatusId,
        shownEntry.agent,
        undefined,
        resolvedFocusId,
      );
    } else {
      onViewActivity?.(shownActivity.runStatusId, shownEntry.agent);
    }
  };
  const narrationRoomKey = useMemo(
    () =>
      makeLiveNarrationRoomKey(
        liveRunControls?.tenantId,
        liveRunControls?.roomId,
      ),
    [liveRunControls?.roomId, liveRunControls?.tenantId],
  );
  const subscribeNarration = useCallback(
    (listener: () => void) =>
      subscribeThreadTailNarration(narrationRoomKey, listener),
    [narrationRoomKey],
  );
  const getNarrationSnapshot = useCallback(
    () => getThreadTailNarration(narrationRoomKey),
    [narrationRoomKey],
  );
  const threadTailNarration = useSyncExternalStore(
    subscribeNarration,
    getNarrationSnapshot,
    getNarrationSnapshot,
  );
  const currentDockNarration = displayLineCurrent
    ? statusLineText(displayLineCurrent.content, t)
    : "";
  const narrationDuplicatedByThread = Boolean(
    !shownWaitingStale &&
    isDockNarrationDuplicatedByThread(
      threadTailNarration,
      currentDockNarration,
    ),
  );
  const statusButtonTitle = (() => {
    if (!shownEntry || !displayLineCurrent) return undefined;
    const baseText = statusLineText(displayLineCurrent.content, t);
    const parts: string[] = [
      t(m.labeled, {
        label: shownEntry.agent.display_name,
        value: baseText,
      }),
    ];
    if (shownWaitingElapsed?.durationLabel && !shownWaitingStale) {
      parts.push(
        t(m.waitingBackgroundWaitedFor, {
          duration: shownWaitingElapsed.durationLabel,
        }),
      );
    }
    if (shownWaitingBackground?.fullCommandTooltip) {
      parts.push(shownWaitingBackground.fullCommandTooltip);
    }
    return parts.join(" · ");
  })();
  const agentSelectorItems: ActionMenuItem[] = hasMultipleWorking
    ? [
        ...workingEntries.map((entry) => ({
          icon: (
            <ActorAvatar
              actorId={entry.agent.id}
              kind="agent"
              name={entry.agent.display_name}
              size="micro"
            />
          ),
          label: `${entry.agent.display_name}${entry.key === selectedEntry?.key ? t(m.selectedAgentSuffix) : ""} · ${statusLineText(dockEntryLine(entry, t), t)}`,
          onSelect: () => {
            setMenuOpen(false);
            setSelectedAgentId(entry.key);
          },
        })),
        ...(selectedEntry
          ? [
              {
                label: t(m.autoRotateAll),
                onSelect: () => {
                  setMenuOpen(false);
                  setSelectedAgentId(null);
                },
                separatorBefore: true,
              },
            ]
          : []),
      ]
    : [];

  return (
    <div>
      <div
        className={cn(
          "flex min-h-8 max-w-full flex-wrap items-center gap-x-1 gap-y-1",
          shownWaitingStale &&
            "rounded-lg border border-(--app-status-warning-border)/60 bg-(--app-status-warning-surface) px-2 py-1 text-(--app-status-warning-text) @min-[540px]:py-0.5",
        )}
        data-narration-deduplicated={
          narrationDuplicatedByThread ? "true" : undefined
        }
        data-testid={
          shownWaitingStale ? "room-execution-waiting-bg-stale" : undefined
        }
        data-waiting-background-stale={shownWaitingStale ? "true" : undefined}
      >
        <button
          aria-label={openActivityLabel}
          className={cn(
            "flex min-h-7 flex-1 items-center gap-2 rounded-md px-1 text-left text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:hover:bg-transparent",
            shownWaitingStale
              ? "min-w-[260px] text-(--app-status-warning-text) hover:brightness-95"
              : "min-w-[140px] text-app-muted hover:bg-app-hover",
          )}
          disabled={!shownActivity}
          onClick={() => openShownActivity()}
          title={statusButtonTitle}
          type="button"
        >
          <StatusLineRoll
            className="size-5 shrink-0"
            current={line.current}
            previous={line.previous}
            itemKey={(shown) => shown.id}
            render={(shown) => {
              const entry = entries.find((item) => item.key === shown.id);
              return (
                <ActorAvatar
                  actorId={shown.id}
                  kind="agent"
                  name={entry?.agent.display_name ?? ""}
                  size="xxs"
                />
              );
            }}
          />
          {shownLiveActivityRingKind ? (
            <AgentActivityLoadingRing
              activity={shownLiveActivityRingKind}
              data-testid="dock-activity-ring"
              decorative
              size="compact"
            />
          ) : null}
          {narrationDuplicatedByThread && shownEntry ? (
            <span
              className="min-w-0 flex-1 truncate text-[13px] leading-5 text-app-muted"
              data-testid="dock-compact-agent-label"
            >
              {shownEntry.agent.display_name}
            </span>
          ) : (
            <StatusLineTextRoll
              className="h-[21px] min-w-0 flex-1"
              current={displayLineCurrent}
              hideLeadingIcon={Boolean(shownLiveActivityRingKind)}
              live
              previous={line.previous}
            />
          )}
        </button>
        <div
          className={cn(
            "flex min-w-0 max-w-full shrink-0 flex-wrap items-center justify-end gap-1",
            shownWaitingStale && "ml-auto",
          )}
        >
          <RestartResumePill run={shownLiveRun} />
          <DockQueueAndElapsedBadges
            clockNowOverride={clockNowOverride}
            createdAt={shownLiveRun?.created_at}
            line={shownEntry?.runtimeStatus?.line}
            queued={shownLiveRun?.queued}
            runId={shownLiveRun?.id}
            runQueueAhead={shownLiveRun?.queue_ahead}
          />
          {backgroundChip}
          {hasMultipleWorking ? (
            <span className="shrink-0" ref={menuWrapperRef}>
              <ActionMenu
                buttonClassName="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-muted px-2 text-2xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
                items={agentSelectorItems}
                label={t(m.agentsWorking, { count: workingEntries.length })}
                placement="top-start"
                trigger={
                  <>
                    <span>
                      {t(m.agentsWorking, { count: workingEntries.length })}
                    </span>
                    <Icon icon={ArrowDown01Icon} size={14} />
                  </>
                }
              />
            </span>
          ) : null}
          {liveRunControls && shownLiveRun ? (
            <button
              aria-expanded={detailsVisible}
              aria-label={t(
                detailsVisible
                  ? liveRunCapsuleMessages.collapseDetails
                  : liveRunCapsuleMessages.expandDetails,
              )}
              className={cn(
                "inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
                planSteps.length > 0
                  ? "rounded-full bg-muted px-2 text-2xs font-medium text-foreground tabular-nums hover:bg-accent"
                  : "w-6",
              )}
              onClick={onToggleDetails}
              title={t(
                detailsVisible
                  ? liveRunCapsuleMessages.collapseDetails
                  : liveRunCapsuleMessages.expandDetails,
              )}
              type="button"
            >
              {planSteps.length > 0 ? (
                <span>
                  {t(liveRunCapsuleMessages.stepProgress, {
                    completed: completedPlanSteps,
                    total: planSteps.length,
                  })}
                </span>
              ) : null}
              <Icon
                className={cn(
                  "shrink-0 transition-transform duration-150",
                  detailsVisible && "rotate-180",
                )}
                icon={ArrowDown01Icon}
                size={14}
              />
            </button>
          ) : null}
          {onViewActivity && shownActivity && shownEntry ? (
            <button
              className={cn(
                "shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
                tuckActivityOnNarrow && "@max-[520px]:hidden",
              )}
              onClick={() => openShownActivity()}
              title={t(m.openAgentActivity, {
                name: shownEntry.agent.display_name,
              })}
              type="button"
            >
              {t(m.activity)}
            </button>
          ) : null}
          {shownEntry ? (
            <DockEntryStop
              cancelRoomRun={cancelRoomRun}
              entry={shownEntry}
              scopeKey={scopeKey}
            />
          ) : null}
        </div>
      </div>
      {localPrefillView ? (
        <LocalPrefillProgressPill view={localPrefillView} />
      ) : null}
      {detailsVisible && liveRunControls && shownLiveRun ? (
        <Suspense fallback={null}>
          <LiveRunDetailsPanel
            client={liveRunControls.client}
            now={clockNowOverride}
            onSendSteer={liveRunControls.onSendSteer}
            onViewActivity={
              onViewActivity && shownActivity && shownEntry
                ? openShownActivity
                : undefined
            }
            roomId={liveRunControls.roomId}
            roomKind={liveRunControls.roomKind}
            run={shownLiveRun}
            showNarrowActivityAction={tuckActivityOnNarrow}
            streamedEvents={
              runtimePresentationEventsByRunStatusId[shownLiveRun.id]
            }
            tenantId={liveRunControls.tenantId}
            waitingBackgroundStaleThresholdMs={
              waitingBackgroundStaleThresholdMs
            }
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function DockEntryStop({
  cancelRoomRun,
  entry,
  scopeKey,
}: {
  cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  entry: AgentStreamingDockEntry;
  scopeKey: readonly string[];
}) {
  const { runId, runtimeStatus } = entry;
  if (
    !runId ||
    !cancelRoomRun ||
    !runtimeStatus ||
    !isLiveAgentRunStatus(runtimeStatus)
  )
    return null;
  // The status line keeps Stop mounted, so a new Run gets a new button and
  // request ID; a stop in flight is still found through its Run.
  return (
    <AgentRunStopButton
      cancel={(requestId) => cancelRoomRun(runId, requestId)}
      controlKey={entry.agent.id}
      key={runId}
      runId={runId}
      name={entry.agent.display_name}
      scopeKey={scopeKey}
    />
  );
}

function isTerminalDockStatus(row: AgentRunStatusView): boolean {
  return (
    row.state === "Failed" ||
    row.state === "Stopped" ||
    row.state === "Needs attention"
  );
}

function isTimestampAfter(later: string, earlier: string): boolean {
  const laterMs = Date.parse(later);
  const earlierMs = Date.parse(earlier);
  if (!Number.isNaN(laterMs) && !Number.isNaN(earlierMs)) {
    return laterMs > earlierMs;
  }
  return later > earlier;
}

function latestRunStatusesByAgent(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache | undefined,
  t: Translate,
): AgentRunStatusView[] {
  const latestByAgent = new Map<string, TeamHubRunStatus>();
  for (const runStatus of runStatuses) {
    const current = latestByAgent.get(runStatus.agent.id);
    // A working Run wins over ended ones so its Stop stays reachable; among
    // equals, Run order follows creation, not a delayed update to an older
    // failure.
    const working = isRunWorking(runStatus);
    if (
      !current ||
      (working && !isRunWorking(current)) ||
      (working === isRunWorking(current) &&
        (current.created_at < runStatus.created_at ||
          (current.created_at === runStatus.created_at &&
            current.id < runStatus.id)))
    ) {
      latestByAgent.set(runStatus.agent.id, runStatus);
    }
  }
  // Select before projection: a completed Run may have no displayable history.
  return buildRuntimeTimelineViews({
    cache,
    runStatuses: [...latestByAgent.values()],
    runtimePresentationEventsByRunStatusId,
    t,
  });
}

function isHiddenByRuntimeUpdate(
  row: AgentRunStatusView,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
): boolean {
  if (
    (row.state !== "Failed" && row.state !== "Stopped") ||
    row.unconfirmedFollowUps ||
    row.runStatus.resume_available
  ) {
    return false;
  }
  const agentRuntimeUpdatedAt =
    agentRuntimeUpdatedAtByActorId[row.runStatus.agent.id];
  return Boolean(
    agentRuntimeUpdatedAt &&
    isTimestampAfter(agentRuntimeUpdatedAt, row.runStatus.updated_at),
  );
}

/** Live Runs and Runs awaiting a decision card stay in the status dock above the composer. */
function dockRuntimeStatuses(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache | undefined,
  t: Translate,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
) {
  return latestRunStatusesByAgent(
    runStatuses,
    runtimePresentationEventsByRunStatusId,
    cache,
    t,
  ).flatMap((runtimeStatus) => {
    const waitingForDecision = isRunWaitingOnDecision(
      runtimeStatus.runStatus,
      runtimePresentationEventsByRunStatusId[runtimeStatus.runStatus.id],
      waitingDecisionSince,
    );
    return isLiveAgentRunStatus(runtimeStatus) ||
      (waitingForDecision &&
        !isHiddenByRuntimeUpdate(runtimeStatus, agentRuntimeUpdatedAtByActorId))
      ? [{ runtimeStatus, waitingForDecision }]
      : [];
  });
}

/** Ended Failed/Stopped/Needs-attention Runs render as centered system pills inside the timeline. */
export function timelineTerminalRunStatuses(
  runStatuses: readonly TeamHubRunStatus[],
  runtimePresentationEventsByRunStatusId: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
  cache: RuntimeTimelineViewCache,
  t: Translate,
  agentRuntimeUpdatedAtByActorId: Readonly<Record<string, string>>,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
) {
  return latestRunStatusesByAgent(
    runStatuses,
    runtimePresentationEventsByRunStatusId,
    cache,
    t,
  ).filter((row) => {
    if (isLiveAgentRunStatus(row)) return false;
    if (!isTerminalDockStatus(row)) return false;
    if (
      isRunWaitingOnDecision(
        row.runStatus,
        runtimePresentationEventsByRunStatusId[row.runStatus.id],
        waitingDecisionSince,
      )
    )
      return false;
    return !isHiddenByRuntimeUpdate(row, agentRuntimeUpdatedAtByActorId);
  });
}

function dockEntryLine(
  entry: AgentStreamingDockEntry,
  t: Translate,
): AgentStatusLineContent {
  if (entry.waitingForDecision) {
    return { tone: "waiting", text: t(m.waitingForDecision) };
  }
  return entry.runtimeStatus?.line ?? { tone: "wait" };
}

function statusLineText(content: AgentStatusLineContent, t: Translate) {
  return content.tone === "wait"
    ? runtimeQueueLabel(t, content.queueAhead)
    : content.text;
}

/** The line's text; a long-running Activity's minutes follow it directly. */
function StatusLineText({
  content,
  minutes,
  settled,
}: {
  content: AgentStatusLineContent;
  minutes?: number;
  settled?: boolean;
}) {
  const t = useT();
  if (content.tone === "wait") {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <TypingDots className="text-app-subtle" />
        <span className="min-w-0 truncate leading-4 text-app-subtle tabular-nums">
          {content.queueAhead && content.queueAhead > 0
            ? runtimeQueueLabel(t, content.queueAhead)
            : t(m.starting)}
        </span>
      </span>
    );
  }
  const ended =
    content.tone === "danger" ||
    content.tone === "warn" ||
    content.tone === "waiting";
  const text = (
    <span
      className={cn(
        "block min-w-0 truncate leading-4",
        content.progressKey && "tabular-nums",
        content.tone === "live" &&
          !settled &&
          !content.staleWarning &&
          "town-status-shimmer",
        content.staleWarning && "font-medium text-(--app-status-warning-text)",
        content.tone === "muted" && "text-app-subtle",
        content.tone === "danger" && "text-app-ink",
        (content.tone === "warn" || content.tone === "waiting") &&
          "text-app-muted",
      )}
    >
      {content.text}
    </span>
  );
  // Ended Runs distinguish failure (danger dot) from interruption or waiting
  // (warning dot) without flooding the line in error color.
  if (ended)
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            content.tone === "danger" ? "bg-app-danger" : "bg-app-warning",
            content.tone === "waiting" &&
              "ring-2 ring-(--app-status-warning-border)",
          )}
        />
        {text}
        {content.tone === "danger" ? (
          <span className="shrink-0 leading-4 text-app-muted underline decoration-app-border-strong underline-offset-2">
            {t(m.details)}
          </span>
        ) : null}
      </span>
    );
  if (content.tone === "muted" && content.indicator) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        {content.indicator === "sparkle" ? (
          <Icon
            className="shrink-0 text-app-subtle"
            icon={SparklesIcon}
            size={13}
          />
        ) : content.indicator === "clock" ? (
          <Icon
            className="shrink-0 text-app-subtle"
            icon={Clock01Icon}
            size={13}
          />
        ) : (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-app-subtle/70"
          />
        )}
        {text}
      </span>
    );
  }
  if (content.tone === "live" && content.detail) {
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <span className={cn("min-w-0", !content.staleWarning && "shrink-0")}>
          {text}
        </span>
        <span
          className={cn(
            "min-w-0 truncate font-mono text-[11px] leading-4",
            content.staleWarning
              ? "hidden shrink-0 max-w-[200px] rounded bg-(--app-status-warning-border)/20 px-1.5 py-0.5 leading-3.5 text-(--app-status-warning-text) @min-[620px]:inline-block"
              : "text-app-subtle",
          )}
          data-testid="dock-waiting-bg-command"
        >
          {content.staleWarning ? content.detail : `· ${content.detail}`}
        </span>
      </span>
    );
  }
  if (!minutes) return text;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {text}
      <span className="shrink-0 leading-4 text-app-subtle tabular-nums">
        · {t(m.elapsedMinutes, { minutes })}
      </span>
    </span>
  );
}

/** The current glyph and both text layers share one layout during a roll. */
function StatusLineTextRoll({
  className,
  current,
  hideLeadingIcon = false,
  live = false,
  previous,
}: {
  className: string;
  current?: AgentStatusLineShown;
  hideLeadingIcon?: boolean;
  live?: boolean;
  previous?: AgentStatusLineShown;
}) {
  const currentKey = current ? `${current.id}:${current.key}` : undefined;
  const previousKey = previous ? `${previous.id}:${previous.key}` : undefined;
  const currentStaleWarning = Boolean(
    current?.content.tone === "live" && current.content.staleWarning,
  );
  const currentLiveIcon =
    current?.content.tone === "live"
      ? currentStaleWarning
        ? Alert02Icon
        : hideLeadingIcon
          ? undefined
          : current.content.iconKind
            ? toolAppearance(current.content.iconKind).glyph
            : current.content.indicator === "clock"
              ? Clock01Icon
              : Loading03Icon
      : undefined;

  return (
    <span
      aria-live={live ? "polite" : undefined}
      className={cn("flex min-w-0 items-center gap-[7px]", className)}
      role={live ? "status" : undefined}
    >
      {currentLiveIcon ? (
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex size-[15px] shrink-0 items-center justify-center",
            currentStaleWarning
              ? "text-(--app-status-warning-text)"
              : "text-app-activity-muted",
          )}
          data-dock-live-icon={currentStaleWarning ? "stale-warning" : "live"}
        >
          <Icon icon={currentLiveIcon} size={14} />
        </span>
      ) : null}
      <span className="grid min-w-0 flex-1 grid-cols-1 self-stretch overflow-hidden">
        {previous && previousKey !== currentKey ? (
          <span
            aria-hidden="true"
            className="town-status-roll-out pointer-events-none col-start-1 row-start-1 flex min-w-0 items-center"
            key={`out:${previousKey}`}
          >
            <StatusLineText
              content={previous.content}
              minutes={previous.minutes}
              settled={previous.settled}
            />
          </span>
        ) : null}
        {current ? (
          <span
            className="town-status-roll-in col-start-1 row-start-1 flex min-w-0 items-center"
            key={`in:${currentKey}`}
          >
            <StatusLineText
              content={current.content}
              minutes={current.minutes}
              settled={current.settled}
            />
          </span>
        ) : null}
      </span>
    </span>
  );
}
