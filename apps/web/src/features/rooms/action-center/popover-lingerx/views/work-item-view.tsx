import {
  AlarmClockIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Clock01Icon,
  Flag01Icon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { showToast } from "@/components/ui/toast-store";
import { TaskTerminalButton } from "@/features/herdr-core/task-terminal-button";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { teamHubErrorText } from "@/features/teamhub/teamhub-error-text";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubNeedsYouDecisionItem,
  TeamHubRoomListItem,
  TeamHubWorkItem,
  TeamHubWorkItemTimelineEntry,
} from "@/features/teamhub/teamhub-types";
import { TaskBudget } from "@/features/work-items/task-budget";
import { taskBudgetMessages as budgetMessages } from "@/features/work-items/task-budget.messages";
import { useTaskActivities } from "@/features/work-items/use-task-activities";
import { WorkItemSupplementalSections } from "@/features/work-items/work-item-close-guard";
import {
  ExternalLinkChips,
  formatWakeSource,
} from "@/features/work-items/work-item-external-links";
import { updateFailureMessage } from "@/features/work-items/work-item-failure";
import {
  tenantWorkItemTargetQueryOptions,
  tenantWorkItemTimelineQueryOptions,
  useCreateWorkItemComment,
  useUpdateWorkItem,
  useWorkItemTransition,
} from "@/features/work-items/work-item-queries";
import {
  drawerStatusKey,
  drawerStatusOptions,
  isManagedTaskRunning,
} from "@/features/work-items/work-item-transitions";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { formatSafeUiError } from "@/lib/safe-error-detail";

import { MessageMarkdown } from "../../../chat/message-markdown";
import { useCancelRoomBackgroundTask } from "../../../chat/use-room-background-tasks";
import { useInterfaceMode } from "../../../interface-mode/workspace-context";
import { ActorAvatar } from "../../../members/actor-avatar";
import { selectPrimaryActiveTaskRun } from "../../../runtime-status/background-task-status-derive";
import { TaskConversationRun } from "../../../task-sidebar/adapters/task-conversation-dialog";
import { AgentTaskCloseGuardBanner } from "../../../task-sidebar/agent-task-sidebar/agent-task-close-guard-banner";
import { AgentTaskDecisionCard } from "../../../task-sidebar/agent-task-sidebar/agent-task-decision-card";
import {
  type AgentSidebarGroupId,
  type AgentSidebarSnoozePreset,
  classifyAgentSidebarGroup,
  computeAgentSidebarSnoozeUntil,
  formatCompactFutureTime,
  formatCompactRelativeTime,
} from "../../../task-sidebar/agent-task-sidebar/agent-task-sidebar-model";
import { agentTaskSidebarMessages as sm } from "../../../task-sidebar/agent-task-sidebar/agent-task-sidebar.messages";
import { AgentTaskStatusIcon } from "../../../task-sidebar/agent-task-sidebar/agent-task-status-icon";
import { roomDisplayName } from "../../action-center-room-avatar";
import { liveCenterWorkItemsQueryKey } from "../../live-center-model";
import { needsYouInboxQueryKey } from "../../use-needs-you-inbox";
import {
  ActivityPopoverComposer,
  type ActivityPopoverComposerSubmitPayload,
} from "../activity-popover-composer";
import {
  clearPendingSuggestionNoteRetry,
  usePendingSuggestionNoteRetry,
} from "../activity-popover-drafts";
import { formatPopoverError } from "../activity-popover-types";
import { activityPopoverMessages as pm } from "../activity-popover.messages";
import { PopoverMessageTimeline } from "../popover-message-timeline";
import {
  buildPopoverRoomReplyPayload,
  sendPopoverRoomMessage,
  usePopoverRoomMessages,
} from "../use-popover-room-messages";

const DESCRIPTION_COLLAPSE_THRESHOLD = 420;
// Work Item comment mutations now emit real-time TeamHub SSE `work_item.changed`
// (and `room` / `work-items` invalidation hints), so keep only a low-frequency
// disconnect-safety fallback poll.
const WORK_ITEM_TIMELINE_FALLBACK_POLL_MS = 60_000;

