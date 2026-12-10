import {
  Activity01Icon,
  AlarmClockIcon,
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  StopIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useDesktopComputer } from "@/features/local-computer/desktop-computer";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { isRunWorking } from "@/features/teamhub/run-status";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouHerdrTerminalItem,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { roomBackgroundTasksQueryKey } from "../chat/use-room-background-tasks";
import { ActorAvatar } from "../members/actor-avatar";
import { RoomAvatar } from "../members/room-avatar";
import { spokenRoomFace } from "../members/room-spoken-face";
import { requestPocketNoteClose } from "../pocket-notes/pocket-note-hold";
import { markRoomReadRequest, roomMarkReadCursor } from "../room-mark-read";
import {
  roomRunStatusesQueryKey,
  tenantRoomActivityQueryKey,
  tenantRoomsQueryKey,
} from "../room-queries";
import { openPanelTab } from "../task-sidebar/panel-tab-store";
import { PANEL_COLLECTION_TAB_TITLES } from "../task-sidebar/panel-tab-types";
import {
  openFailedRunActivityTab,
  RuntimeFailureDiagnosticsDetails,
} from "../runtime-status/failure-diagnostics-card";
import type {
  TenantFailedRoomRun,
  TenantRunningTask,
} from "../use-room-activity";
import { useWorkingClock, workingDuration } from "../working-duration";
import {
  ACTION_CENTER_COMPLETED_TTL_MS,
  type RecentlyCompletedTask,
} from "../working-now";
import {
  ActionCenterRunningTaskRow,
  InboxDecisionCardRow,
  InboxHerdrTerminalRow,
  InboxWaitingWorkItemRow,
} from "./action-center-items";
import { actionCenterMessages as m } from "./action-center.messages";
import {
  computeActionCenterSummary,
  type ActionCenterTab,
} from "./action-center-summary";
import {
  needsYouInboxQueryKey,
  normalizeNeedsYouInbox,
  type SnoozePresetId,
  useNeedsYouInbox,
} from "./use-needs-you-inbox";
import { useRecentlyCompletedTasks } from "./use-recently-completed-tasks";

export type { ActionCenterTab };

const LazyHerdrCoreComputerDialog = lazy(() =>
  import("@/features/herdr-core/herdr-core-computer-drawer").then((module) => ({
    default: module.HerdrCoreComputerDialog,
  })),
);

const EMPTY_RUNNING_TASKS: readonly TenantRunningTask[] = [];

export interface ActionCenterTabRequest {
  seq: number;
  tab?: ActionCenterTab;
}

export interface ActionCenterDrawerProps {
  accountId?: string;
  currentActorId?: string;
  failedRoomIds: readonly string[];
  failedRoomsByRoomId?: ReadonlyMap<string, TenantFailedRoomRun>;
  initialTab?: ActionCenterTab;
  onClose: () => void;
  onNavigate?: () => void;
  onTaskCanceled?: (taskId: string) => void;
  onTaskCancelFailed?: (taskId: string) => void;
  recentlyCompletedTasks?: readonly RecentlyCompletedTask[];
  /** Fallback trigger element to restore focus to when the drawer closes. */
  returnFocusTo?: RefObject<HTMLElement | null>;
  rooms: readonly TeamHubRoomListItem[];
  runningRoomIds: readonly string[];
  runningTasks?: readonly TenantRunningTask[];
  tabRequest?: ActionCenterTabRequest;
  tenantId: string;
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  '[href]:not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isFocusableElement(
  element: HTMLElement | null,
): element is HTMLElement {
  return Boolean(
    element &&
    element.isConnected &&
    !element.hidden &&
    !element.closest("[inert]") &&
    !element.hasAttribute("disabled") &&
    element.getAttribute("aria-disabled") !== "true",
  );
}

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => isFocusableElement(element),
  );
}

function isVisiblePopupElement(element: HTMLElement): boolean {
  return (
    element.isConnected &&
    !element.hidden &&
    !element.closest("[hidden]") &&
    element.getAttribute("aria-hidden") !== "true"
  );
}

function hasOpenNestedDismissible(dialog: HTMLElement | null): boolean {
  if (document.querySelector("dialog[open]")) return true;
  if (dialog?.querySelector('[data-snooze-preset-open="true"]')) return true;
  for (const popup of document.querySelectorAll<HTMLElement>(
    '[role="menu"], [role="listbox"]',
  )) {
    if (isVisiblePopupElement(popup)) return true;
  }
  return false;
}

