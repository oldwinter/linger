import {
  ArrowDown01Icon,
  Cancel01Icon,
  StopIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
} from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { roomListMessages as m } from "./room-list.messages";
import type { TenantRunningTask } from "./use-room-activity";
import { workingDuration } from "./working-duration";
import {
  formatTaskElapsed,
  type FinishedRun,
  type RecentlyCompletedTask,
  type WorkingNowRoom,
  type WorkingPhase,
} from "./working-now";

const MAX_BADGE_PREVIEW_TASKS = 5;
const POPOVER_WIDTH_PX = 288;
const POPOVER_GAP_PX = 8;
const POPOVER_VIEWPORT_MARGIN_PX = 12;
const HOVER_CLOSE_DELAY_MS = 120;

interface PopoverCoords {
  left: number;
  top: number;
}

function computePreviewCoords(
  trigger: HTMLElement,
  measured?: { height: number; width: number },
): PopoverCoords {
  const rect = trigger.getBoundingClientRect();
  const viewportWidth =
    typeof window !== "undefined" ? window.innerWidth : 1024;
  const viewportHeight =
    typeof window !== "undefined" ? window.innerHeight : 768;
  const maxWidth = Math.max(
    160,
    viewportWidth - POPOVER_VIEWPORT_MARGIN_PX * 2,
  );
  const popoverWidth = Math.min(measured?.width || POPOVER_WIDTH_PX, maxWidth);
  const maxHeight = Math.max(
    120,
    viewportHeight - POPOVER_VIEWPORT_MARGIN_PX * 2,
  );
  const popoverHeight = Math.min(measured?.height || 240, maxHeight);
  const preferRight = rect.right + POPOVER_GAP_PX;
  const fitsRight =
    preferRight + popoverWidth + POPOVER_VIEWPORT_MARGIN_PX <= viewportWidth;
  const left = fitsRight
    ? preferRight
    : Math.max(
        POPOVER_VIEWPORT_MARGIN_PX,
        Math.min(
          rect.left,
          viewportWidth - popoverWidth - POPOVER_VIEWPORT_MARGIN_PX,
        ),
      );
  const preferredTop = fitsRight ? rect.top - 4 : rect.bottom + POPOVER_GAP_PX;
  const maxTop = Math.max(
    POPOVER_VIEWPORT_MARGIN_PX,
    viewportHeight - popoverHeight - POPOVER_VIEWPORT_MARGIN_PX,
  );
  const top = Math.max(
    POPOVER_VIEWPORT_MARGIN_PX,
    Math.min(preferredTop, maxTop),
  );
  return { left, top };
}

/**
 * Compact pulsing micro-badge for a sidebar Room row with one or more running
 * background Tasks. Hovering or focusing opens a portal preview card listing
 * each Task's title, executing Agent, live elapsed time, and latest step.
 */