export interface WorkItemPopoverViewProps {
  readonly activeRoomId?: string;
  readonly currentActorId?: string;
  readonly decisions: readonly TeamHubNeedsYouDecisionItem[];
  readonly dictationRoomId?: string;
  readonly fallbackItem?: TeamHubWorkItem;
  readonly itemKey: string;
  readonly nowMs: number;
  readonly onDecisionSubmitted?: () => void;
  readonly onJumpToRoom: (roomId: string, messageId?: string) => void;
  readonly onOpenWorkItem: (workItemId: string) => void;
  readonly roomsById: ReadonlyMap<string, TeamHubRoomListItem>;
  readonly snoozedUntil?: string | null;
  readonly tenantId: string;
  readonly workItemId: string;
}

type MergedTimelineEntry =
  | {
      readonly item: TeamHubWorkItemTimelineEntry;
      readonly key: string;
      readonly kind: "timeline";
      readonly timestamp: number;
    }
  | {
      readonly key: string;
      readonly kind: "room_message";
      readonly message: TeamHubMessage;
      readonly timestamp: number;
    };

function statusGroupForOption(
  state: TeamHubWorkItem["state"],
): AgentSidebarGroupId {
  switch (state) {
    case "in_progress":
      return "in_progress";
    case "waiting":
      return "waiting";
    case "resolved":
      return "closed";
    default:
      return "planned";
  }
}