function roomChatHref(tenantId: string, room: TeamHubRoomListItem): string {
  if (room.kind === "thread" && room.parent_room_id && room.root_message_id) {
    return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.parent_room_id)}/chat?thread=${encodeURIComponent(room.root_message_id)}`;
  }
  return `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(room.id)}/chat`;
}

function markReadCursorForRoom(room: TeamHubRoomListItem): number | undefined {
  const cursor = roomMarkReadCursor(room);
  if (cursor !== undefined) return cursor;
  if (
    room.unread_mention_count > 0 &&
    Number.isSafeInteger(room.latest_room_seq) &&
    room.latest_room_seq > room.read_through_room_seq
  ) {
    return room.latest_room_seq;
  }
  return undefined;
}

/**
 * Global orchestration inbox drawer aggregating pending decisions, blocked
 * herdr-core terminals, waiting Work Items, snoozed items, active Agent runs
 * (including nested Thread runs), and Rooms/Threads needing attention.
 */
export function ActionCenterDrawer({
  accountId,
  currentActorId,
  failedRoomIds,
  failedRoomsByRoomId,
  initialTab,
  onClose,
  onNavigate,
  onTaskCanceled,
  onTaskCancelFailed,
  recentlyCompletedTasks,
  returnFocusTo,
  rooms,
  runningRoomIds,
  runningTasks = EMPTY_RUNNING_TASKS,
  tabRequest,
  tenantId,
}: ActionCenterDrawerProps) {
  const t = useT();
  const navigate = useNavigate();
  const titleId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const skipFocusRestoreRef = useRef(false);
  const runtime = useOptionalTeamHubRuntime();
  const desktopComputer = useDesktopComputer();
  const queryClient = useContext(QueryClientContext);
  const [completedExpanded, setCompletedExpanded] = useState(true);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);
  const [activeTerminal, setActiveTerminal] =
    useState<TeamHubNeedsYouHerdrTerminalItem | null>(null);
  const [stoppingRoomIds, setStoppingRoomIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [stoppingTaskIds, setStoppingTaskIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [markingReadRoomIds, setMarkingReadRoomIds] = useState<Set<string>>(
    () => new Set(),
  );
  useEffect(() => {
    if (!actionStatus) return;
    const timer = window.setTimeout(() => setActionStatus(null), 4_000);
    return () => window.clearTimeout(timer);
  }, [actionStatus]);
  // Capture opener before commit so focus returns to it on close.
  const [initialOpener] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null,
  );
  const resolveReturnFocus = useEffectEvent(
    () => returnFocusTo?.current ?? null,
  );
  const handleClose = useEffectEvent(() => onClose());
  const localCompleted = useRecentlyCompletedTasks({
    enabled: recentlyCompletedTasks === undefined,
    runningTasks,
    tenantId,
    ttlMs: ACTION_CENTER_COMPLETED_TTL_MS,
  });
  const effectiveRecentlyCompleted =
    recentlyCompletedTasks ?? localCompleted.items;
  const clockTrackedIds = useMemo(
    () => [
      ...runningRoomIds,
      ...runningTasks.map((task) => task.task_id),
      ...effectiveRecentlyCompleted.map((task) => `done:${task.taskId}`),
    ],
    [effectiveRecentlyCompleted, runningRoomIds, runningTasks],
  );
  const workingClock = useWorkingClock(clockTrackedIds);
  const inbox = useNeedsYouInbox(tenantId, true);

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener =
      initialOpener && (!dialog || !dialog.contains(initialOpener))
        ? initialOpener
        : document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body &&
            (!dialog || !dialog.contains(document.activeElement))
          ? document.activeElement
          : null;

    requestPocketNoteClose();
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented || hasOpenNestedDismissible(dialog)) {
          return;
        }
        event.preventDefault();
        handleClose();
        return;
      }
      if (event.key === "Tab" && dialog) {
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          event.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      if (skipFocusRestoreRef.current) return;
      const focusWasInside =
        !dialog ||
        document.activeElement === null ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement ||
        dialog.contains(document.activeElement);
      if (focusWasInside) {
        const fallback = resolveReturnFocus();
        queueMicrotask(() => {
          if (skipFocusRestoreRef.current || dialog?.isConnected) return;
          const active = document.activeElement;
          if (
            active !== null &&
            active !== document.body &&
            active !== document.documentElement
          ) {
            return;
          }
          const target = isFocusableElement(opener)
            ? opener
            : isFocusableElement(fallback)
              ? fallback
              : null;
          target?.focus();
        });
      }
    };
  }, [initialOpener]);

  const roomsById = useMemo(
    () => new Map(rooms.map((room) => [room.id, room] as const)),
    [rooms],
  );

  const summary = useMemo(
    () =>
      computeActionCenterSummary({
        failedRoomIds,
        failedRoomsByRoomId,
        inbox: normalizeNeedsYouInbox(inbox.data),
        rooms,
        runningRoomIds,
        runningTasks,
      }),
    [
      failedRoomIds,
      failedRoomsByRoomId,
      inbox.data,
      rooms,
      runningRoomIds,
      runningTasks,
    ],
  );

  const {
    activeDecisions,
    activeEntries,
    activeRunCount,
    activeTerminals,
    activeWaitingItems,
    attentionEntries,
    attentionItemCount,
    defaultTab,
    needsYouCount,
    runningCount,
    snoozedCount,
    snoozedDecisions,
    snoozedTerminals,
    snoozedWaitingItems,
    waitingCount,
  } = summary;

  const requestedSeq = tabRequest?.seq ?? 0;
  const requestedTab = tabRequest?.tab ?? initialTab;
  const [tabState, setTabState] = useState<{
    manualTab: ActionCenterTab | null;
    settledDefaultTab: ActionCenterTab | null;
    seq: number;
  }>(() => ({
    manualTab: requestedTab ?? null,
    settledDefaultTab: inbox.isLoading ? null : defaultTab,
    seq: requestedSeq,
  }));

  let currentTabState = tabState;
  if (requestedSeq !== tabState.seq) {
    currentTabState = {
      manualTab: requestedTab ?? null,
      settledDefaultTab: inbox.isLoading ? null : defaultTab,
      seq: requestedSeq,
    };
    setTabState(currentTabState);
  } else if (
    currentTabState.manualTab === null &&
    currentTabState.settledDefaultTab === null &&
    !inbox.isLoading
  ) {
    currentTabState = {
      ...currentTabState,
      settledDefaultTab: defaultTab,
    };
    setTabState(currentTabState);
  }

  const activeTab: ActionCenterTab =
    currentTabState.manualTab ??
    currentTabState.settledDefaultTab ??
    (needsYouCount > 0 || runningCount > 0 ? defaultTab : "needs-you");

  const setActiveTab = (tab: ActionCenterTab) => {
    setTabState((current) => ({
      ...current,
      manualTab: tab,
    }));
  };

  const isCompletelyEmpty =
    needsYouCount === 0 &&
    waitingCount === 0 &&
    runningCount === 0 &&
    snoozedCount === 0;

  const handleRoomJump = () => {
    skipFocusRestoreRef.current = true;
    onClose();
    onNavigate?.();
  };

  const handleOpenRoomTerminals = (roomId: string) => {
    if (!accountId) return;
    openPanelTab(
      { accountId, roomId, tenantId },
      {
        kind: "terminals",
        title: PANEL_COLLECTION_TAB_TITLES.terminals,
      },
    );
  };

  const handleOpenFailedRunLogs = (
    failedRun: TenantFailedRoomRun,
    targetHref?: string,
  ) => {
    if (accountId) {
      openFailedRunActivityTab({ accountId, failedRun, tenantId });
    }
    handleRoomJump();
    if (targetHref) {
      void navigate(targetHref);
    }
  };

  const handleDecisionSubmitted = () => {
    setActionError(null);
    setActionStatus(t(m.decisionSubmitted));
  };

  const runInboxAction = async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
    } catch {
      setActionError(t(m.actionFailed));
    }
  };

  const handleStopBackgroundTask = async (task: TenantRunningTask) => {
    if (!runtime || stoppingTaskIds.has(task.task_id)) return;
    setActionError(null);
    localCompleted.markIgnoredTask(task.task_id);
    onTaskCanceled?.(task.task_id);
    setStoppingTaskIds((current) => {
      const next = new Set(current);
      next.add(task.task_id);
      return next;
    });
    try {
      await teamHubData(
        runtime.client.api.POST(
          "/v0/rooms/{roomId}/background-tasks/{taskId}/cancel",
          {
            params: {
              path: { roomId: task.origin_room_id, taskId: task.task_id },
            },
          },
        ),
      );
      if (queryClient) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: tenantRoomActivityQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: roomBackgroundTasksQueryKey(
              tenantId,
              task.origin_room_id,
            ),
          }),
          queryClient.invalidateQueries({
            queryKey: needsYouInboxQueryKey(tenantId),
          }),
        ]);
      }
    } catch {
      localCompleted.unignoreTask(task.task_id);
      onTaskCancelFailed?.(task.task_id);
      setActionError(t(m.stopTaskFailed));
    } finally {
      setStoppingTaskIds((current) => {
        const next = new Set(current);
        next.delete(task.task_id);
        return next;
      });
    }
  };

  const handleStopRoomRuns = async (roomId: string) => {
    if (!runtime || stoppingRoomIds.has(roomId)) return;
    setActionError(null);
    setStoppingRoomIds((current) => {
      const next = new Set(current);
      next.add(roomId);
      return next;
    });
    try {
      const statuses = await teamHubData(
        runtime.client.api.GET("/v0/rooms/{roomId}/run-statuses", {
          params: { path: { roomId } },
        }),
      );
      const working = (statuses.items ?? []).filter(isRunWorking);
      await Promise.all(
        working.map((run) =>
          teamHubData(
            runtime.client.api.POST("/v0/rooms/{roomId}/runs/{runId}/cancel", {
              params: { path: { roomId, runId: run.run_id } },
              body: { request_id: createTeamHubIdempotencyKey() },
            }),
          ),
        ),
      );
      if (queryClient) {
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: tenantRoomActivityQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: roomRunStatusesQueryKey(tenantId, roomId),
          }),
        ]);
      }
    } catch {
      setActionError(t(m.stopRunFailed));
    } finally {
      setStoppingRoomIds((current) => {
        const next = new Set(current);
        next.delete(roomId);
        return next;
      });
    }
  };

  const handleMarkRoomRead = async (room: TeamHubRoomListItem) => {
    const cursor = markReadCursorForRoom(room);
    if (!runtime || cursor === undefined || markingReadRoomIds.has(room.id)) {
      return;
    }
    setActionError(null);
    setMarkingReadRoomIds((current) => {
      const next = new Set(current);
      next.add(room.id);
      return next;
    });
    try {
      await markRoomReadRequest(runtime.client, {
        roomId: room.id,
        throughRoomSeq: cursor,
      });
      if (queryClient) {
        await queryClient.invalidateQueries({
          queryKey: tenantRoomsQueryKey(tenantId),
        });
      }
    } catch {
      setActionError(t(m.markAsReadFailed));
    } finally {
      setMarkingReadRoomIds((current) => {
        const next = new Set(current);
        next.delete(room.id);
        return next;
      });
    }
  };

  const handleSnooze =
    (itemKind: "decision" | "work_item" | "herdr_terminal", itemId: string) =>
    async (preset: SnoozePresetId) => {
      await runInboxAction(() => inbox.snoozeItem(itemKind, itemId, preset));
    };

  const handleUnsnooze =
    (itemKind: "decision" | "work_item" | "herdr_terminal", itemId: string) =>
    async () => {
      await runInboxAction(() => inbox.unsnoozeItem(itemKind, itemId));
    };

  const showDedicatedInboxError = Boolean(
    inbox.error &&
    ((activeTab === "needs-you" && needsYouCount === 0) ||
      (activeTab === "waiting" && activeWaitingItems.length === 0) ||
      (activeTab === "snoozed" && snoozedCount === 0)),
  );

  const tabs: ReadonlyArray<{
    count: number;
    id: ActionCenterTab;
    label: string;
  }> = [
    { count: needsYouCount, id: "needs-you", label: t(m.tabNeedsYou) },
    { count: waitingCount, id: "waiting", label: t(m.tabWaiting) },
    { count: runningCount, id: "running", label: t(m.tabRunning) },
    { count: snoozedCount, id: "snoozed", label: t(m.tabSnoozed) },
  ];

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    setActiveTab(nextTab.id);
    const button = tabButtonRefs.current[nextIndex];
    button?.focus();
    button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };

  const backgroundTasksSection =
    runningTasks.length > 0 ? (
      <section aria-label={t(m.backgroundTasksTitle)}>
        <SectionHeading
          count={runningTasks.length}
          icon={
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-app-success motion-safe:animate-pulse"
            />
          }
          title={t(m.backgroundTasksTitle)}
        />
        <ul className="space-y-2.5">
          {runningTasks.map((task) => {
            const originRoom = roomsById.get(task.origin_room_id);
            return (
              <ActionCenterRunningTaskRow
                key={task.task_id}
                now={workingClock.now}
                onNavigate={handleRoomJump}
                onStop={
                  runtime ? () => handleStopBackgroundTask(task) : undefined
                }
                originRoomName={
                  originRoom ? roomDisplayName(originRoom) : undefined
                }
                stopping={stoppingTaskIds.has(task.task_id)}
                task={task}
                tenantId={tenantId}
              />
            );
          })}
        </ul>
      </section>
    ) : null;

  const activeRunsSection =
    activeEntries.length > 0 ? (
      <section aria-label={t(m.activeRunsTitle)}>
        <SectionHeading
          count={activeRunCount}
          icon={
            <span
              aria-hidden="true"
              className="size-1.5 rounded-full bg-app-info motion-safe:animate-pulse"
            />
          }
          title={t(m.activeRunsTitle)}
        />
        <ul className="space-y-2">
          {activeEntries.map(({ room, roomRunning, threads }) => {
            const name = roomDisplayName(room);
            const duration = roomRunning
              ? workingDuration(workingClock.since[room.id], workingClock.now)
              : undefined;
            const preview = room.latest_message
              ? markdownPlainText(room.latest_message.raw_message)
              : t(m.noLatestMessage);
            const stopping = stoppingRoomIds.has(room.id);
            return (
              <li
                className="rounded-xl border border-border bg-app-surface-soft/50 p-2.5 transition-colors hover:border-border-hover"
                key={room.id}
              >
                <div className="flex items-start gap-2.5">
                  <DrawerRoomAvatar room={room} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-medium text-foreground">
                        {name}
                      </span>
                      {room.kind === "thread" ? (
                        <StatusPill tone="neutral">
                          {t(m.threadBadge)}
                        </StatusPill>
                      ) : null}
                      {roomRunning ? (
                        <StatusPill tone="info">
                          {duration
                            ? t(m.workingFor, {
                                duration: duration.short,
                              })
                            : t(m.workingNow)}
                        </StatusPill>
                      ) : (
                        <StatusPill tone="info">
                          {t(m.threadActiveBadge)}
                        </StatusPill>
                      )}
                    </div>
                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                      {preview}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {roomRunning && runtime ? (
                      <button
                        aria-label={t(m.stopRunAria, { name })}
                        className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
                        data-voice-risk="confirm"
                        disabled={stopping}
                        onClick={() => void handleStopRoomRuns(room.id)}
                        type="button"
                      >
                        <Icon icon={StopIcon} size={12} />
                        <span>
                          {stopping ? t(m.stoppingRun) : t(m.stopRun)}
                        </span>
                      </button>
                    ) : null}
                    <Link
                      aria-label={t(m.openRoomAria, { name })}
                      className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10"
                      onClick={handleRoomJump}
                      to={roomChatHref(tenantId, room)}
                    >
                      <span>{t(m.openRoom)}</span>
                      <Icon icon={ArrowRight01Icon} size={12} />
                    </Link>
                  </div>
                </div>
                {threads.length > 0 ? (
                  <ul className="mt-2 space-y-1.5 border-t border-border/60 pt-2 pl-4">
                    {threads.map((thread) => {
                      const threadName = roomDisplayName(thread);
                      const threadDuration = workingDuration(
                        workingClock.since[thread.id],
                        workingClock.now,
                      );
                      const threadStopping = stoppingRoomIds.has(thread.id);
                      return (
                        <li
                          className="flex items-center justify-between gap-2 rounded-lg bg-card/80 px-2.5 py-1.5"
                          key={thread.id}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <StatusPill tone="neutral">
                                {t(m.threadBadge)}
                              </StatusPill>
                              <span className="truncate text-xs font-medium text-foreground">
                                {threadName}
                              </span>
                              <StatusPill tone="info">
                                {threadDuration
                                  ? t(m.workingFor, {
                                      duration: threadDuration.short,
                                    })
                                  : t(m.workingNow)}
                              </StatusPill>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {runtime ? (
                              <button
                                aria-label={t(m.stopRunAria, {
                                  name: threadName,
                                })}
                                className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
                                data-voice-risk="confirm"
                                disabled={threadStopping}
                                onClick={() =>
                                  void handleStopRoomRuns(thread.id)
                                }
                                type="button"
                              >
                                <Icon icon={StopIcon} size={12} />
                                <span>
                                  {threadStopping
                                    ? t(m.stoppingRun)
                                    : t(m.stopRun)}
                                </span>
                              </button>
                            ) : null}
                            <Link
                              aria-label={t(m.openRoomAria, {
                                name: threadName,
                              })}
                              className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10"
                              onClick={handleRoomJump}
                              to={roomChatHref(tenantId, thread)}
                            >
                              <span>{t(m.openRoom)}</span>
                              <Icon icon={ArrowRight01Icon} size={12} />
                            </Link>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>
    ) : null;

  const recentlyCompletedSection =
    effectiveRecentlyCompleted.length > 0 ? (
      <section
        aria-label={t(m.recentlyCompletedTitle)}
        data-testid="action-center-recently-completed"
      >
        <button
          aria-expanded={completedExpanded}
          className="mb-2 flex w-full items-center justify-between gap-2 rounded-md py-0.5 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setCompletedExpanded((value) => !value)}
          type="button"
        >
          <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Icon
              className="shrink-0 text-(--app-status-success-text)"
              icon={Tick02Icon}
              size={13}
            />
            <span className="truncate">{t(m.recentlyCompletedTitle)}</span>
            <span className="font-normal text-app-subtle">
              · {t(m.recentlyCompletedHint)}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-2xs font-medium text-app-subtle tabular-nums">
            <span>{effectiveRecentlyCompleted.length}</span>
            <Icon
              className={`size-3.5 transition-transform ${completedExpanded ? "" : "-rotate-90"}`}
              icon={ArrowDown01Icon}
              size={14}
            />
          </span>
        </button>
        {completedExpanded ? (
          <ul className="space-y-2">
            {[...effectiveRecentlyCompleted].reverse().map((task) => {
              const originRoom = roomsById.get(task.originRoomId);
              const originRoomName = originRoom
                ? roomDisplayName(originRoom)
                : undefined;
              const ago = workingDuration(task.completedAt, workingClock.now);
              return (
                <li
                  className="rounded-xl border border-(--app-status-success-border)/70 bg-(--app-status-success-surface)/40 p-2.5"
                  key={task.taskId}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {task.title}
                        </span>
                        {task.assigneeName ? (
                          <StatusPill tone="neutral">
                            {task.assigneeName}
                          </StatusPill>
                        ) : null}
                      </div>
                      <p className="mt-0.5 truncate text-2xs text-app-muted">
                        {ago
                          ? t(m.recentlyCompletedAgo, { duration: ago.short })
                          : t(m.recentlyCompletedJustNow)}
                        {originRoomName
                          ? ` · ${t(m.originRoomLabel, { name: originRoomName })}`
                          : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Link
                        aria-label={t(m.openRoomAria, {
                          name: originRoomName ?? task.originRoomId,
                        })}
                        className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10"
                        onClick={handleRoomJump}
                        to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(task.originRoomId)}/chat`}
                      >
                        <span>{t(m.openRoom)}</span>
                      </Link>
                      <Link
                        className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10"
                        onClick={handleRoomJump}
                        to={`/t/${encodeURIComponent(tenantId)}/work-items/${encodeURIComponent(task.workItemId)}`}
                      >
                        <span>{t(m.openTaskDetails)}</span>
                        <Icon icon={ArrowRight01Icon} size={12} />
                      </Link>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>
    ) : null;

  const drawer = (
    <div
      className="fixed inset-0 z-50 flex justify-start md:pl-(--app-rail-width)"
      data-side="left"
      data-testid="action-center-backdrop"
    >
      <div
        aria-hidden="true"
        className="fixed inset-0 bg-foreground/20 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <section
        aria-labelledby={titleId}
        aria-modal="true"
        className="relative z-10 flex h-full w-full max-w-lg flex-col border-r border-border bg-card shadow-xl outline-none"
        data-side="left"
        data-testid="action-center-drawer"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Icon
                className="shrink-0 text-app-ink"
                icon={Activity01Icon}
                size={16}
              />
              <h2
                className="truncate text-sm font-semibold text-foreground"
                id={titleId}
              >
                {t(m.title)}
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-app-muted">
              {inbox.isLoading && isCompletelyEmpty
                ? t(m.loadingInbox)
                : isCompletelyEmpty
                  ? t(m.subtitle)
                  : inbox.isAvailable
                    ? t(m.inboxSummaryCounts, {
                        needsYou: needsYouCount,
                        running: runningCount,
                        waiting: waitingCount,
                      })
                    : t(m.summaryCounts, {
                        attention: attentionItemCount,
                        running: runningCount,
                      })}
            </p>
          </div>
          <button
            aria-label={t(m.closeDrawer)}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-voice-close
            onClick={onClose}
            ref={closeButtonRef}
            title={t(m.closeDrawer)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={16} />
          </button>
        </header>

        <div
          aria-label={t(m.tabsLabel)}
          className="flex items-center gap-1 overflow-x-auto border-b border-border bg-app-surface-soft/40 px-3 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="tablist"
        >
          {tabs.map((tab, index) => {
            const selected = activeTab === tab.id;
            return (
              <button
                aria-selected={selected}
                className={`inline-flex min-h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 [@media(pointer:coarse)]:min-h-10 ${
                  selected
                    ? "bg-card text-foreground shadow-xs ring-1 ring-border"
                    : "text-app-muted hover:bg-app-hover hover:text-foreground"
                }`}
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                ref={(node) => {
                  tabButtonRefs.current[index] = node;
                }}
                role="tab"
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                <span>{tab.label}</span>
                {tab.count > 0 ? (
                  <span
                    className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums ${
                      tab.id === "needs-you" && selected
                        ? "bg-(--app-unread) text-(--app-unread-foreground)"
                        : "bg-app-surface-soft text-app-muted"
                    }`}
                  >
                    {tab.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {actionStatus ? (
            <div
              aria-live="polite"
              className="mb-3 rounded-lg border border-(--app-status-success-border) bg-(--app-status-success-surface) px-3 py-2 text-xs text-(--app-status-success-text)"
              role="status"
            >
              {actionStatus}
            </div>
          ) : null}

          {actionError ? (
            <div
              className="mb-3 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              {actionError}
            </div>
          ) : null}

          {inbox.error && !showDedicatedInboxError ? (
            <div
              className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
              role="alert"
            >
              <span>{t(m.loadFailed)}</span>
              <button
                className="inline-flex min-h-8 shrink-0 items-center rounded-lg border border-(--app-status-danger-border) bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
                disabled={inbox.isRefreshing}
                onClick={() => void inbox.refresh()}
                type="button"
              >
                {inbox.isRefreshing ? t(m.retrying) : t(commonMessages.retry)}
              </button>
            </div>
          ) : null}

          {activeTab === "needs-you" ? (
            needsYouCount === 0 ? (
              inbox.isLoading ? (
                <InboxLoadingSkeleton label={t(m.loadingInbox)} />
              ) : inbox.error ? (
                <InboxErrorState
                  description={t(m.loadFailedDescription)}
                  onRetry={() => void inbox.refresh()}
                  retrying={inbox.isRefreshing}
                  retryLabel={
                    inbox.isRefreshing ? t(m.retrying) : t(commonMessages.retry)
                  }
                  title={t(m.loadFailedTitle)}
                />
              ) : runningCount > 0 ? (
                <CalmEmptyState
                  action={{
                    label: t(m.viewRunningTab),
                    onClick: () => setActiveTab("running"),
                  }}
                  description={t(m.emptyNeedsYouRunningDescription, {
                    count: runningCount,
                  })}
                  title={t(m.emptyNeedsYouTitle)}
                />
              ) : (
                <CalmEmptyState
                  description={t(m.emptyDescription)}
                  title={t(m.emptyTitle)}
                />
              )
            ) : (
              <div className="space-y-5">
                {inbox.isLoading ? (
                  <InboxLoadingSkeleton compact label={t(m.loadingInbox)} />
                ) : null}
                {activeDecisions.length > 0 ? (
                  <section aria-label={t(m.decisionsTitle)}>
                    <SectionHeading
                      count={activeDecisions.length}
                      icon={
                        <Icon
                          className="text-app-warning"
                          icon={AlertCircleIcon}
                          size={13}
                        />
                      }
                      title={t(m.decisionsTitle)}
                    />
                    <ul className="space-y-3">
                      {activeDecisions.map((item) => (
                        <InboxDecisionCardRow
                          currentActorId={currentActorId}
                          item={item}
                          key={item.decision_id}
                          onDecisionSubmitted={handleDecisionSubmitted}
                          onNavigate={handleRoomJump}
                          onSnooze={
                            inbox.isAvailable
                              ? handleSnooze("decision", item.decision_id)
                              : undefined
                          }
                          pending={inbox.pendingKeys.has(
                            `snooze:decision:${item.decision_id}`,
                          )}
                          roomsById={roomsById}
                          tenantId={tenantId}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {activeTerminals.length > 0 ? (
                  <section aria-label={t(m.blockedTerminalsTitle)}>
                    <SectionHeading
                      count={activeTerminals.length}
                      icon={
                        <Icon
                          className="text-app-warning"
                          icon={ComputerTerminal01Icon}
                          size={13}
                        />
                      }
                      title={t(m.blockedTerminalsTitle)}
                    />
                    <ul className="space-y-2.5">
                      {activeTerminals.map((item) => (
                        <InboxHerdrTerminalRow
                          item={item}
                          key={item.id}
                          onNavigate={handleRoomJump}
                          onOpenRoomTerminals={
                            item.room_id
                              ? () => handleOpenRoomTerminals(item.room_id!)
                              : undefined
                          }
                          onOpenTerminal={
                            runtime ? () => setActiveTerminal(item) : undefined
                          }
                          onReply={(text) =>
                            inbox.sendTerminalReply({
                              address: item.address,
                              computerId: item.computer_id,
                              text,
                              turn: item.turn,
                            })
                          }
                          onSnooze={
                            inbox.isAvailable
                              ? handleSnooze("herdr_terminal", item.id)
                              : undefined
                          }
                          pending={
                            inbox.pendingKeys.has(`terminal:${item.id}`) ||
                            inbox.pendingKeys.has(
                              `snooze:herdr_terminal:${item.id}`,
                            )
                          }
                          tenantId={tenantId}
                        />
                      ))}
                    </ul>
                  </section>
                ) : null}

                {attentionEntries.length > 0 ? (
                  <section aria-label={t(m.needsAttentionTitle)}>
                    <SectionHeading
                      count={attentionItemCount}
                      icon={
                        <Icon
                          className="text-app-danger"
                          icon={AlertCircleIcon}
                          size={13}
                        />
                      }
                      title={t(m.needsAttentionTitle)}
                    />
                    <ul className="space-y-2">
                      {attentionEntries.map(
                        ({ failed, failedRun, mentions, room, threads }) => {
                          const name = roomDisplayName(room);
                          const preview = room.latest_message
                            ? markdownPlainText(room.latest_message.raw_message)
                            : t(m.noLatestMessage);
                          const canMarkRead =
                            Boolean(runtime) &&
                            mentions > 0 &&
                            markReadCursorForRoom(room) !== undefined;
                          const markingRead = markingReadRoomIds.has(room.id);
                          return (
                            <li
                              className="rounded-xl border border-border bg-card p-2.5 transition-colors hover:border-border-hover"
                              key={room.id}
                            >
                              <div className="flex items-start gap-2.5">
                                <DrawerRoomAvatar room={room} />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="truncate text-sm font-medium text-foreground">
                                      {name}
                                    </span>
                                    {room.kind === "thread" ? (
                                      <StatusPill tone="neutral">
                                        {t(m.threadBadge)}
                                      </StatusPill>
                                    ) : null}
                                    {failed ? (
                                      <StatusPill tone="danger">
                                        {t(m.runFailed)}
                                      </StatusPill>
                                    ) : null}
                                    {mentions > 0 ? (
                                      <StatusPill tone="warning">
                                        {t(m.unreadMentions, {
                                          count: mentions,
                                        })}
                                      </StatusPill>
                                    ) : null}
                                  </div>
                                  {failed && failedRun ? (
                                    <div className="mt-1.5">
                                      <RuntimeFailureDiagnosticsDetails
                                        agentDisplayName={
                                          failedRun.agent_display_name
                                        }
                                        attemptCount={failedRun.attempt_count}
                                        compact
                                        failedAt={failedRun.failed_at}
                                        failure={failedRun.failure}
                                        latestActivity={
                                          failedRun.latest_activity
                                        }
                                        onViewLogs={() =>
                                          handleOpenFailedRunLogs(
                                            failedRun,
                                            roomChatHref(tenantId, room),
                                          )
                                        }
                                        roomId={failedRun.room_id}
                                        roomName={name}
                                        runId={failedRun.run_id}
                                        statusRoomId={failedRun.status_room_id}
                                        statusRoomName={
                                          failedRun.status_room_name
                                        }
                                        visibilityKind={
                                          failedRun.visibility_kind
                                        }
                                        visibilityTitle={
                                          failedRun.visibility_title
                                        }
                                      />
                                    </div>
                                  ) : (
                                    <p className="mt-0.5 truncate text-xs text-muted-foreground">
                                      {preview}
                                    </p>
                                  )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  {canMarkRead ? (
                                    <button
                                      aria-label={t(m.markAsReadAria, { name })}
                                      className="inline-flex min-h-8 shrink-0 items-center rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
                                      disabled={markingRead}
                                      onClick={() =>
                                        void handleMarkRoomRead(room)
                                      }
                                      type="button"
                                    >
                                      {markingRead
                                        ? t(m.markingAsRead)
                                        : t(m.markAsRead)}
                                    </button>
                                  ) : null}
                                  <Link
                                    aria-label={t(m.openRoomAria, { name })}
                                    className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10"
                                    onClick={() => {
                                      if (failed && failedRun) {
                                        handleOpenFailedRunLogs(failedRun);
                                      } else {
                                        handleRoomJump();
                                      }
                                    }}
                                    to={roomChatHref(tenantId, room)}
                                  >
                                    <span>{t(m.openRoom)}</span>
                                    <Icon icon={ArrowRight01Icon} size={12} />
                                  </Link>
                                </div>
                              </div>
                              {threads.length > 0 ? (
                                <ul className="mt-2 space-y-1.5 border-t border-border/60 pt-2 pl-4">
                                  {threads.map((child) => {
                                    const childName = roomDisplayName(
                                      child.room,
                                    );
                                    const childCanMarkRead =
                                      Boolean(runtime) &&
                                      child.mentions > 0 &&
                                      markReadCursorForRoom(child.room) !==
                                        undefined;
                                    const childMarking = markingReadRoomIds.has(
                                      child.room.id,
                                    );
                                    return (
                                      <li
                                        className="flex items-start justify-between gap-2 rounded-lg bg-app-surface-soft/50 px-2.5 py-1.5"
                                        key={child.room.id}
                                      >
                                        <div className="min-w-0 flex-1">
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            <StatusPill tone="neutral">
                                              {t(m.threadBadge)}
                                            </StatusPill>
                                            <span className="truncate text-xs font-medium text-foreground">
                                              {childName}
                                            </span>
                                            {child.failed ? (
                                              <StatusPill tone="danger">
                                                {t(m.runFailed)}
                                              </StatusPill>
                                            ) : null}
                                            {child.mentions > 0 ? (
                                              <StatusPill tone="warning">
                                                {t(m.unreadMentions, {
                                                  count: child.mentions,
                                                })}
                                              </StatusPill>
                                            ) : null}
                                          </div>
                                          {child.failed && child.failedRun ? (
                                            <div className="mt-1.5">
                                              <RuntimeFailureDiagnosticsDetails
                                                agentDisplayName={
                                                  child.failedRun
                                                    .agent_display_name
                                                }
                                                attemptCount={
                                                  child.failedRun.attempt_count
                                                }
                                                compact
                                                failedAt={
                                                  child.failedRun.failed_at
                                                }
                                                failure={
                                                  child.failedRun.failure
                                                }
                                                latestActivity={
                                                  child.failedRun
                                                    .latest_activity
                                                }
                                                onViewLogs={() =>
                                                  handleOpenFailedRunLogs(
                                                    child.failedRun!,
                                                    roomChatHref(
                                                      tenantId,
                                                      child.room,
                                                    ),
                                                  )
                                                }
                                                roomId={child.failedRun.room_id}
                                                roomName={childName}
                                                runId={child.failedRun.run_id}
                                                statusRoomId={
                                                  child.failedRun.status_room_id
                                                }
                                                statusRoomName={
                                                  child.failedRun
                                                    .status_room_name
                                                }
                                                visibilityKind={
                                                  child.failedRun
                                                    .visibility_kind
                                                }
                                                visibilityTitle={
                                                  child.failedRun
                                                    .visibility_title
                                                }
                                              />
                                            </div>
                                          ) : null}
                                        </div>
                                        <div className="flex shrink-0 items-center gap-1.5">
                                          {childCanMarkRead ? (
                                            <button
                                              aria-label={t(m.markAsReadAria, {
                                                name: childName,
                                              })}
                                              className="inline-flex min-h-8 shrink-0 items-center rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
                                              disabled={childMarking}
                                              onClick={() =>
                                                void handleMarkRoomRead(
                                                  child.room,
                                                )
                                              }
                                              type="button"
                                            >
                                              {childMarking
                                                ? t(m.markingAsRead)
                                                : t(m.markAsRead)}
                                            </button>
                                          ) : null}
                                          <Link
                                            aria-label={t(m.openRoomAria, {
                                              name: childName,
                                            })}
                                            className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10"
                                            onClick={() => {
                                              if (
                                                child.failed &&
                                                child.failedRun
                                              ) {
                                                handleOpenFailedRunLogs(
                                                  child.failedRun,
                                                );
                                              } else {
                                                handleRoomJump();
                                              }
                                            }}
                                            to={roomChatHref(
                                              tenantId,
                                              child.room,
                                            )}
                                          >
                                            <span>{t(m.openRoom)}</span>
                                            <Icon
                                              icon={ArrowRight01Icon}
                                              size={12}
                                            />
                                          </Link>
                                        </div>
                                      </li>
                                    );
                                  })}
                                </ul>
                              ) : null}
                            </li>
                          );
                        },
                      )}
                    </ul>
                  </section>
                ) : null}
              </div>
            )
          ) : null}

          {activeTab === "waiting" ? (
            activeWaitingItems.length === 0 ? (
              inbox.isLoading ? (
                <InboxLoadingSkeleton label={t(m.loadingInbox)} />
              ) : inbox.error ? (
                <InboxErrorState
                  description={t(m.loadFailedDescription)}
                  onRetry={() => void inbox.refresh()}
                  retrying={inbox.isRefreshing}
                  retryLabel={
                    inbox.isRefreshing ? t(m.retrying) : t(commonMessages.retry)
                  }
                  title={t(m.loadFailedTitle)}
                />
              ) : (
                <CalmEmptyState
                  description={t(m.emptyWaitingDescription)}
                  title={t(m.emptyWaitingTitle)}
                />
              )
            ) : (
              <section aria-label={t(m.waitingWorkItemsTitle)}>
                <SectionHeading
                  count={activeWaitingItems.length}
                  icon={
                    <Icon
                      className="text-app-info"
                      icon={Clock01Icon}
                      size={13}
                    />
                  }
                  title={t(m.waitingWorkItemsTitle)}
                />
                <ul className="space-y-2.5">
                  {activeWaitingItems.map((entry) => (
                    <InboxWaitingWorkItemRow
                      entry={entry}
                      key={entry.work_item.id}
                      onNavigate={handleRoomJump}
                      onResume={
                        inbox.isAvailable
                          ? () =>
                              runInboxAction(() =>
                                inbox.resumeWorkItem(
                                  entry.work_item.id,
                                  entry.work_item.version,
                                ),
                              )
                          : undefined
                      }
                      onSnooze={
                        inbox.isAvailable
                          ? handleSnooze("work_item", entry.work_item.id)
                          : undefined
                      }
                      pending={
                        inbox.pendingKeys.has(`resume:${entry.work_item.id}`) ||
                        inbox.pendingKeys.has(
                          `snooze:work_item:${entry.work_item.id}`,
                        )
                      }
                      tenantId={tenantId}
                    />
                  ))}
                </ul>
              </section>
            )
          ) : null}

          {activeTab === "running" ? (
            backgroundTasksSection ||
            activeRunsSection ||
            recentlyCompletedSection ? (
              <div className="space-y-5">
                {!backgroundTasksSection && !activeRunsSection ? (
                  <CalmEmptyState
                    description={t(m.emptyRunningDescription)}
                    title={t(m.emptyRunningTitle)}
                  />
                ) : null}
                {backgroundTasksSection}
                {activeRunsSection}
                {recentlyCompletedSection}
              </div>
            ) : (
              <CalmEmptyState
                description={t(m.emptyRunningDescription)}
                title={t(m.emptyRunningTitle)}
              />
            )
          ) : null}

          {activeTab === "snoozed" ? (
            snoozedCount === 0 ? (
              inbox.isLoading ? (
                <InboxLoadingSkeleton label={t(m.loadingInbox)} />
              ) : inbox.error ? (
                <InboxErrorState
                  description={t(m.loadFailedDescription)}
                  onRetry={() => void inbox.refresh()}
                  retrying={inbox.isRefreshing}
                  retryLabel={
                    inbox.isRefreshing ? t(m.retrying) : t(commonMessages.retry)
                  }
                  title={t(m.loadFailedTitle)}
                />
              ) : (
                <CalmEmptyState
                  description={t(m.emptySnoozedDescription)}
                  title={t(m.emptySnoozedTitle)}
                />
              )
            ) : (
              <section aria-label={t(m.snoozedItemsTitle)}>
                <SectionHeading
                  count={snoozedCount}
                  icon={
                    <Icon
                      className="text-app-muted"
                      icon={AlarmClockIcon}
                      size={13}
                    />
                  }
                  title={t(m.snoozedItemsTitle)}
                />
                <ul className="space-y-2.5">
                  {snoozedDecisions.map((item) => (
                    <InboxDecisionCardRow
                      currentActorId={currentActorId}
                      item={item}
                      key={item.decision_id}
                      onDecisionSubmitted={handleDecisionSubmitted}
                      onNavigate={handleRoomJump}
                      onUnsnooze={handleUnsnooze("decision", item.decision_id)}
                      pending={inbox.pendingKeys.has(
                        `unsnooze:decision:${item.decision_id}`,
                      )}
                      roomsById={roomsById}
                      tenantId={tenantId}
                    />
                  ))}
                  {snoozedTerminals.map((item) => (
                    <InboxHerdrTerminalRow
                      item={item}
                      key={item.id}
                      onNavigate={handleRoomJump}
                      onOpenRoomTerminals={
                        item.room_id
                          ? () => handleOpenRoomTerminals(item.room_id!)
                          : undefined
                      }
                      onOpenTerminal={
                        runtime ? () => setActiveTerminal(item) : undefined
                      }
                      onReply={(text) =>
                        inbox.sendTerminalReply({
                          address: item.address,
                          computerId: item.computer_id,
                          text,
                          turn: item.turn,
                        })
                      }
                      onUnsnooze={handleUnsnooze("herdr_terminal", item.id)}
                      pending={inbox.pendingKeys.has(
                        `unsnooze:herdr_terminal:${item.id}`,
                      )}
                      tenantId={tenantId}
                    />
                  ))}
                  {snoozedWaitingItems.map((entry) => (
                    <InboxWaitingWorkItemRow
                      entry={entry}
                      key={entry.work_item.id}
                      onNavigate={handleRoomJump}
                      onUnsnooze={handleUnsnooze(
                        "work_item",
                        entry.work_item.id,
                      )}
                      pending={inbox.pendingKeys.has(
                        `unsnooze:work_item:${entry.work_item.id}`,
                      )}
                      tenantId={tenantId}
                    />
                  ))}
                </ul>
              </section>
            )
          ) : null}
        </div>
      </section>
      {activeTerminal && runtime ? (
        <Suspense fallback={null}>
          <LazyHerdrCoreComputerDialog
            computerId={activeTerminal.computer_id}
            computerName={activeTerminal.computer_name}
            initialAddress={activeTerminal.address}
            isDesktopLocalComputer={
              desktopComputer?.status?.computerId === activeTerminal.computer_id
            }
            onClose={() => setActiveTerminal(null)}
            teamHubApi={runtime.client.api}
          />
        </Suspense>
      ) : null}
    </div>
  );

  return createPortal(drawer, document.body);
}

function SectionHeading({
  count,
  icon,
  title,
}: {
  count: number;
  icon: React.ReactNode;
  title: string;
}) {
  return (
    <div className="mb-2 flex items-center justify-between">
      <h3 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        {icon}
        {title}
      </h3>
      <span className="text-2xs font-medium text-app-subtle tabular-nums">
        {count}
      </span>
    </div>
  );
}

function InboxErrorState({
  description,
  onRetry,
  retrying,
  retryLabel,
  title,
}: {
  description: string;
  onRetry: () => void;
  retrying: boolean;
  retryLabel: string;
  title: string;
}) {
  return (
    <div
      className="flex flex-col items-center justify-center rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-5 py-10 text-center"
      role="alert"
    >
      <span className="flex size-9 items-center justify-center rounded-full bg-card text-(--app-status-danger-text)">
        <Icon icon={AlertCircleIcon} size={18} />
      </span>
      <p className="mt-3 text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1 max-w-xs text-xs leading-5 text-(--app-status-danger-text)">
        {description}
      </p>
      <button
        className="mt-4 inline-flex min-h-8 items-center rounded-lg border border-(--app-status-danger-border) bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [@media(pointer:coarse)]:min-h-10"
        disabled={retrying}
        onClick={onRetry}
        type="button"
      >
        {retryLabel}
      </button>
    </div>
  );
}

function InboxLoadingSkeleton({
  compact = false,
  label,
}: {
  compact?: boolean;
  label: string;
}) {
  const rows = compact ? [0] : [0, 1, 2];
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="space-y-3"
      data-testid="action-center-loading"
      role="status"
    >
      <span className="sr-only">{label}</span>
      {rows.map((index) => (
        <div
          className="rounded-xl border border-border bg-card p-3"
          key={index}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="h-3.5 w-32 rounded bg-app-surface-soft motion-safe:animate-pulse" />
            <div className="h-6 w-16 rounded-lg bg-app-surface-soft motion-safe:animate-pulse" />
          </div>
          <div className="mt-2.5 h-3 w-4/5 rounded bg-app-surface-soft motion-safe:animate-pulse" />
          <div className="mt-1.5 h-3 w-3/5 rounded bg-app-surface-soft motion-safe:animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function CalmEmptyState({
  action,
  description,
  title,
}: {
  action?: { label: string; onClick: () => void };
  description: string;
  title: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-app-border bg-app-surface-soft/40 px-5 py-10 text-center">
      <span className="flex size-9 items-center justify-center rounded-full bg-app-status-success-surface text-app-status-success-text">
        <Icon icon={Tick02Icon} size={18} />
      </span>
      <p className="mt-3 text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1 max-w-xs text-xs leading-5 text-app-muted">
        {description}
      </p>
      {action ? (
        <button
          className="mt-4 inline-flex min-h-8 items-center rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-10"
          onClick={action.onClick}
          type="button"
        >
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

function DrawerRoomAvatar({ room }: { room: TeamHubRoomListItem }) {
  if (room.kind === "direct" && room.direct_peer) {
    return (
      <ActorAvatar
        actorId={room.direct_peer.id}
        kind={room.direct_peer.kind}
        name={room.direct_peer.display_name}
        size="nav"
      />
    );
  }
  return (
    <RoomAvatar
      members={spokenRoomFace(
        room.member_preview ?? [],
        room.latest_message?.author,
      )}
    />
  );
}

function roomDisplayName(room: TeamHubRoomListItem): string {
  return room.kind === "direct" && room.direct_peer
    ? room.direct_peer.display_name
    : room.name;
}