export function RoomRunningTasksBadge({
  now,
  onSurfaceAccent = false,
  roomName,
  tasks,
}: {
  now: number;
  onSurfaceAccent?: boolean;
  roomName: string;
  tasks: readonly TenantRunningTask[];
}) {
  const t = useT();
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const [portalContainer, setPortalContainer] = useState<Element | null>(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openPreview = useCallback(() => {
    clearCloseTimer();
    if (triggerRef.current) {
      setCoords(computePreviewCoords(triggerRef.current));
      setPortalContainer(
        triggerRef.current.closest("dialog[open]") ?? document.body,
      );
    }
    setOpen(true);
  }, [clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) return;
    const { height, width } = popoverRef.current.getBoundingClientRect();
    const next = computePreviewCoords(triggerRef.current, { height, width });
    setCoords((current) =>
      current && current.left === next.left && current.top === next.top
        ? current
        : next,
    );
  }, [open, tasks.length]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    const handleResize = () => {
      if (!triggerRef.current) return;
      const measured = popoverRef.current?.getBoundingClientRect();
      setCoords(
        computePreviewCoords(
          triggerRef.current,
          measured
            ? { height: measured.height, width: measured.width }
            : undefined,
        ),
      );
    };
    const handleScroll = (event: Event) => {
      if (
        event.target instanceof Node &&
        popoverRef.current?.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", handleResize);
    window.addEventListener("scroll", handleScroll, {
      capture: true,
      passive: true,
    });
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [open]);

  if (tasks.length === 0) return null;

  const allWaitingApproval = tasks.every(
    (task) => task.status === "waiting_for_approval",
  );
  const visibleTasks = tasks.slice(0, MAX_BADGE_PREVIEW_TASKS);
  const extraCount = tasks.length - visibleTasks.length;
  const badgeAria = t(m.runningTasksBadgeAria, {
    count: tasks.length,
    name: roomName,
  });

  const handleBlur = (event: FocusEvent<HTMLElement>) => {
    const nextTarget = event.relatedTarget;
    if (
      nextTarget instanceof Node &&
      (triggerRef.current?.contains(nextTarget) ||
        popoverRef.current?.contains(nextTarget))
    ) {
      return;
    }
    setOpen(false);
  };

  return (
    <>
      <button
        aria-describedby={open ? popoverId : undefined}
        aria-expanded={open}
        aria-label={badgeAria}
        className={cn(
          "inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-1.5 text-2xs leading-none font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          allWaitingApproval
            ? onSurfaceAccent
              ? "border-(--app-status-warning-border) bg-card/90 text-(--app-status-warning-text)"
              : "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
            : onSurfaceAccent
              ? "border-(--app-status-success-border) bg-card/90 text-(--app-status-success-text)"
              : "border-(--app-status-success-border) bg-(--app-status-success-surface) text-(--app-status-success-text)",
        )}
        data-testid="room-running-tasks-badge"
        onBlur={handleBlur}
        onClick={(event) => {
          event.stopPropagation();
          if (open) setOpen(false);
          else openPreview();
        }}
        onFocus={openPreview}
        onMouseEnter={openPreview}
        onMouseLeave={scheduleClose}
        ref={triggerRef}
        type="button"
      >
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 shrink-0 rounded-full motion-safe:animate-pulse",
            allWaitingApproval ? "bg-app-warning" : "bg-app-success",
          )}
        />
        <span>{tasks.length > 99 ? "99+" : tasks.length}</span>
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              className="workspace-scrollbar fixed z-50 max-h-[calc(100dvh-24px)] w-72 max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl border border-border bg-popover p-2.5 text-foreground shadow-lg"
              data-testid="room-running-tasks-popover"
              id={popoverId}
              onBlur={handleBlur}
              onMouseEnter={clearCloseTimer}
              onMouseLeave={scheduleClose}
              ref={popoverRef}
              role="tooltip"
              style={
                coords ? { left: coords.left, top: coords.top } : undefined
              }
            >
              <div className="mb-1.5 flex items-center gap-1.5 text-2xs font-semibold text-app-muted">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full motion-safe:animate-pulse",
                    allWaitingApproval ? "bg-app-warning" : "bg-app-success",
                  )}
                />
                <span>
                  {t(m.runningTasksPreviewTitle, { count: tasks.length })}
                </span>
              </div>
              <ul className="space-y-1.5">
                {visibleTasks.map((task) => {
                  const elapsed = formatTaskElapsed(task.started_at, now);
                  const waiting = task.status === "waiting_for_approval";
                  return (
                    <li
                      className="rounded-lg bg-app-surface-soft/70 px-2 py-1.5"
                      key={task.task_id}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="truncate text-xs font-medium text-foreground">
                          {task.title}
                        </span>
                        {elapsed ? (
                          <span className="shrink-0 text-2xs text-app-muted tabular-nums">
                            {elapsed}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-app-muted">
                        {task.assignee_name ? (
                          <span className="truncate">{task.assignee_name}</span>
                        ) : null}
                        {waiting ? (
                          <span className="rounded-full bg-(--app-status-warning-surface) px-1.5 py-0.5 text-(--app-status-warning-text)">
                            {t(m.pulseWaitingApproval)}
                          </span>
                        ) : null}
                      </div>
                      {task.latest_summary ? (
                        <p className="mt-1 line-clamp-2 text-2xs leading-4 text-app-muted">
                          {task.latest_summary}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {extraCount > 0 ? (
                <p className="mt-1.5 text-2xs text-app-muted">
                  {t(m.runningTasksMore, { count: extraCount })}
                </p>
              ) : null}
            </div>,
            // Stay inside an open top-layer <dialog> (mobile drawer) so the
            // popover is never painted behind it or made inert.
            portalContainer?.isConnected ? portalContainer : document.body,
          )
        : null}
    </>
  );
}

/**
 * Single-line expandable Live Task Pulse rendered above Another Me.
 * Zero height when idle; collapses to one compact summary row when active;
 * expands in place to show incremental progress cards and quick controls
 * without echoing chat previews, plus 60-second ephemeral completion notices.
 */
export function WorkingNowStrip({
  cancelingTaskIds,
  cancelError,
  clockNow,
  clockSince,
  finished = [],
  onCancelTask,
  onDismissCompleted,
  onNavigate,
  pendingConfirmCount = 0,
  recentlyCompleted = [],
  roomNamesById,
  rooms,
  runningTasks = [],
  tenantId,
}: {
  cancelingTaskIds?: ReadonlySet<string>;
  cancelError?: string | null;
  clockNow?: number;
  clockSince?: Readonly<Record<string, number>>;
  finished?: readonly FinishedRun[];
  onCancelTask?: (task: TenantRunningTask) => Promise<void> | void;
  onDismissCompleted?: (taskId: string) => void;
  onNavigate: () => void;
  pendingConfirmCount?: number;
  recentlyCompleted?: readonly RecentlyCompletedTask[];
  roomNamesById?: ReadonlyMap<string, string>;
  rooms: readonly WorkingNowRoom[];
  runningTasks?: readonly TenantRunningTask[];
  tenantId: string;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const now = clockNow ?? Date.now();

  const hasActiveWork = runningTasks.length > 0 || rooms.length > 0;
  const hasCompleted = recentlyCompleted.length > 0;
  const hasFinishedReplies = finished.length > 0;

  if (!hasActiveWork && !hasCompleted && !hasFinishedReplies) {
    return null;
  }

  const phaseLabel = (phase: WorkingPhase) =>
    t(
      phase === "on-your-message"
        ? m.workingPhaseOnYourMessage
        : phase === "replying"
          ? m.workingPhaseReplying
          : m.workingPhaseWorking,
    );

  const summaryLabel =
    runningTasks.length > 0 && rooms.length === 0
      ? t(m.pulseTasksRunning, { count: runningTasks.length })
      : runningTasks.length === 0 && rooms.length > 0
        ? t(m.pulseChatsWorking, { count: rooms.length })
        : t(m.pulseActiveItems, {
            count: runningTasks.length + rooms.length,
          });

  const hasPendingConfirm = pendingConfirmCount > 0;

  return (
    <section aria-label={t(m.workingNow)} className="flex flex-col gap-1">
      {hasActiveWork ? (
        <div
          className={cn(
            "overflow-hidden rounded-lg border transition-colors",
            hasPendingConfirm
              ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
              : "border-(--app-status-success-border) bg-(--app-status-success-surface)",
          )}
        >
          <button
            aria-controls={panelId}
            aria-expanded={expanded}
            className="flex min-h-8 w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-app-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            data-testid="live-task-pulse-toggle"
            onClick={() => setExpanded((value) => !value)}
            type="button"
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 shrink-0 rounded-full motion-safe:animate-pulse",
                  hasPendingConfirm ? "bg-app-warning" : "bg-app-success",
                )}
              />
              <span className="min-w-0 truncate font-medium text-foreground">
                <span>{summaryLabel}</span>
                {hasPendingConfirm ? (
                  <span className="text-(--app-status-warning-text)">
                    {" · "}
                    {t(m.pulsePendingConfirm, { count: pendingConfirmCount })}
                  </span>
                ) : null}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-0.5 text-2xs font-medium text-app-muted">
              <span>{t(expanded ? m.pulseCollapse : m.pulseExpand)}</span>
              <Icon
                className={cn(
                  "size-3.5 transition-transform",
                  expanded ? "rotate-180" : "",
                )}
                icon={ArrowDown01Icon}
                size={14}
              />
            </span>
          </button>

          {expanded ? (
            <div
              className="workspace-scrollbar max-h-[min(22rem,42dvh)] space-y-1.5 overflow-y-auto border-t border-border/60 bg-card/85 p-2"
              data-testid="live-task-pulse-panel"
              id={panelId}
            >
              {cancelError ? (
                <p
                  className="rounded-md border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-2 py-1 text-2xs text-(--app-status-danger-text)"
                  role="alert"
                >
                  {cancelError}
                </p>
              ) : null}

              {runningTasks.length > 0 ? (
                <ul className="space-y-1.5">
                  {runningTasks.map((task) => (
                    <PulseRunningTaskCard
                      key={task.task_id}
                      now={now}
                      onCancelTask={onCancelTask}
                      onNavigate={onNavigate}
                      originRoomName={roomNamesById?.get(task.origin_room_id)}
                      stopping={cancelingTaskIds?.has(task.task_id) ?? false}
                      task={task}
                      tenantId={tenantId}
                    />
                  ))}
                </ul>
              ) : null}

              {rooms.length > 0 ? (
                <ul className="space-y-1">
                  {rooms.map((room) => (
                    <PulseWorkingRoomRow
                      clockSince={clockSince?.[room.id]}
                      key={room.id}
                      label={phaseLabel(room.phase)}
                      now={now}
                      onNavigate={onNavigate}
                      room={room}
                      tenantId={tenantId}
                    />
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {hasCompleted ? (
        <RecentlyCompletedTasksList
          onDismissCompleted={onDismissCompleted}
          onNavigate={onNavigate}
          recentlyCompleted={recentlyCompleted}
          tenantId={tenantId}
        />
      ) : null}

      {hasFinishedReplies ? (
        <FinishedReplies
          finished={finished}
          onNavigate={onNavigate}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

function PulseRunningTaskCard({
  now,
  onCancelTask,
  onNavigate,
  originRoomName,
  stopping,
  task,
  tenantId,
}: {
  now: number;
  onCancelTask?: (task: TenantRunningTask) => Promise<void> | void;
  onNavigate: () => void;
  originRoomName?: string;
  stopping: boolean;
  task: TenantRunningTask;
  tenantId: string;
}) {
  const t = useT();
  const elapsed = formatTaskElapsed(task.started_at, now);
  const showOriginRoom =
    Boolean(originRoomName) && originRoomName !== task.assignee_name;
  const waiting = task.status === "waiting_for_approval";

  return (
    <li className="rounded-lg border border-border/80 bg-card p-2">
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {task.title}
        </span>
        {elapsed ? (
          <span className="shrink-0 text-2xs text-app-muted tabular-nums">
            {elapsed}
          </span>
        ) : null}
      </div>
      {task.assignee_name || waiting ? (
        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-2xs text-app-muted">
          {task.assignee_name ? (
            <span className="min-w-0 truncate font-medium text-app-ink">
              {task.assignee_name}
            </span>
          ) : null}
          {waiting ? (
            <span className="shrink-0 rounded-full bg-(--app-status-warning-surface) px-1.5 py-0.5 text-(--app-status-warning-text)">
              {t(m.pulseWaitingApproval)}
            </span>
          ) : null}
        </div>
      ) : null}
      {showOriginRoom ? (
        <p className="mt-0.5 truncate text-2xs text-app-muted">
          {originRoomName}
        </p>
      ) : null}
      {task.latest_summary ? (
        <p className="mt-1 line-clamp-2 text-2xs leading-4 text-app-muted">
          {task.latest_summary}
        </p>
      ) : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <Link
          className="inline-flex min-h-6 items-center rounded-md border border-border bg-app-surface-soft px-2 text-2xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onNavigate}
          to={`/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(task.work_item_id)}`}
        >
          {t(m.pulseViewTask)}
        </Link>
        <Link
          className="inline-flex min-h-6 items-center rounded-md border border-border bg-card px-2 text-2xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onNavigate}
          to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(task.origin_room_id)}/chat`}
        >
          {t(m.pulseOpenChat)}
        </Link>
        {onCancelTask ? (
          <button
            aria-label={t(m.pulseStopTaskAria, { title: task.title })}
            className="ml-auto inline-flex min-h-6 items-center gap-1 rounded-md border border-border bg-card px-2 text-2xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            data-voice-risk="confirm"
            disabled={stopping}
            onClick={() => void onCancelTask(task)}
            type="button"
          >
            <Icon icon={StopIcon} size={11} />
            <span>
              {stopping ? t(m.pulseStoppingTask) : t(m.pulseStopTask)}
            </span>
          </button>
        ) : null}
      </div>
    </li>
  );
}

function PulseWorkingRoomRow({
  clockSince,
  label,
  now,
  onNavigate,
  room,
  tenantId,
}: {
  clockSince?: number;
  label: string;
  now: number;
  onNavigate: () => void;
  room: WorkingNowRoom;
  tenantId: string;
}) {
  const duration = workingDuration(clockSince, now);
  return (
    <li>
      <Link
        aria-label={`${room.name}, ${label}`}
        className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-card px-2 py-1.5 transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onNavigate}
        to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.id)}/chat`}
      >
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {room.name}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 text-2xs text-app-muted tabular-nums">
          <span>{label}</span>
          {duration ? <span>{duration.short}</span> : null}
        </span>
      </Link>
    </li>
  );
}

function RecentlyCompletedTasksList({
  onDismissCompleted,
  onNavigate,
  recentlyCompleted,
  tenantId,
}: {
  onDismissCompleted?: (taskId: string) => void;
  onNavigate: () => void;
  recentlyCompleted: readonly RecentlyCompletedTask[];
  tenantId: string;
}) {
  const t = useT();
  return (
    <ul
      aria-label={t(m.pulseJustCompleted)}
      className="flex flex-col gap-1"
      data-testid="recently-completed-tasks"
    >
      {recentlyCompleted.map((task) => (
        <li
          className="flex items-center gap-1.5 rounded-lg border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-1.5 text-xs"
          key={task.taskId}
        >
          <Icon
            className="shrink-0 text-(--app-status-success-text)"
            icon={Tick02Icon}
            size={13}
          />
          <Link
            aria-label={`${t(m.pulseJustCompleted)}: ${task.title}`}
            className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(task.originRoomId)}/chat`}
          >
            <span className="min-w-0 truncate text-foreground">
              <span className="font-medium text-(--app-status-success-text)">
                {t(m.pulseJustCompleted)}
              </span>
              {" · "}
              <span>{task.title}</span>
            </span>
            <span className="shrink-0 font-medium text-(--app-status-success-text) underline underline-offset-2">
              {t(m.pulseViewTask)}
            </span>
          </Link>
          {onDismissCompleted ? (
            <button
              aria-label={t(m.pulseDismissCompleted, { title: task.title })}
              className="flex size-5 shrink-0 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close
              onClick={() => onDismissCompleted(task.taskId)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function FinishedReplies({
  finished,
  onNavigate,
  tenantId,
}: {
  finished: readonly FinishedRun[];
  onNavigate: () => void;
  tenantId: string;
}) {
  const t = useT();
  if (finished.length === 0) return null;
  return (
    <ul aria-label={t(m.workingReplies)} className="flex flex-col gap-1">
      {finished.map((run) => (
        <li key={run.roomId}>
          <Link
            aria-label={`${run.name}, ${run.reply}`}
            className="block rounded-lg bg-app-hover px-2.5 py-2 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(run.roomId)}/chat`}
          >
            <span className="block truncate text-sm text-foreground">
              {run.name}
            </span>
            <span className="mt-0.5 block truncate text-xs text-app-muted">
              {run.reply}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
