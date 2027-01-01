import { useCallback, useMemo, useSyncExternalStore } from "react";

import type { ActivityEntry } from "../activity-group/activity-group-model";

type Listener = () => void;

export interface ActiveThreadActivityIdentity {
  readonly agentIds: readonly string[];
  readonly runIds: readonly string[];
}

export interface ThreadTailActivitySnapshot {
  readonly agentIds: ReadonlySet<string>;
  readonly runIds: ReadonlySet<string>;
}

const EMPTY_SNAPSHOT: ThreadTailActivitySnapshot = Object.freeze({
  agentIds: new Set<string>(),
  runIds: new Set<string>(),
});

const groupsByRoom = new Map<
  string,
  Map<string, ActiveThreadActivityIdentity>
>();
const snapshotByRoom = new Map<string, ThreadTailActivitySnapshot>();
const listenersByRoom = new Map<string, Set<Listener>>();

export function makeLiveNarrationRoomKey(
  tenantId: string | undefined,
  roomId: string | undefined,
): string | null {
  const cleanRoom = roomId?.trim();
  return cleanRoom ? JSON.stringify([tenantId?.trim() ?? "", cleanRoom]) : null;
}

/**
 * Extracts structured agent and task/work-item IDs from a live
 * `AgentActivityGroup` so `RoomExecutionDock` deduplicates strictly by
 * identity without comparing translated prose.
 */
export function extractActivityGroupSubjectIds(
  entries: readonly ActivityEntry[],
): ActiveThreadActivityIdentity {
  const agentIds = new Set<string>();
  const runIds = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "background_task") {
      if (entry.task.assignee_agent_id) {
        agentIds.add(entry.task.assignee_agent_id);
      }
      if (entry.task.task_id) runIds.add(entry.task.task_id);
      if (entry.task.work_item_id) runIds.add(entry.task.work_item_id);
    } else if (entry.kind === "memory_update") {
      if (entry.event.agent.id) agentIds.add(entry.event.agent.id);
    } else if (
      entry.kind === "agent_comm" ||
      entry.kind === "agent_dispatch" ||
      entry.kind === "agent_progress"
    ) {
      if (entry.sender.kind === "agent" && entry.sender.id) {
        agentIds.add(entry.sender.id);
      }
    } else if (entry.kind === "settled_card" || entry.kind === "room_notice") {
      if (entry.message.author.kind === "agent" && entry.message.author.id) {
        agentIds.add(entry.message.author.id);
      }
    }
  }
  return { agentIds: [...agentIds].sort(), runIds: [...runIds].sort() };
}

function syncRoom(roomKey: string): void {
  const groups = groupsByRoom.get(roomKey);
  if (!groups || groups.size === 0) {
    groupsByRoom.delete(roomKey);
    snapshotByRoom.delete(roomKey);
  } else {
    const agentIds = new Set<string>();
    const runIds = new Set<string>();
    for (const entry of groups.values()) {
      for (const id of entry.agentIds) agentIds.add(id);
      for (const id of entry.runIds) runIds.add(id);
    }
    snapshotByRoom.set(roomKey, { agentIds, runIds });
  }
  const listeners = listenersByRoom.get(roomKey);
  if (listeners) {
    for (const listener of [...listeners]) listener();
  }
}

export function setThreadTailActivityGroup(
  roomKey: string | null,
  groupKey: string,
  identity: ActiveThreadActivityIdentity | null,
): void {
  if (!roomKey || !groupKey) return;
  const groups = groupsByRoom.get(roomKey);
  if (
    !identity ||
    (identity.agentIds.length === 0 && identity.runIds.length === 0)
  ) {
    if (!groups?.delete(groupKey)) return;
    syncRoom(roomKey);
    return;
  }
  const prev = groups?.get(groupKey);
  if (
    prev &&
    prev.agentIds.join("\0") === identity.agentIds.join("\0") &&
    prev.runIds.join("\0") === identity.runIds.join("\0")
  ) {
    return;
  }
  const next = groups ?? new Map<string, ActiveThreadActivityIdentity>();
  next.set(groupKey, identity);
  groupsByRoom.set(roomKey, next);
  syncRoom(roomKey);
}

export function getThreadTailActivitySnapshot(
  roomKey: string | null,
): ThreadTailActivitySnapshot {
  return (roomKey && snapshotByRoom.get(roomKey)) || EMPTY_SNAPSHOT;
}

export function subscribeThreadTailActivity(
  roomKey: string | null,
  listener: Listener,
): () => void {
  if (!roomKey) return () => undefined;
  let listeners = listenersByRoom.get(roomKey);
  if (!listeners) {
    listeners = new Set();
    listenersByRoom.set(roomKey, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) listenersByRoom.delete(roomKey);
  };
}

export function isDockRunRepresentedInThread(
  snapshot: ThreadTailActivitySnapshot,
  target: {
    readonly agentId?: string;
    readonly runId?: string;
    readonly runStatusId?: string;
  },
): boolean {
  return Boolean(
    (target.runId && snapshot.runIds.has(target.runId)) ||
    (target.runStatusId && snapshot.runIds.has(target.runStatusId)) ||
    (target.agentId && snapshot.agentIds.has(target.agentId)),
  );
}

export function useLiveNarrationDedupe(input: {
  readonly agentId?: string;
  readonly disabled?: boolean;
  readonly roomId?: string;
  readonly runId?: string;
  readonly runStatusId?: string;
  readonly tenantId?: string;
}): boolean {
  const roomKey = useMemo(
    () => makeLiveNarrationRoomKey(input.tenantId, input.roomId),
    [input.roomId, input.tenantId],
  );
  const subscribe = useCallback(
    (listener: () => void) => subscribeThreadTailActivity(roomKey, listener),
    [roomKey],
  );
  const getSnapshot = useCallback(
    () => getThreadTailActivitySnapshot(roomKey),
    [roomKey],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return (
    !input.disabled &&
    isDockRunRepresentedInThread(snapshot, {
      agentId: input.agentId,
      runId: input.runId,
      runStatusId: input.runStatusId,
    })
  );
}

export function resetLiveNarrationSyncForTest(): void {
  groupsByRoom.clear();
  snapshotByRoom.clear();
  listenersByRoom.clear();
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(resetLiveNarrationSyncForTest);
}
