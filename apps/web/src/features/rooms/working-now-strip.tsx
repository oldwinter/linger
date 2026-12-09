import {
  AlertCircleIcon,
  ArrowRight01Icon,
  Cancel01Icon,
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
import { Link, useNavigate } from "react-router";

import { Icon } from "@/components/ui/icon";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { dispatchOpenActionCenter } from "./action-center/action-center-events";
import type { ActionCenterTab } from "./action-center/action-center-summary";
import { roomListMessages as m } from "./room-list.messages";
import {
  openFailedRunActivityTab,
  RuntimeFailureDiagnosticsDetails,
} from "./runtime-status/failure-diagnostics-card";
import { runtimeStatusMessages } from "./runtime-status/runtime-status.messages";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "./use-room-activity";
import {
  formatTaskElapsed,
  type FinishedRun,
  type RecentlyCompletedTask,
} from "./working-now";

const MAX_BADGE_PREVIEW_TASKS = 5;
const POPOVER_WIDTH_PX = 288;
const FAILURE_POPOVER_WIDTH_PX = 320;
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
  defaultWidth = POPOVER_WIDTH_PX,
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
  const popoverWidth = Math.min(measured?.width || defaultWidth, maxWidth);
  const maxHeight = Math.max(
    120,
    viewportHeight - POPOVER_VIEWPORT_MARGIN_PX * 2,
  );
  const popoverHeight = Math.min(measured?.height || 240, maxHeight);
  const preferRight = rect.right + POPOVER_GAP_PX;
  const fitsRight =
    preferRight >= POPOVER_VIEWPORT_MARGIN_PX &&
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
 * Interactive red failure indicator for a sidebar Room row whose latest Agent
 * Run failed. Hovering, focusing, or clicking opens a portal diagnostic card
 * with the structured failure reason, machine code, redacted detail, timestamp,
 * last step, copyable diagnostics, and a direct jump to the Run's Activity log.
 */
export function RoomFailureBadge({
  accountId,
  failedRun,
  onNavigate,
  roomName,
  tenantId,
}: {
  accountId?: string;
  failedRun: TenantFailedRoomRun;
  onNavigate?: () => void;
  roomName: string;
  tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const [portalContainer, setPortalContainer] = useState<Element | null>(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const syncPosition = useCallback(() => {
    if (!triggerRef.current) return;
    const measured = popoverRef.current?.getBoundingClientRect();
    setCoords(
      computePreviewCoords(
        triggerRef.current,
        measured
          ? { height: measured.height, width: measured.width }
          : undefined,
        FAILURE_POPOVER_WIDTH_PX,
      ),
    );
    setPortalContainer(
      triggerRef.current.closest("dialog[open]") ?? document.body,
    );
  }, []);

  const openPreview = useCallback(() => {
    clearCloseTimer();
    syncPosition();
    setOpen(true);
  }, [clearCloseTimer, syncPosition]);

  const scheduleClose = useCallback(() => {
    if (pinned) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearCloseTimer, pinned]);

  const closeAll = useCallback(() => {
    clearCloseTimer();
    setPinned(false);
    setOpen(false);
  }, [clearCloseTimer]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) return;
    const { height, width } = popoverRef.current.getBoundingClientRect();
    const next = computePreviewCoords(
      triggerRef.current,
      { height, width },
      FAILURE_POPOVER_WIDTH_PX,
    );
    setCoords((current) =>
      current && current.left === next.left && current.top === next.top
        ? current
        : next,
    );
  }, [open, failedRun.run_id]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeAll();
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (triggerRef.current?.contains(target) ||
          popoverRef.current?.contains(target))
      ) {
        return;
      }
      closeAll();
    };
    const handleResize = () => syncPosition();
    const handleScroll = (event: Event) => {
      if (
        event.target instanceof Node &&
        popoverRef.current?.contains(event.target)
      ) {
        return;
      }
      closeAll();
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("resize", handleResize);
    window.addEventListener("scroll", handleScroll, {
      capture: true,
      passive: true,
    });
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [open, closeAll, syncPosition]);

  const handleBlur = (event: FocusEvent<HTMLElement>) => {
    if (pinned) return;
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

  const handleViewLogs = () => {
    closeAll();
    if (accountId) {
      openFailedRunActivityTab({ accountId, failedRun, tenantId });
    }
    onNavigate?.();
    void navigate(
      `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(failedRun.room_id)}/chat`,
    );
  };

  return (
    <>
      <button
        aria-controls={open ? popoverId : undefined}
        aria-expanded={open}
        aria-label={t(runtimeStatusMessages.failurePopoverAria, {
          name: roomName,
        })}
        className="flex size-5 shrink-0 items-center justify-center rounded-full text-app-danger transition-colors hover:bg-(--app-status-danger-surface) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="room-failure-badge"
        onBlur={handleBlur}
        onClick={(event) => {
          event.stopPropagation();
          if (open && pinned) {
            closeAll();
          } else {
            setPinned(true);
            openPreview();
          }
        }}
        onFocus={openPreview}
        onMouseEnter={openPreview}
        onMouseLeave={scheduleClose}
        ref={triggerRef}
        title={t(m.lastRunFailed)}
        type="button"
      >
        <Icon icon={AlertCircleIcon} size={14} />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              aria-label={t(runtimeStatusMessages.failurePopoverTitle)}
              className="workspace-scrollbar fixed z-50 max-h-[calc(100dvh-24px)] w-80 max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl border border-border bg-popover p-3 text-foreground shadow-lg"
              data-testid="room-failure-popover"
              id={popoverId}
              onBlur={handleBlur}
              onMouseEnter={clearCloseTimer}
              onMouseLeave={scheduleClose}
              ref={popoverRef}
              role="dialog"
              style={
                coords ? { left: coords.left, top: coords.top } : undefined
              }
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-app-danger">
                  <Icon className="shrink-0" icon={AlertCircleIcon} size={14} />
                  <span className="truncate">
                    {t(runtimeStatusMessages.failurePopoverTitle)}
                  </span>
                </div>
                <button
                  aria-label={t(commonMessages.close)}
                  className="flex size-5 shrink-0 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-close
                  onClick={closeAll}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              </div>
              <RuntimeFailureDiagnosticsDetails
                agentDisplayName={failedRun.agent_display_name}
                attemptCount={failedRun.attempt_count}
                compact
                failedAt={failedRun.failed_at}
                failure={failedRun.failure}
                latestActivity={failedRun.latest_activity}
                onViewLogs={handleViewLogs}
                roomId={failedRun.room_id}
                roomName={roomName}
                runId={failedRun.run_id}
                statusRoomId={failedRun.status_room_id}
                statusRoomName={failedRun.status_room_name}
                visibilityKind={failedRun.visibility_kind}
                visibilityTitle={failedRun.visibility_title}
              />
            </div>,
            portalContainer?.isConnected ? portalContainer : document.body,
          )
        : null}
    </>
  );
}