export function WorkItemPopoverView({
  activeRoomId,
  currentActorId,
  decisions,
  dictationRoomId,
  fallbackItem,
  itemKey,
  nowMs,
  onDecisionSubmitted,
  onJumpToRoom,
  onOpenWorkItem,
  roomsById,
  snoozedUntil: initialSnoozedUntil,
  tenantId,
  workItemId,
}: WorkItemPopoverViewProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const interfaceMode = useInterfaceMode();
  const isSimpleMode = Boolean(interfaceMode?.simple);

  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const [taskRunExpanded, setTaskRunExpanded] = useState(true);
  const [actionErrorState, setActionErrorState] = useState<
    | {
        readonly fallback: string;
        readonly kind: "error";
        readonly error: unknown;
      }
    | { readonly kind: "message"; readonly text: string }
    | null
  >(null);
  const [stoppingTask, setStoppingTask] = useState(false);
  const [retryingPendingNote, setRetryingPendingNote] = useState(false);
  const transitionInFlightRef = useRef(new Set<string>());
  const snoozeInFlightRef = useRef(new Set<string>());
  const stoppingTaskRef = useRef(new Set<string>());
  const retryingPendingNoteRef = useRef(new Set<string>());
  const pendingSuggestionNote = usePendingSuggestionNoteRetry(workItemId);
  const [closeGuardBlock, setCloseGuardBlock] = useState<{
    error: TeamHubError;
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
  } | null>(null);

  useEffect(() => {
    setDescriptionExpanded(false);
    setActionErrorState(null);
    setCloseGuardBlock(null);
  }, [workItemId]);

  const actionError =
    actionErrorState === null
      ? null
      : actionErrorState.kind === "message"
        ? formatSafeUiError(
            { message: actionErrorState.text },
            t(sm.mutationFailed),
          )
        : isSimpleMode
          ? actionErrorState.fallback
          : actionErrorState.error instanceof TeamHubError
            ? formatSafeUiError(
                actionErrorState.error,
                teamHubErrorText(actionErrorState.error, t),
              )
            : formatSafeUiError(
                actionErrorState.error,
                formatPopoverError(
                  actionErrorState.error,
                  actionErrorState.fallback,
                  true,
                ),
              );

  const detailQuery = useQuery({
    ...tenantWorkItemTargetQueryOptions(client, tenantId, workItemId),
    initialData: fallbackItem,
  });

  const timelineQuery = useQuery({
    ...tenantWorkItemTimelineQueryOptions(client, tenantId, workItemId),
    refetchInterval: WORK_ITEM_TIMELINE_FALLBACK_POLL_MS,
    refetchIntervalInBackground: false,
  });

  const item = detailQuery.data ?? fallbackItem;
  const hasManagedExecution = Boolean(item?.task_execution);
  const taskRunning = item ? isManagedTaskRunning(item) : false;

  const isRunningManagedTask = Boolean(
    item && item.kind === "task" && isManagedTaskRunning(item),
  );
  // While a managed task is running, strictly route replies to its work_room_id
  // and never fall back to origin_room_id if work_room_id has not loaded yet.
  const wakeRoomId = item
    ? isRunningManagedTask
      ? item.work_room_id || undefined
      : (item.origin_room_id ?? item.work_room_id)
    : undefined;
  const wakeRoom = wakeRoomId ? roomsById.get(wakeRoomId) : undefined;
  const wakeRoomLabel = wakeRoom
    ? roomDisplayName(wakeRoom)
    : item?.origin_room_name || t(pm.assistantFallback);

  const roomMessages = usePopoverRoomMessages({
    activeRoomId,
    aroundMessageId:
      wakeRoomId && wakeRoomId === item?.origin_room_id
        ? item?.origin_message_id
        : undefined,
    enabled: Boolean(wakeRoomId),
    limit: 16,
    roomId: wakeRoomId,
    tenantId,
    windowSize: 6,
  });

  const taskActivities = useTaskActivities({
    enabled: hasManagedExecution && Boolean(item),
    taskId: workItemId,
    tenantId,
  });
  const activeRunStatus = useMemo(
    () =>
      selectPrimaryActiveTaskRun(taskActivities.runStatuses) ??
      taskActivities.runStatuses.at(-1),
    [taskActivities.runStatuses],
  );

  const transition = useWorkItemTransition(tenantId, workItemId);
  const updateItem = useUpdateWorkItem(tenantId, workItemId);
  const createComment = useCreateWorkItemComment(tenantId, workItemId);
  const cancelTask = useCancelRoomBackgroundTask({
    client,
    roomId: item?.origin_room_id ?? wakeRoomId ?? "",
    tenantId,
  });

  const mergedTimeline = useMemo<MergedTimelineEntry[]>(() => {
    const entries: MergedTimelineEntry[] = [];
    for (const entry of timelineQuery.data ?? []) {
      if (entry.type === "comment" && entry.comment.deleted_at) continue;
      const iso =
        entry.type === "comment"
          ? entry.comment.created_at
          : entry.activity.occurred_at;
      entries.push({
        item: entry,
        key:
          entry.type === "comment"
            ? `comment:${entry.comment.id}`
            : `activity:${entry.activity.id}`,
        kind: "timeline",
        timestamp: Date.parse(iso) || 0,
      });
    }
    for (const msg of roomMessages.messages) {
      entries.push({
        key: `room-msg:${msg.id}`,
        kind: "room_message",
        message: msg,
        timestamp: Date.parse(msg.created_at) || 0,
      });
    }
    return entries.sort((left, right) => left.timestamp - right.timestamp);
  }, [roomMessages.messages, timelineQuery.data]);

  if (!item) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 py-10 text-xs text-muted-foreground">
        {detailQuery.isPending ? t(commonMessages.loading) : t(pm.itemNotFound)}
      </div>
    );
  }

  const group = classifyAgentSidebarGroup(item, decisions.length > 0);
  const snoozedUntil =
    item.state === "resolved"
      ? null
      : item.snoozed_until && Date.parse(item.snoozed_until) > nowMs
        ? item.snoozed_until
        : (initialSnoozedUntil ?? null);
  const isClosed = item.state === "resolved";
  const primaryAssignee = item.assignees?.[0]?.actor;

  const statusText = (() => {
    if (group === "needs_you") return t(sm.statusNeedsYou);
    if (item.state === "resolved") {
      if (item.resolution === "failed") return t(sm.statusFailed);
      if (item.resolution === "not_planned") return t(sm.statusNotPlanned);
      if (item.resolution === "duplicate") return t(sm.statusDuplicate);
      return t(sm.statusCompleted);
    }
    if (item.state === "in_progress") return t(sm.statusInProgress);
    if (item.state === "waiting") return t(sm.statusWaiting);
    return t(sm.statusOpen);
  })();

  const currentStatusKey = drawerStatusKey(item.state, item.resolution);
  const legalStatusOptions = drawerStatusOptions(item, t);
  const statusMenuItems: ActionMenuItem[] = legalStatusOptions.map((option) => {
    const isCurrent = option.value === currentStatusKey;
    return {
      checked: isCurrent,
      disabled: taskRunning || transition.isPending || isCurrent,
      icon: (
        <AgentTaskStatusIcon
          group={statusGroupForOption(option.state)}
          resolution={option.resolution}
        />
      ),
      id: option.value,
      label: option.label,
      onSelect: () => void runTransition(option.state, option.resolution),
      separatorBefore:
        option.state === "resolved" && option.resolution === "completed",
    };
  });

  const snoozeMenuItems: ActionMenuItem[] = [
    {
      label: t(sm.snoozeLaterToday),
      onSelect: () => void runSnooze("later_today"),
    },
    {
      label: t(sm.snoozeTomorrow),
      onSelect: () => void runSnooze("tomorrow"),
    },
    {
      label: t(sm.snoozeNextWeek),
      onSelect: () => void runSnooze("next_week"),
    },
    ...(snoozedUntil
      ? [
          {
            label: t(sm.snoozeClear),
            onSelect: () => void clearSnooze(),
            separatorBefore: true,
          },
        ]
      : []),
  ];

  async function runTransition(
    nextState: TeamHubWorkItem["state"],
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>,
    forceOpts?: { force: true; forceReason: string },
  ) {
    if (!item || transitionInFlightRef.current.has(item.id)) return;
    const targetId = item.id;
    transitionInFlightRef.current.add(targetId);
    setActionErrorState(null);
    try {
      await transition.mutateAsync({
        expectedVersion: item.version,
        force: forceOpts?.force,
        forceReason: forceOpts?.forceReason,
        resolution,
        state: nextState,
      });
      setCloseGuardBlock(null);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: liveCenterWorkItemsQueryKey(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: needsYouInboxQueryKey(tenantId),
        }),
      ]);
    } catch (err) {
      if (
        nextState === "resolved" &&
        err instanceof TeamHubError &&
        err.code === "WORK_ITEM_HAS_OPEN_WORK"
      ) {
        setCloseGuardBlock({ error: err, resolution });
        return;
      }
      setActionErrorState({
        kind: "message",
        text: formatSafeUiError(
          { message: updateFailureMessage(err, t) },
          t(sm.mutationFailed),
        ),
      });
    } finally {
      transitionInFlightRef.current.delete(targetId);
    }
  }

  async function runSnooze(preset: AgentSidebarSnoozePreset) {
    if (!item || snoozeInFlightRef.current.has(item.id)) return;
    const targetId = item.id;
    snoozeInFlightRef.current.add(targetId);
    setActionErrorState(null);
    try {
      await updateItem.mutateAsync({
        expectedVersion: item.version,
        snoozedUntil: computeAgentSidebarSnoozeUntil(preset),
      });
      void queryClient.invalidateQueries({
        queryKey: liveCenterWorkItemsQueryKey(tenantId),
      });
    } catch (err) {
      setActionErrorState({
        error: err,
        fallback: t(sm.mutationFailed),
        kind: "error",
      });
    } finally {
      snoozeInFlightRef.current.delete(targetId);
    }
  }

  async function clearSnooze() {
    if (!item || snoozeInFlightRef.current.has(item.id)) return;
    const targetId = item.id;
    snoozeInFlightRef.current.add(targetId);
    setActionErrorState(null);
    try {
      await updateItem.mutateAsync({
        clearSnooze: true,
        expectedVersion: item.version,
      });
      void queryClient.invalidateQueries({
        queryKey: liveCenterWorkItemsQueryKey(tenantId),
      });
    } catch (err) {
      setActionErrorState({
        error: err,
        fallback: t(sm.mutationFailed),
        kind: "error",
      });
    } finally {
      snoozeInFlightRef.current.delete(targetId);
    }
  }

  async function handleStopManagedTask() {
    if (!item || stoppingTask || stoppingTaskRef.current.has(item.id)) return;
    const targetId = item.id;
    stoppingTaskRef.current.add(targetId);
    setActionErrorState(null);
    setStoppingTask(true);
    try {
      await cancelTask(targetId);
    } catch (err) {
      setActionErrorState({
        error: err,
        fallback: t(sm.mutationFailed),
        kind: "error",
      });
    } finally {
      setStoppingTask(false);
      stoppingTaskRef.current.delete(targetId);
    }
  }

  async function handleRetryPendingSuggestionNote() {
    if (
      !item ||
      !pendingSuggestionNote ||
      retryingPendingNote ||
      retryingPendingNoteRef.current.has(item.id)
    ) {
      return;
    }
    const targetId = item.id;
    retryingPendingNoteRef.current.add(targetId);
    setActionErrorState(null);
    setRetryingPendingNote(true);
    try {
      await createComment.mutateAsync({
        body: pendingSuggestionNote.body,
        idempotencyKey: pendingSuggestionNote.idempotencyKey,
      });
      clearPendingSuggestionNoteRetry(targetId);
      showToast({ message: t(pm.suggestionNoteRetrySuccess), tone: "neutral" });
      await Promise.all([
        timelineQuery.refetch(),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        }),
      ]);
    } catch (err) {
      setActionErrorState({
        error: err,
        fallback: t(sm.mutationFailed),
        kind: "error",
      });
    } finally {
      setRetryingPendingNote(false);
      retryingPendingNoteRef.current.delete(targetId);
    }
  }

  function handleDiscardPendingSuggestionNote() {
    if (!item) return;
    clearPendingSuggestionNoteRetry(item.id);
  }

  async function handleComposerSubmit(
    payload: ActivityPopoverComposerSubmitPayload,
  ) {
    if (!item) return;
    setActionErrorState(null);

    if (payload.noteOnly) {
      const finalBody = payload.body.trim();
      const idempotencyKey = payload.resolveIdempotencyKey({
        body: finalBody,
        kind: "work_item_comment",
        targetId: item.id,
      });
      await createComment.mutateAsync({
        body: finalBody,
        idempotencyKey,
      });
      await Promise.all([
        timelineQuery.refetch(),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        }),
      ]);
      return;
    }

    const destinationRoomId = payload.targetRoomId ?? wakeRoomId;
    if (!destinationRoomId) {
      const finalBody = payload.body.trim();
      const idempotencyKey = payload.resolveIdempotencyKey({
        body: finalBody,
        kind: "work_item_comment",
        targetId: item.id,
      });
      await createComment.mutateAsync({
        body: finalBody,
        idempotencyKey,
      });
      await Promise.all([
        timelineQuery.refetch(),
        queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        }),
      ]);
      return;
    }

    const destinationRoom = roomsById.get(destinationRoomId) ?? wakeRoom;
    const targetsOriginRoom =
      !isRunningManagedTask && destinationRoomId === item.origin_room_id;
    const contextMessageIds =
      targetsOriginRoom && item.origin_message_id
        ? [item.origin_message_id]
        : undefined;

    const { body, mentions } = buildPopoverRoomReplyPayload({
      body: payload.body,
      hasContextMessage: Boolean(contextMessageIds?.length),
      preferredAgent: primaryAssignee,
      room: destinationRoom,
      workItemNumber: targetsOriginRoom ? item.number : undefined,
    });

    const idempotencyKey = payload.resolveIdempotencyKey({
      attachmentIds: payload.attachments.map((att) => att.clientId),
      body,
      contextMessageIds,
      kind: "room_message",
      mentionIds: mentions.map((mention) => mention.id),
      targetId: destinationRoomId,
    });

    await sendPopoverRoomMessage({
      attachments: payload.attachments,
      body,
      client,
      contextMessageIds,
      idempotencyKey,
      mentions,
      queryClient,
      roomId: destinationRoomId,
      tenantId,
    });

    showToast({ message: t(pm.replySentToast), tone: "neutral" });
    void roomMessages.refetch();
  }

  const description = item.description.trim();
  const isLongDescription = description.length > DESCRIPTION_COLLAPSE_THRESHOLD;
  const shownDescription =
    isLongDescription && !descriptionExpanded
      ? `${description.slice(0, DESCRIPTION_COLLAPSE_THRESHOLD).trimEnd()}…`
      : description;

  const taskExecutionLabel = (() => {
    if (item.task_execution?.reason_code === "budget_exhausted") {
      return t(budgetMessages.paused);
    }
    switch (item.task_execution?.status) {
      case "running":
        return t(sm.managedTaskRunning);
      case "waiting_for_approval":
        return t(sm.managedTaskWaitingApproval);
      case "idle":
        return t(sm.managedTaskIdle);
      case "failed":
        return t(sm.managedTaskFailed);
      case "canceled":
        return t(sm.managedTaskCanceled);
      default:
        return null;
    }
  })();

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="activity-popover-work-item-view"
    >
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        {/* Title & interactive status pill bar */}
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground">
              #{item.number}
            </span>
            <ActionMenu
              buttonClassName={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
                group === "needs_you"
                  ? "border-app-warning/40 bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                  : group === "in_progress"
                    ? "border-app-success/35 bg-(--app-status-success-surface) text-(--app-status-success-text)"
                    : "border-border bg-app-surface-soft text-foreground hover:bg-accent",
              )}
              captureEscape
              items={statusMenuItems}
              label={t(sm.changeStatus)}
              placement="bottom-start"
              trigger={
                <>
                  <AgentTaskStatusIcon
                    group={group}
                    muted={Boolean(snoozedUntil)}
                    resolution={item.resolution}
                  />
                  <span>{statusText}</span>
                  {!taskRunning ? (
                    <Icon
                      className="opacity-70"
                      icon={ArrowDown01Icon}
                      size={12}
                    />
                  ) : null}
                </>
              }
              triggerTestId="activity-popover-status-trigger"
            />

            {!isClosed ? (
              <ActionMenu
                buttonClassName="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                captureEscape
                items={snoozeMenuItems}
                label={t(sm.snoozeMenu)}
                placement="bottom-start"
                trigger={
                  <>
                    <Icon icon={AlarmClockIcon} size={12} />
                    <span>{t(sm.snoozeMenu)}</span>
                  </>
                }
              />
            ) : null}

            {!isSimpleMode ? <TaskTerminalButton item={item} /> : null}

            <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
              {formatCompactRelativeTime(item.updated_at, nowMs, locale)}
            </span>
          </div>

          <h3 className="text-[16px] leading-6 font-semibold tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">
            {item.title}
          </h3>

          {closeGuardBlock ? (
            <AgentTaskCloseGuardBanner
              error={closeGuardBlock.error}
              isSubmitting={transition.isPending}
              onDismiss={() => setCloseGuardBlock(null)}
              onForceClose={(reason) =>
                void runTransition("resolved", closeGuardBlock.resolution, {
                  force: true,
                  forceReason: reason,
                })
              }
              onOpenItem={onOpenWorkItem}
            />
          ) : null}

          {actionError ? (
            <p
              className="rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {actionError}
            </p>
          ) : null}
        </div>

        {/* Pending decisions take top priority */}
        {decisions.length > 0 ? (
          <section
            aria-label={t(sm.pendingDecisionsHeading)}
            className="flex flex-col gap-2"
          >
            <h4 className="text-xs font-medium text-muted-foreground">
              {t(sm.pendingDecisionsHeading)}
            </h4>
            {decisions.map((decision) => (
              <AgentTaskDecisionCard
                currentActorId={currentActorId}
                decision={decision}
                key={decision.decision_id}
                onRefreshed={() => void roomMessages.refetch()}
                onResolved={onDecisionSubmitted}
                tenantId={tenantId}
              />
            ))}
          </section>
        ) : null}

        {/* Waiting / Snoozed / Wake automations banner */}
        {item.state === "waiting" ||
        snoozedUntil ||
        (Array.isArray(item.active_automations) &&
          item.active_automations.length > 0) ? (
          <div className="flex flex-col gap-1.5 rounded-xl border border-border/80 bg-app-surface-soft/55 px-3 py-2.5 text-xs">
            {item.state === "waiting" ? (
              <div className="flex items-start gap-2 text-foreground">
                <Icon
                  className="mt-0.5 shrink-0 text-muted-foreground"
                  icon={Clock01Icon}
                  size={13}
                />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground">
                    {item.wait_reason || t(sm.waitingBannerTitle)}
                  </p>
                  {item.wake_source ? (
                    <p className="mt-0.5 text-muted-foreground">
                      {t(sm.wakeSourceLabel)}:{" "}
                      {formatWakeSource(item.wake_source, t)}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

            {Array.isArray(item.active_automations) &&
            item.active_automations.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {item.active_automations
                  .filter((auto) => auto != null && typeof auto.id === "string")
                  .map((auto) => (
                    <button
                      className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent"
                      key={auto.id}
                      onClick={() =>
                        void navigate(
                          `/t/${encodeURIComponent(tenantId)}/automations`,
                        )
                      }
                      type="button"
                    >
                      <Icon icon={Clock01Icon} size={11} />
                      <span className="truncate">{auto.name}</span>
                    </button>
                  ))}
              </div>
            ) : null}

            {snoozedUntil ? (
              <div className="flex items-center justify-between gap-2 text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <Icon icon={AlarmClockIcon} size={12} />
                  <span>
                    {t(sm.snoozedUntilBanner, {
                      when: formatCompactFutureTime(
                        snoozedUntil,
                        nowMs,
                        locale,
                      ),
                    })}
                  </span>
                </span>
                <button
                  className="font-medium text-foreground hover:underline"
                  disabled={updateItem.isPending}
                  onClick={() => void clearSnooze()}
                  type="button"
                >
                  {t(sm.snoozeClear)}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Rich Markdown description */}
        {description ? (
          <section className="flex flex-col gap-1.5">
            <h4 className="text-xs font-medium text-muted-foreground">
              {t(sm.descriptionLabel)}
            </h4>
            <div className="rounded-xl border border-border/75 bg-card/85 px-3.5 py-2.5 text-[13px] leading-5 text-foreground">
              <MessageMarkdown
                authorKind="agent"
                body={shownDescription}
                readOnlyReferences
              />
              {isLongDescription ? (
                <button
                  className="mt-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => setDescriptionExpanded((open) => !open)}
                  type="button"
                >
                  {t(descriptionExpanded ? sm.showLessText : sm.showMoreText)}
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        <WorkItemSupplementalSections item={item} onOpenItem={onOpenWorkItem} />

        {item.goal_id && item.goal_title ? (
          <div className="flex items-center gap-2 rounded-lg border border-border/80 bg-app-surface-soft/50 px-3 py-2 text-xs">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={Flag01Icon}
              size={13}
            />
            <span className="shrink-0 text-muted-foreground">
              {t(sm.goalLabel)}
            </span>
            <span className="min-w-0 truncate font-medium text-foreground">
              {item.goal_title}
            </span>
          </div>
        ) : null}

        {/* Embedded managed Task live execution trajectory */}
        {item.task_execution && taskExecutionLabel ? (
          <section className="flex flex-col gap-2 rounded-xl border border-border/80 bg-card/90 p-3">
            <div className="flex items-center justify-between gap-2">
              <button
                aria-expanded={taskRunExpanded}
                className="flex min-w-0 items-center gap-2 text-left text-xs font-medium text-foreground"
                data-voice-close={taskRunExpanded ? "true" : undefined}
                onClick={() => setTaskRunExpanded((open) => !open)}
                type="button"
              >
                <Icon
                  className="shrink-0 text-muted-foreground"
                  icon={taskRunExpanded ? ArrowDown01Icon : ArrowRight01Icon}
                  size={13}
                />
                <StatusPill tone={taskRunning ? "success" : "neutral"}>
                  {taskExecutionLabel}
                </StatusPill>
                <span className="truncate text-muted-foreground">
                  {t(
                    taskRunExpanded ? pm.hideLiveProgress : pm.showLiveProgress,
                  )}
                </span>
              </button>
              {taskRunning ? (
                <button
                  aria-label={t(sm.stopRun)}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2 text-xs font-medium text-(--app-status-danger-text) transition-colors hover:bg-(--app-status-danger-surface) disabled:opacity-50"
                  disabled={stoppingTask}
                  onClick={() => void handleStopManagedTask()}
                  type="button"
                >
                  <Icon icon={StopIcon} size={12} />
                  <span>{t(sm.stopRun)}</span>
                </button>
              ) : null}
            </div>

            {!isSimpleMode ? (
              <TaskBudget key={item.id} taskId={item.id} tenantId={tenantId} />
            ) : null}

            {taskRunExpanded && activeRunStatus && taskActivities.roomId ? (
              <div className="border-t border-border/60 pt-2">
                <TaskConversationRun
                  execution={taskActivities.execution.data}
                  messages={roomMessages.messages}
                  onSelectMessage={(messageId, targetRoomId) =>
                    onJumpToRoom(
                      targetRoomId ?? taskActivities.roomId!,
                      messageId,
                    )
                  }
                  roomId={taskActivities.roomId}
                  runStatus={activeRunStatus}
                  tenantId={tenantId}
                />
              </div>
            ) : null}
          </section>
        ) : null}

        {!isSimpleMode && (item.external_links?.length ?? 0) > 0 ? (
          <ExternalLinkChips className="mt-0" links={item.external_links} />
        ) : null}

        {/* Unified timeline: Work Item comments, activities & linked chat messages */}
        <section
          aria-label={t(pm.timelineHeading)}
          className="flex flex-col gap-2"
        >
          <h4 className="text-xs font-medium text-muted-foreground">
            {t(pm.timelineHeading)}
          </h4>

          {timelineQuery.isPending && mergedTimeline.length === 0 ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(commonMessages.loading)}
            </p>
          ) : mergedTimeline.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t(sm.activityEmpty)}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {mergedTimeline.map((entry) => {
                if (entry.kind === "room_message") {
                  return (
                    <PopoverMessageTimeline
                      currentActorId={currentActorId}
                      key={entry.key}
                      messages={[entry.message]}
                      nowMs={nowMs}
                      tenantId={tenantId}
                    />
                  );
                }

                if (entry.item.type === "comment") {
                  const { comment } = entry.item;
                  const authorKind =
                    comment.author.kind === "agent" ? "agent" : "human";
                  return (
                    <div
                      className="rounded-xl border border-border/75 bg-card/85 px-3 py-2 text-xs"
                      data-testid={`activity-popover-comment-${comment.id}`}
                      key={entry.key}
                    >
                      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <ActorAvatar
                            actorId={comment.author.id}
                            kind={authorKind}
                            name={comment.author.display_name}
                            showTitle={false}
                            size="micro"
                          />
                          <span className="truncate font-medium text-foreground/85">
                            {comment.author.display_name}
                          </span>
                        </div>
                        <span className="shrink-0 tabular-nums">
                          {formatCompactRelativeTime(
                            comment.created_at,
                            nowMs,
                            locale,
                          )}
                        </span>
                      </div>
                      <div className="min-w-0 text-[13px] leading-5 text-foreground [overflow-wrap:anywhere]">
                        <MessageMarkdown
                          authorKind={authorKind}
                          body={comment.body}
                          readOnlyReferences
                        />
                      </div>
                    </div>
                  );
                }

                const { activity } = entry.item;
                const activityText = (() => {
                  switch (activity.kind) {
                    case "created":
                      return t(sm.activityCreated);
                    case "state_transitioned":
                      return t(sm.activityStateChanged, {
                        state: activity.to_state ?? "",
                      });
                    case "metadata_updated":
                      return t(sm.activityUpdated);
                    case "assignment_added":
                    case "assignment_removed":
                      return t(sm.activityAssigned);
                    case "archived":
                      return t(sm.activityArchived);
                    case "unarchived":
                      return t(sm.activityUnarchived);
                    case "waiting_watchdog_notified": {
                      const note =
                        typeof activity.details?.note === "string"
                          ? activity.details.note
                          : "";
                      return note || t(sm.activityWaitingWatchdog);
                    }
                    default:
                      return t(sm.activityUpdated);
                  }
                })();

                return (
                  <div
                    className="flex items-baseline justify-between gap-2 px-1 py-0.5 text-xs text-muted-foreground"
                    key={entry.key}
                  >
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="font-medium text-foreground/80">
                        {activity.actor.display_name}
                      </span>{" "}
                      {activityText}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums">
                      {formatCompactRelativeTime(
                        activity.occurred_at,
                        nowMs,
                        locale,
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {pendingSuggestionNote ? (
        <div
          className="flex shrink-0 flex-col gap-2 border-t border-app-warning/35 bg-(--app-status-warning-surface) px-4 py-2.5 text-xs text-(--app-status-warning-text)"
          data-testid="activity-popover-suggestion-retry-hint"
          role="alert"
        >
          <p className="leading-4">{t(pm.suggestionNoteRetryHint)}</p>
          <p
            className="line-clamp-3 rounded-md border border-app-warning/25 bg-card/85 px-2.5 py-1.5 text-foreground [overflow-wrap:anywhere]"
            data-testid="activity-popover-suggestion-retry-preview"
          >
            {pendingSuggestionNote.body}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              className="inline-flex h-6.5 items-center rounded-md bg-foreground px-2.5 text-[11px] font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
              data-testid="activity-popover-suggestion-retry-send"
              disabled={retryingPendingNote}
              onClick={() => void handleRetryPendingSuggestionNote()}
              type="button"
            >
              {t(pm.suggestionRetryNoteButton)}
            </button>
            <button
              className="inline-flex h-6.5 items-center rounded-md border border-border bg-card px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
              data-testid="activity-popover-suggestion-retry-discard"
              data-voice-risk="never"
              disabled={retryingPendingNote}
              onClick={handleDiscardPendingSuggestionNote}
              type="button"
            >
              {t(pm.suggestionNoteRetryDiscard)}
            </button>
          </div>
        </div>
      ) : null}

      {/* Bottom dual-mode composer: default wakes linked chat, optional "Note only" */}
      <ActivityPopoverComposer
        attachmentRoomId={wakeRoomId}
        canSendToRoom={Boolean(wakeRoomId)}
        dictationRoomId={dictationRoomId ?? wakeRoomId}
        helperHint={
          isRunningManagedTask
            ? wakeRoomId
              ? t(pm.composerWakeRunningTaskHint)
              : t(pm.runningTaskRoomLoading)
            : wakeRoomId
              ? t(pm.composerReplyToChatHint, { target: wakeRoomLabel })
              : t(pm.composerNoteOnlyHint)
        }
        itemKey={itemKey}
        noteOnlyHelperHint={t(pm.composerNoteOnlyHint)}
        onSubmit={handleComposerSubmit}
        placeholder={t(pm.composerPlaceholderChat)}
        placeholderNoteOnly={t(pm.composerPlaceholderNote)}
        showNoteOnlyToggle
        targetRoomId={wakeRoomId}
        tenantId={tenantId}
      />
    </div>
  );
}
