import { useCallback, useEffect, useRef, useState } from "react";

import type { TenantRunningTask } from "../use-room-activity";
import {
  nextRecentlyCompletedTasks,
  RECENTLY_COMPLETED_TTL_MS,
  type RecentlyCompletedTask,
} from "../working-now";

const EMPTY_COMPLETED: readonly RecentlyCompletedTask[] = [];

function sameCompletedTasks(
  current: readonly RecentlyCompletedTask[],
  next: readonly RecentlyCompletedTask[],
): boolean {
  if (current.length !== next.length) return false;
  return current.every(
    (item, index) =>
      item.taskId === next[index]?.taskId &&
      item.completedAt === next[index]?.completedAt,
  );
}

/**
 * Tracks background Tasks that leave `runningTasks` in client session state
 * for `ttlMs`, automatically pruning expired entries and ignoring manually
 * dismissed or canceled Task IDs.
 */
export function useRecentlyCompletedTasks({
  activityHealthy = true,
  enabled = true,
  runningTasks,
  tenantId,
  ttlMs = RECENTLY_COMPLETED_TTL_MS,
}: {
  activityHealthy?: boolean;
  enabled?: boolean;
  runningTasks: readonly TenantRunningTask[];
  tenantId: string;
  ttlMs?: number;
}): {
  dismissTask: (taskId: string) => void;
  items: readonly RecentlyCompletedTask[];
  markIgnoredTask: (taskId: string) => void;
  unignoreTask: (taskId: string) => void;
} {
  const [completedState, setCompletedState] = useState<{
    items: RecentlyCompletedTask[];
    tenantId: string;
  }>(() => ({ items: [], tenantId }));
  const prevRunningTasksRef = useRef<{
    tasks: readonly TenantRunningTask[];
    tenantId: string;
  }>({ tasks: runningTasks, tenantId });
  const dismissedRef = useRef<{
    ids: Set<string>;
    tenantId: string;
  }>({ ids: new Set(), tenantId });

  const items =
    enabled && completedState.tenantId === tenantId
      ? completedState.items
      : EMPTY_COMPLETED;

  useEffect(() => {
    if (!enabled) return;
    if (dismissedRef.current.tenantId !== tenantId) {
      dismissedRef.current = { ids: new Set(), tenantId };
    }
    if (prevRunningTasksRef.current.tenantId !== tenantId) {
      prevRunningTasksRef.current = { tasks: runningTasks, tenantId };
      return;
    }
    if (!activityHealthy) return;
    const previousTasks = prevRunningTasksRef.current.tasks;
    prevRunningTasksRef.current = { tasks: runningTasks, tenantId };
    const nowMs = Date.now();
    const dismissedIds = dismissedRef.current.ids;
    setCompletedState((current) => {
      const priorItems = current.tenantId === tenantId ? current.items : [];
      const nextItems = nextRecentlyCompletedTasks({
        currentTasks: runningTasks,
        dismissedIds,
        now: nowMs,
        previousCompleted: priorItems,
        previousTasks,
        ttlMs,
      });
      if (
        current.tenantId === tenantId &&
        sameCompletedTasks(priorItems, nextItems)
      ) {
        return current;
      }
      return { items: nextItems, tenantId };
    });
  }, [activityHealthy, enabled, runningTasks, tenantId, ttlMs]);

  useEffect(() => {
    if (!enabled || items.length === 0 || typeof window === "undefined") return;
    const earliestExpiry = items.reduce(
      (min, item) => Math.min(min, item.completedAt + ttlMs),
      Infinity,
    );
    const delay = Math.max(50, earliestExpiry - Date.now());
    const timer = window.setTimeout(() => {
      const currentNow = Date.now();
      setCompletedState((current) => {
        if (current.tenantId !== tenantId) return current;
        const kept = current.items.filter(
          (item) => currentNow - item.completedAt < ttlMs,
        );
        return kept.length === current.items.length
          ? current
          : { items: kept, tenantId };
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [enabled, items, tenantId, ttlMs]);

  const markIgnoredTask = useCallback(
    (taskId: string) => {
      if (dismissedRef.current.tenantId !== tenantId) {
        dismissedRef.current = { ids: new Set(), tenantId };
      }
      dismissedRef.current.ids.add(taskId);
    },
    [tenantId],
  );

  const unignoreTask = useCallback(
    (taskId: string) => {
      if (dismissedRef.current.tenantId !== tenantId) return;
      dismissedRef.current.ids.delete(taskId);
    },
    [tenantId],
  );

  const dismissTask = useCallback(
    (taskId: string) => {
      markIgnoredTask(taskId);
      setCompletedState((current) =>
        current.tenantId !== tenantId
          ? current
          : {
              items: current.items.filter((item) => item.taskId !== taskId),
              tenantId,
            },
      );
    },
    [markIgnoredTask, tenantId],
  );

  return { dismissTask, items, markIgnoredTask, unignoreTask };
}