/**
 * Single-line live trigger bar rendered above Another Me. Zero height when
 * idle; never expands an inline duplicate task console. Clicking opens Action
 * Center directly to the urgent "needs-you" tab (including when 0 tasks are
 * running) or the "running" tab. Also hosts a single-line transient completion
 * or reply notice slot so feedback never stacks vertically above Another Me.
 */
export function WorkingNowStrip({
  finished = [],
  needsYouCount = 0,
  onDismissCompleted,
  onDismissFinished,
  onNavigate,
  onOpenActionCenter,
  recentlyCompleted = [],
  runningCount = 0,
  tenantId,
}: {
  finished?: readonly FinishedRun[];
  needsYouCount?: number;
  onDismissCompleted?: (taskId: string) => void;
  onDismissFinished?: (roomId: string) => void;
  onNavigate: () => void;
  onOpenActionCenter?: (tab: ActionCenterTab) => void;
  recentlyCompleted?: readonly RecentlyCompletedTask[];
  runningCount?: number;
  tenantId: string;
}) {
  const t = useT();
  const hasUrgent = needsYouCount > 0;
  const hasRunning = runningCount > 0;
  const hasTrigger = hasUrgent || hasRunning;

  const latestCompleted =
    recentlyCompleted.length > 0
      ? recentlyCompleted[recentlyCompleted.length - 1]
      : undefined;
  const latestFinished =
    !latestCompleted && finished.length > 0
      ? finished[finished.length - 1]
      : undefined;
  const extraTransientCount = Math.max(
    0,
    recentlyCompleted.length + finished.length - 1,
  );

  if (!hasTrigger && !latestCompleted && !latestFinished) {
    return null;
  }

  const targetTab: ActionCenterTab = hasUrgent ? "needs-you" : "running";

  const handleOpen = () => {
    onNavigate();
    if (onOpenActionCenter) {
      onOpenActionCenter(targetTab);
    } else {
      dispatchOpenActionCenter(targetTab);
    }
  };

  return (
    <section aria-label={t(m.workingNow)} className="flex flex-col gap-1">
      {hasTrigger ? (
        <button
          className={cn(
            "flex min-h-8 w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-app-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            hasUrgent
              ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface)"
              : "border-(--app-status-success-border) bg-(--app-status-success-surface)",
          )}
          data-testid="live-pulse-trigger"
          data-tone={hasUrgent ? "needs-you" : "running"}
          onClick={handleOpen}
          type="button"
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            {hasUrgent ? (
              <Icon
                className="shrink-0 text-(--app-status-warning-text)"
                icon={AlertCircleIcon}
                size={14}
              />
            ) : (
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-app-success motion-safe:animate-pulse"
              />
            )}
            <span className="min-w-0 truncate font-medium text-foreground">
              {hasUrgent ? (
                <>
                  <span className="text-(--app-status-warning-text)">
                    {t(m.pulseNeedsYou, { count: needsYouCount })}
                  </span>
                  {hasRunning ? (
                    <span className="text-app-muted">
                      {" · "}
                      {t(m.pulseRunningSuffix, { count: runningCount })}
                    </span>
                  ) : null}
                </>
              ) : (
                <span>{t(m.pulseRunningOnly, { count: runningCount })}</span>
              )}
            </span>
          </span>
          <Icon
            className="shrink-0 text-app-muted"
            icon={ArrowRight01Icon}
            size={14}
          />
        </button>
      ) : null}

      {latestCompleted ? (
        <div
          className="flex min-h-8 items-center gap-1.5 rounded-lg border border-(--app-status-success-border) bg-(--app-status-success-surface) px-2 py-1 text-xs"
          data-testid="working-transient-notice"
        >
          <Icon
            className="shrink-0 text-(--app-status-success-text)"
            icon={Tick02Icon}
            size={13}
          />
          <Link
            aria-label={`${t(m.pulseJustCompleted)}: ${latestCompleted.title}`}
            className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(latestCompleted.originRoomId)}/chat`}
          >
            <span className="min-w-0 truncate text-foreground">
              <span className="font-medium text-(--app-status-success-text)">
                {t(m.pulseJustCompleted)}
              </span>
              {" · "}
              <span>{latestCompleted.title}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {extraTransientCount > 0 ? (
                <span className="rounded-full bg-card/80 px-1.5 text-2xs font-medium text-app-muted tabular-nums">
                  {t(m.pulseMoreNotices, { count: extraTransientCount })}
                </span>
              ) : null}
              <span className="font-medium text-(--app-status-success-text) underline underline-offset-2">
                {t(m.pulseViewTask)}
              </span>
            </span>
          </Link>
          {onDismissCompleted ? (
            <button
              aria-label={t(m.pulseDismissCompleted, {
                title: latestCompleted.title,
              })}
              className="flex size-5 shrink-0 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close
              onClick={() => onDismissCompleted(latestCompleted.taskId)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </div>
      ) : latestFinished ? (
        <div
          className="flex min-h-8 items-center gap-1.5 rounded-lg border border-border/70 bg-app-surface px-2 py-1 text-xs"
          data-testid="working-transient-notice"
        >
          <Icon
            className="shrink-0 text-(--app-status-success-text)"
            icon={Tick02Icon}
            size={13}
          />
          <Link
            aria-label={`${latestFinished.name}, ${latestFinished.reply}`}
            className="flex min-w-0 flex-1 items-center justify-between gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onNavigate}
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(latestFinished.roomId)}/chat`}
          >
            <span className="min-w-0 truncate text-foreground">
              <span className="font-medium">{latestFinished.name}</span>
              {" · "}
              <span className="text-app-muted">{latestFinished.reply}</span>
            </span>
            {extraTransientCount > 0 ? (
              <span className="shrink-0 rounded-full bg-app-hover px-1.5 text-2xs font-medium text-app-muted tabular-nums">
                {t(m.pulseMoreNotices, { count: extraTransientCount })}
              </span>
            ) : null}
          </Link>
          {onDismissFinished ? (
            <button
              aria-label={t(m.pulseDismissReply, { name: latestFinished.name })}
              className="flex size-5 shrink-0 items-center justify-center rounded-sm text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-voice-close
              onClick={() => onDismissFinished(latestFinished.roomId)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
