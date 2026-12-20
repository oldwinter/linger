import { TaskTerminalButton } from "@/features/herdr-core/task-terminal-button";
import {
  AlarmClockIcon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Flag01Icon,
  Message01Icon,
  PlayIcon,
  StopIcon,
} from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  lazy,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import { createPath, useLocation, useNavigate } from "react-router";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import { createSourceJumpState } from "@/features/rooms/source-jump";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import type {
  TeamHubNeedsYouDecisionItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import {
  ExternalLinkChips,
  formatWakeSource,
} from "@/features/work-items/work-item-external-links";
import {
  tenantWorkItemTargetQueryOptions,
  tenantWorkItemTimelineQueryOptions,
  useCreateWorkItemComment,
  useUpdateWorkItem,
  useWorkItemTransition,
} from "@/features/work-items/work-item-queries";
import { TaskBudget } from "@/features/work-items/task-budget";
import { taskBudgetMessages as budgetMessages } from "@/features/work-items/task-budget.messages";
import { isManagedTaskRunning } from "@/features/work-items/work-item-transitions";
import { updateFailureMessage } from "@/features/work-items/work-item-failure";
import { WorkItemSupplementalSections } from "@/features/work-items/work-item-close-guard";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { useCancelRoomBackgroundTask } from "../../chat/use-room-background-tasks";
import { AgentTaskCloseGuardBanner } from "./agent-task-close-guard-banner";
import { AgentTaskDecisionCard } from "./agent-task-decision-card";
import {
  type AgentSidebarEntry,
  type AgentSidebarSnoozePreset,
  classifyAgentSidebarGroup,
  computeAgentSidebarSnoozeUntil,
  formatCompactFutureTime,
  formatCompactRelativeTime,
} from "./agent-task-sidebar-model";
import { agentTaskSidebarMessages as m } from "./agent-task-sidebar.messages";
import { AgentTaskStatusIcon } from "./agent-task-status-icon";

const TaskConversationDialog = lazy(() =>
  import("../adapters/task-conversation-dialog").then((module) => ({
    default: module.TaskConversationDialog,
  })),
);

interface AgentTaskItemDetailProps {
  alwaysShowJumpToRoom?: boolean;
  currentActorId?: string;
  entry: AgentSidebarEntry;
  index: number;
  nowMs: number;
  onBack: () => void;
  onJumpToRoom?: (roomId: string, messageId?: string) => void;
  onOpenItem?: (workItemId: string) => void;
  onStep?: (delta: -1 | 1) => void;
  roomId: string;
  tenantId: string;
  total: number;
}

const DESCRIPTION_COLLAPSE_THRESHOLD = 280;

export function AgentTaskItemDetail({
  alwaysShowJumpToRoom = false,
  currentActorId,
  entry,
  index,
  nowMs,
  onBack,
  onJumpToRoom,
  onOpenItem,
  onStep,
  roomId,
  tenantId,
  total,
}: AgentTaskItemDetailProps) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const { client } = useTeamHubRuntime();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const paneRef = useRef<HTMLDivElement>(null);
  const [descriptionExpanded, setDescriptionExpanded] = useState(false);
  const [commentBody, setCommentBody] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [closeGuardBlock, setCloseGuardBlock] = useState<{
    error: TeamHubError;
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
  } | null>(null);
  const [inspectTaskOpen, setInspectTaskOpen] = useState(false);
  const [stoppingTask, setStoppingTask] = useState(false);

  useEffect(() => {
    setCloseGuardBlock(null);
    setActionError(null);
  }, [entry.item.id]);

  const detailQuery = useQuery({
    ...tenantWorkItemTargetQueryOptions(client, tenantId, entry.item.id),
    initialData: entry.item,
  });
  const timelineQuery = useQuery(
    tenantWorkItemTimelineQueryOptions(client, tenantId, entry.item.id),
  );

  const item: TeamHubWorkItem = detailQuery.data ?? entry.item;
  const group = classifyAgentSidebarGroup(item, entry.decisions.length > 0);
  const snoozedUntil =
    item.state === "resolved"
      ? null
      : item.snoozed_until && Date.parse(item.snoozed_until) > nowMs
        ? item.snoozed_until
        : entry.snoozedUntil;
  const isClosed = item.state === "resolved";
  const taskRunning = isManagedTaskRunning(item);

  const transition = useWorkItemTransition(tenantId, item.id);
  const updateItem = useUpdateWorkItem(tenantId, item.id);
  const createComment = useCreateWorkItemComment(tenantId, item.id);
  const cancelTask = useCancelRoomBackgroundTask({
    client,
    roomId: item.origin_room_id ?? roomId,
    tenantId,
  });

  useEffect(() => {
    const node = paneRef.current;
    if (!node) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event) || event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        document.querySelector(
          "dialog[open], [role='dialog']:not(dialog), [role='menu']",
        )
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onBack();
    };
    node.addEventListener("keydown", handleKeyDown);
    return () => node.removeEventListener("keydown", handleKeyDown);
  }, [onBack]);

  async function runTransition(
    nextState: TeamHubWorkItem["state"],
    resolution?: NonNullable<TeamHubWorkItem["resolution"]>,
    forceOpts?: { force: true; forceReason: string },
  ) {
    setActionError(null);
    try {
      await transition.mutateAsync({
        expectedVersion: item.version,
        force: forceOpts?.force,
        forceReason: forceOpts?.forceReason,
        resolution,
        state: nextState,
      });
      setCloseGuardBlock(null);
    } catch (err) {
      if (
        nextState === "resolved" &&
        err instanceof TeamHubError &&
        err.code === "WORK_ITEM_HAS_OPEN_WORK"
      ) {
        setCloseGuardBlock({ error: err, resolution });
        return;
      }
      setActionError(updateFailureMessage(err, t));
    }
  }

  async function runSnooze(preset: AgentSidebarSnoozePreset) {
    setActionError(null);
    try {
      await updateItem.mutateAsync({
        expectedVersion: item.version,
        snoozedUntil: computeAgentSidebarSnoozeUntil(preset),
      });
    } catch (err) {
      setActionError(
        err instanceof Error && err.message ? err.message : t(m.mutationFailed),
      );
    }
  }

  async function clearSnooze() {
    setActionError(null);
    try {
      await updateItem.mutateAsync({
        clearSnooze: true,
        expectedVersion: item.version,
      });
    } catch (err) {
      setActionError(
        err instanceof Error && err.message ? err.message : t(m.mutationFailed),
      );
    }
  }

  async function handleCommentSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = commentBody.trim();
    if (!trimmed || createComment.isPending) return;
    setActionError(null);
    try {
      await createComment.mutateAsync({
        body: trimmed,
        idempotencyKey: createTeamHubIdempotencyKey(),
      });
      setCommentBody("");
      void queryClient.invalidateQueries({
        queryKey: ["teamhub", tenantId, "work-items", "room"],
      });
    } catch (err) {
      setActionError(
        err instanceof Error && err.message ? err.message : t(m.commentFailed),
      );
    }
  }

  const statusMenuItems: ActionMenuItem[] = [
    {
      disabled: taskRunning || item.state === "open",
      icon: <AgentTaskStatusIcon group="planned" />,
      label: t(m.statusOpen),
      onSelect: () => void runTransition("open"),
    },
    {
      disabled: taskRunning || item.state === "in_progress",
      icon: <AgentTaskStatusIcon group="in_progress" />,
      label: t(m.statusInProgress),
      onSelect: () => void runTransition("in_progress"),
    },
    {
      disabled: taskRunning || item.state === "waiting",
      icon: <AgentTaskStatusIcon group="waiting" />,
      label: t(m.statusWaiting),
      onSelect: () => void runTransition("waiting"),
    },
    {
      disabled:
        taskRunning ||
        (item.state === "resolved" && item.resolution === "completed"),
      icon: <AgentTaskStatusIcon group="closed" resolution="completed" />,
      label: t(m.statusCompleted),
      onSelect: () => void runTransition("resolved", "completed"),
      separatorBefore: true,
    },
    {
      disabled:
        taskRunning ||
        (item.state === "resolved" && item.resolution === "not_planned"),
      icon: <AgentTaskStatusIcon group="closed" resolution="not_planned" />,
      label: t(m.statusNotPlanned),
      onSelect: () => void runTransition("resolved", "not_planned"),
    },
  ];

  const snoozeMenuItems: ActionMenuItem[] = [
    {
      label: t(m.snoozeLaterToday),
      onSelect: () => void runSnooze("later_today"),
    },
    {
      label: t(m.snoozeTomorrow),
      onSelect: () => void runSnooze("tomorrow"),
    },
    {
      label: t(m.snoozeNextWeek),
      onSelect: () => void runSnooze("next_week"),
    },
    ...(snoozedUntil
      ? [
          {
            label: t(m.snoozeClear),
            onSelect: () => void clearSnooze(),
            separatorBefore: true,
          },
        ]
      : []),
  ];

  const jumpRoomId = item.work_room_id ?? item.origin_room_id;
  const canJumpToRoom = Boolean(
    jumpRoomId && (alwaysShowJumpToRoom || jumpRoomId !== roomId),
  );
  const description = item.description.trim();
  const isLongDescription = description.length > DESCRIPTION_COLLAPSE_THRESHOLD;
  const shownDescription =
    isLongDescription && !descriptionExpanded
      ? `${description.slice(0, DESCRIPTION_COLLAPSE_THRESHOLD).trimEnd()}…`
      : description;
  const timelineItems = timelineQuery.data ?? [];

  const statusText = (() => {
    if (group === "needs_you") return t(m.statusNeedsYou);
    if (item.state === "resolved") {
      if (item.resolution === "failed") return t(m.statusFailed);
      if (item.resolution === "not_planned") return t(m.statusNotPlanned);
      if (item.resolution === "duplicate") return t(m.statusDuplicate);
      return t(m.statusCompleted);
    }
    if (item.state === "in_progress") return t(m.statusInProgress);
    if (item.state === "waiting") return t(m.statusWaiting);
    return t(m.statusOpen);
  })();

  const taskExecutionLabel = (() => {
    if (item.task_execution?.reason_code === "budget_exhausted")
      return t(budgetMessages.paused);
    switch (item.task_execution?.status) {
      case "running":
        return t(m.managedTaskRunning);
      case "waiting_for_approval":
        return t(m.managedTaskWaitingApproval);
      case "idle":
        return t(m.managedTaskIdle);
      case "failed":
        return t(m.managedTaskFailed);
      case "canceled":
        return t(m.managedTaskCanceled);
      default:
        return null;
    }
  })();

  return (
    <div
      className="flex min-h-0 flex-1 flex-col outline-none"
      data-testid="agent-task-item-detail"
      ref={paneRef}
      tabIndex={-1}
    >
      {/* Top back bar & prev/next item stepping */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2.5 py-2">
        <button
          className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={onBack}
          type="button"
        >
          <Icon icon={ArrowLeft01Icon} size={14} />
          <span>{t(m.backToList)}</span>
        </button>

        {total > 1 && onStep ? (
          <div className="flex items-center gap-1 text-xs text-muted-foreground">
            <span className="px-1 tabular-nums">
              {t(m.itemPosition, { index: index + 1, total })}
            </span>
            <button
              aria-label={t(m.previousItem)}
              className="flex size-6 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
              disabled={index <= 0}
              onClick={() => onStep(-1)}
              type="button"
            >
              <Icon icon={ArrowLeft01Icon} size={13} />
            </button>
            <button
              aria-label={t(m.nextItem)}
              className="flex size-6 items-center justify-center rounded-md transition-colors hover:bg-accent hover:text-foreground disabled:opacity-35"
              disabled={index >= total - 1}
              onClick={() => onStep(1)}
              type="button"
            >
              <Icon icon={ArrowRight01Icon} size={13} />
            </button>
          </div>
        ) : null}
      </div>

      {/* Scrollable detail body */}
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3.5 py-3">
        {/* Title & number */}
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <AgentTaskStatusIcon
              group={group}
              muted={Boolean(snoozedUntil)}
              resolution={item.resolution}
            />
            <span className="tabular-nums font-medium">#{item.number}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">
              {formatCompactRelativeTime(item.updated_at, nowMs, locale)}
            </span>
          </div>
          <h2 className="break-words text-[15px] leading-5 font-semibold text-foreground">
            {item.title}
          </h2>

          {/* Action toolbar: status switcher, snooze, close/reopen, jump to room */}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <TaskTerminalButton item={item} />
            <ActionMenu
              buttonClassName="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-card px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              items={statusMenuItems}
              label={t(m.changeStatus)}
              placement="bottom-start"
              trigger={
                <>
                  <AgentTaskStatusIcon
                    group={group}
                    muted={Boolean(snoozedUntil)}
                    resolution={item.resolution}
                  />
                  <span>{statusText}</span>
                  <Icon
                    className="text-muted-foreground"
                    icon={ArrowDown01Icon}
                    size={12}
                  />
                </>
              }
            />

            {!isClosed ? (
              <ActionMenu
                buttonClassName="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
                items={snoozeMenuItems}
                label={t(m.snoozeMenu)}
                placement="bottom-start"
                trigger={
                  <>
                    <Icon icon={AlarmClockIcon} size={13} />
                    <span>{t(m.snoozeMenu)}</span>
                  </>
                }
              />
            ) : null}

            {!isClosed || !taskRunning ? (
              <button
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
                data-voice-close="true"
                disabled={transition.isPending}
                onClick={() =>
                  void (isClosed
                    ? runTransition("in_progress")
                    : runTransition("resolved", "completed"))
                }
                type="button"
              >
                <Icon
                  icon={isClosed ? PlayIcon : CheckmarkCircle02Icon}
                  size={13}
                />
                <span>{t(isClosed ? m.reopenItem : m.closeItem)}</span>
              </button>
            ) : null}

            {canJumpToRoom && jumpRoomId ? (
              <button
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                onClick={() => {
                  const jumpMessageId =
                    jumpRoomId === item.origin_room_id
                      ? item.origin_message_id
                      : undefined;
                  if (onJumpToRoom) {
                    onJumpToRoom(jumpRoomId, jumpMessageId);
                  } else {
                    const base = `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(jumpRoomId)}/chat`;
                    if (jumpMessageId) {
                      const targetPath = `${base}?message=${encodeURIComponent(jumpMessageId)}`;
                      void navigate(targetPath, {
                        replace: createPath(location) === targetPath,
                        state: createSourceJumpState(),
                      });
                    } else {
                      void navigate(base);
                    }
                  }
                }}
                type="button"
              >
                <Icon icon={Message01Icon} size={12} />
                <span className="max-w-32 truncate">
                  {item.origin_room_name
                    ? t(m.jumpToRoom, { room: item.origin_room_name })
                    : t(m.jumpToChat)}
                </span>
                <Icon icon={ArrowUpRight01Icon} size={12} />
              </button>
            ) : null}
          </div>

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
              onOpenItem={onOpenItem}
            />
          ) : null}

          {actionError ? (
            <p className="text-xs text-[var(--app-danger)]" role="alert">
              {actionError}
            </p>
          ) : null}
        </div>

        <WorkItemSupplementalSections item={item} onOpenItem={onOpenItem} />

        {/* Linked Personal Goal badge */}
        {item.goal_id && item.goal_title ? (
          <div className="flex items-center gap-2 rounded-lg border border-border/80 bg-muted/40 px-2.5 py-1.5 text-xs">
            <Icon
              className="shrink-0 text-muted-foreground"
              icon={Flag01Icon}
              size={13}
            />
            <span className="shrink-0 text-muted-foreground">
              {t(m.goalLabel)}
            </span>
            <span className="min-w-0 truncate font-medium text-foreground">
              {item.goal_title}
            </span>
          </div>
        ) : null}

        {/* Waiting / Snoozed banner + active_automations wake dependencies */}
        {item.state === "waiting" ||
        snoozedUntil ||
        (Array.isArray(item.active_automations) &&
          item.active_automations.length > 0) ? (
          <div className="flex flex-col gap-1.5 rounded-lg border border-border/80 bg-muted/40 px-2.5 py-2 text-xs">
            {item.state === "waiting" ? (
              <div className="flex items-start gap-1.5 text-foreground">
                <Icon
                  className="mt-0.5 shrink-0 text-muted-foreground"
                  icon={Clock01Icon}
                  size={13}
                />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-foreground">
                    {item.wait_reason || t(m.waitingBannerTitle)}
                  </p>
                  {item.wake_source ? (
                    <p className="mt-0.5 text-muted-foreground">
                      {t(m.wakeSourceLabel)}:{" "}
                      {formatWakeSource(item.wake_source, t)}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}
            {Array.isArray(item.active_automations) &&
            item.active_automations.length > 0 ? (
              <div
                className="flex flex-col gap-1"
                data-testid="work-item-active-automations"
              >
                <span className="text-[11px] font-medium text-muted-foreground">
                  {t(m.wakeAutomationsHeading)}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {item.active_automations
                    .filter(
                      (auto) => auto != null && typeof auto.id === "string",
                    )
                    .map((auto) => (
                      <button
                        className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        data-testid={`work-item-active-automation-${auto.id}`}
                        key={auto.id}
                        onClick={() =>
                          void navigate(
                            `/t/${encodeURIComponent(tenantId)}/automations`,
                          )
                        }
                        type="button"
                      >
                        <span
                          aria-hidden="true"
                          className={`size-1.5 shrink-0 rounded-full ${
                            auto.enabled
                              ? "bg-(--app-status-success-text)"
                              : "bg-muted-foreground/50"
                          }`}
                        />
                        <Icon
                          className="shrink-0 text-muted-foreground"
                          icon={
                            auto.cadence_kind === "once_wait"
                              ? AlarmClockIcon
                              : Clock01Icon
                          }
                          size={11}
                        />
                        <span className="truncate">{auto.name}</span>
                        {!auto.enabled ? (
                          <span className="shrink-0 text-muted-foreground">
                            · {t(m.wakeAutomationPaused)}
                          </span>
                        ) : auto.next_run_at ? (
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            ·{" "}
                            {formatCompactFutureTime(
                              auto.next_run_at,
                              nowMs,
                              locale,
                            )}
                          </span>
                        ) : null}
                      </button>
                    ))}
                </div>
              </div>
            ) : null}
            {snoozedUntil ? (
              <div className="flex items-center justify-between gap-2 text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <Icon icon={AlarmClockIcon} size={12} />
                  <span>
                    {t(m.snoozedUntilBanner, {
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
                  {t(m.snoozeClear)}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Inline Needs You decision cards */}
        {entry.decisions.length > 0 ? (
          <section
            aria-label={t(m.pendingDecisionsHeading)}
            className="flex flex-col gap-2"
          >
            <h3 className="text-xs font-medium text-muted-foreground">
              {t(m.pendingDecisionsHeading)}
            </h3>
            {entry.decisions.map((decision) => (
              <AgentTaskDecisionCard
                currentActorId={currentActorId}
                decision={decision}
                key={decision.decision_id}
                tenantId={tenantId}
              />
            ))}
          </section>
        ) : null}

        {/* Description / Goal contract */}
        <section className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">
            {t(m.descriptionLabel)}
          </h3>
          {description ? (
            <div>
              <p className="whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground/90">
                {shownDescription}
              </p>
              {isLongDescription ? (
                <button
                  className="mt-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => setDescriptionExpanded((open) => !open)}
                  type="button"
                >
                  {t(descriptionExpanded ? m.showLessText : m.showMoreText)}
                </button>
              ) : null}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t(m.descriptionEmpty)}
            </p>
          )}
        </section>

        {/* Linked work: managed Task execution & external links */}
        {item.task_execution || (item.external_links?.length ?? 0) > 0 ? (
          <section className="flex flex-col gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              {t(m.linkedWorkHeading)}
            </h3>
            {item.task_execution && taskExecutionLabel ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-card px-2.5 py-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <AgentTaskStatusIcon
                    group={
                      item.task_execution.status === "waiting_for_approval"
                        ? "needs_you"
                        : item.task_execution.status === "running"
                          ? "in_progress"
                          : "closed"
                    }
                    resolution={
                      item.task_execution.status === "failed"
                        ? "failed"
                        : item.task_execution.status === "canceled"
                          ? "not_planned"
                          : "completed"
                    }
                  />
                  <span className="truncate font-medium text-foreground">
                    {taskExecutionLabel}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    className="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    onClick={() => setInspectTaskOpen(true)}
                    type="button"
                  >
                    {t(m.inspectRun)}
                  </button>
                  {taskRunning ? (
                    <button
                      aria-label={t(m.stopRun)}
                      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-[var(--app-danger)] transition-colors hover:bg-[var(--app-danger-hover)] disabled:opacity-50"
                      disabled={stoppingTask}
                      onClick={() => {
                        setStoppingTask(true);
                        void cancelTask(item.id).finally(() =>
                          setStoppingTask(false),
                        );
                      }}
                      type="button"
                    >
                      <Icon icon={StopIcon} size={12} />
                      <span>{t(m.stopRun)}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {item.task_execution ? (
              <TaskBudget key={item.id} taskId={item.id} tenantId={tenantId} />
            ) : null}
            {(item.external_links?.length ?? 0) > 0 ? (
              <ExternalLinkChips className="mt-0" links={item.external_links} />
            ) : null}
          </section>
        ) : null}

        {/* Activity timeline & comments */}
        <section
          aria-label={t(m.activityHeading)}
          className="flex flex-col gap-2"
        >
          <h3 className="text-xs font-medium text-muted-foreground">
            {t(m.activityHeading)}
          </h3>
          {timelineQuery.isPending ? (
            <p className="text-xs text-muted-foreground" role="status">
              {t(commonMessages.loading)}
            </p>
          ) : timelineItems.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t(m.activityEmpty)}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {timelineItems.map((timelineEntry) => {
                if (timelineEntry.type === "comment") {
                  const { comment } = timelineEntry;
                  if (comment.deleted_at) return null;
                  return (
                    <li
                      className="rounded-lg border border-border/70 bg-card/70 px-2.5 py-2 text-xs"
                      key={`comment:${comment.id}`}
                    >
                      <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        <span className="truncate font-medium text-foreground/85">
                          {comment.author.display_name}
                        </span>
                        <span className="shrink-0 tabular-nums">
                          {formatCompactRelativeTime(
                            comment.created_at,
                            nowMs,
                            locale,
                          )}
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap break-words text-[13px] leading-5 text-foreground">
                        {comment.body}
                      </p>
                    </li>
                  );
                }
                const { activity } = timelineEntry;
                const activityText = (() => {
                  switch (activity.kind) {
                    case "created":
                      return t(m.activityCreated);
                    case "state_transitioned":
                      return t(m.activityStateChanged, {
                        state: activity.to_state ?? "",
                      });
                    case "metadata_updated":
                      return t(m.activityUpdated);
                    case "assignment_added":
                    case "assignment_removed":
                      return t(m.activityAssigned);
                    case "archived":
                      return t(m.activityArchived);
                    case "unarchived":
                      return t(m.activityUnarchived);
                    case "waiting_watchdog_notified": {
                      const note =
                        typeof activity.details?.note === "string"
                          ? activity.details.note
                          : "";
                      return note || t(m.activityWaitingWatchdog);
                    }
                    default:
                      return t(m.activityUpdated);
                  }
                })();
                return (
                  <li
                    className="flex items-baseline justify-between gap-2 px-1 text-xs text-muted-foreground"
                    key={`activity:${activity.id}`}
                  >
                    <span className="min-w-0 break-words">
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
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      {/* Compact comment composer pinned to bottom of detail view */}
      <form
        className="shrink-0 border-t border-border/60 bg-sidebar/40 px-3 py-2.5"
        onSubmit={(event) => void handleCommentSubmit(event)}
      >
        <div className="flex items-end gap-1.5 rounded-lg border border-border bg-background px-2 py-1.5 focus-within:ring-1 focus-within:ring-ring">
          <textarea
            aria-label={t(m.commentLabel)}
            className="max-h-24 min-h-[28px] min-w-0 flex-1 resize-none bg-transparent text-xs leading-5 text-foreground placeholder:text-app-placeholder focus:outline-none"
            disabled={createComment.isPending}
            onChange={(event) => setCommentBody(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposition(event)) return;
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            placeholder={t(m.commentPlaceholder)}
            rows={1}
            value={commentBody}
          />
          <button
            className="shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-40"
            data-voice-risk="never"
            disabled={!commentBody.trim() || createComment.isPending}
            type="submit"
          >
            {t(m.commentSend)}
          </button>
        </div>
      </form>

      {inspectTaskOpen ? (
        <Suspense fallback={null}>
          <TaskConversationDialog
            onClose={() => setInspectTaskOpen(false)}
            originRoomId={item.origin_room_id ?? roomId}
            taskId={item.id}
            tenantId={tenantId}
            title={item.title}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

/** Detail view when opening a standalone Needs You decision not yet tied to a Work Item. */
export function AgentTaskStandaloneDecisionDetail({
  agentName,
  currentActorId,
  decision,
  onBack,
  onJumpToRoom,
  tenantId,
}: {
  agentName: string;
  currentActorId?: string;
  decision: TeamHubNeedsYouDecisionItem;
  onBack: () => void;
  onJumpToRoom?: (roomId: string, messageId?: string) => void;
  tenantId: string;
}) {
  const { t } = useTranslation();

  return (
    <div
      className="flex min-h-0 flex-1 flex-col outline-none"
      data-testid="agent-task-decision-detail"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2.5 py-2">
        <button
          className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          onClick={onBack}
          type="button"
        >
          <Icon icon={ArrowLeft01Icon} size={14} />
          <span>{t(m.backToList)}</span>
        </button>
        {onJumpToRoom && decision.room_id ? (
          <button
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => onJumpToRoom(decision.room_id, decision.message_id)}
            type="button"
          >
            <Icon icon={Message01Icon} size={12} />
            <span className="max-w-32 truncate">
              {decision.room_name
                ? t(m.jumpToRoom, { room: decision.room_name })
                : t(m.jumpToChat)}
            </span>
            <Icon icon={ArrowUpRight01Icon} size={12} />
          </button>
        ) : null}
      </div>
      <div className="workspace-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-3">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <AgentTaskStatusIcon group="needs_you" />
            <span>{t(m.standaloneDecisionTitle)}</span>
          </div>
          <h2 className="text-[15px] leading-5 font-semibold text-foreground">
            {decision.card.title}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t(m.standaloneDecisionHint, { name: agentName })}
          </p>
        </div>
        <AgentTaskDecisionCard
          currentActorId={currentActorId}
          decision={decision}
          onResolved={onBack}
          tenantId={tenantId}
        />
      </div>
    </div>
  );
}
