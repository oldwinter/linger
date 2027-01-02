import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import type { ActivityEntry } from "../activity-group/activity-group-model";

type Listener = () => void;

export interface ActiveThreadActivityIdentity {
  readonly agentIds: readonly string[];
  readonly runIds: readonly string[];
}

export interface ThreadTailActivitySnapshot {
  /** Agents of live groups that carry no run ID (the only agent fallback). */
  readonly agentIds: ReadonlySet<string>;
  readonly runIds: ReadonlySet<string>;
}

const EMPTY: ThreadTailActivitySnapshot = Object.freeze({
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
  const clean = roomId?.trim();
  return clean ? `${tenantId?.trim() ?? ""}\0${clean}` : null;
}

export function extractActivityGroupSubjectIds(
  entries: readonly ActivityEntry[],
): ActiveThreadActivityIdentity {
  const agents = new Set<string>();
  const runs = new Set<string>();
  for (const e of entries) {
    if (e.kind === "background_task") {
      if (e.task.assignee_agent_id) agents.add(e.task.assignee_agent_id);
      if (e.task.task_id) runs.add(e.task.task_id);
      if (e.task.work_item_id) runs.add(e.task.work_item_id);
    } else if (e.kind === "memory_update") {
      if (e.event.agent.id) agents.add(e.event.agent.id);
    } else {
      const actor =
        "sender" in e
          ? e.sender
          : "message" in e
            ? e.message.author
            : undefined;
      if (actor?.kind === "agent" && actor.id) agents.add(actor.id);
      const runId = "message" in e ? e.message.reply_telemetry?.run_id : "";
      if (runId) runs.add(runId);
    }
  }
  return { agentIds: [...agents], runIds: [...runs] };
}

function syncRoom(key: string): void {
  const groups = groupsByRoom.get(key);
  if (!groups?.size) {
    groupsByRoom.delete(key);
    snapshotByRoom.delete(key);
  } else {
    const agentIds = new Set<string>();
    const runIds = new Set<string>();
    for (const g of groups.values()) {
      if (!g.runIds.length) for (const id of g.agentIds) agentIds.add(id);
      for (const id of g.runIds) runIds.add(id);
    }
    snapshotByRoom.set(key, { agentIds, runIds });
  }
  listenersByRoom.get(key)?.forEach((fn) => fn());
}

export function setThreadTailActivityGroup(
  roomKey: string | null,
  groupKey: string,
  identity: ActiveThreadActivityIdentity | null,
): void {
  if (!roomKey || !groupKey) return;
  const groups = groupsByRoom.get(roomKey);
  if (!identity || (!identity.agentIds.length && !identity.runIds.length)) {
    if (groups?.delete(groupKey)) syncRoom(roomKey);
    return;
  }
  const prev = groups?.get(groupKey);
  if (
    prev &&
    prev.agentIds.join() === identity.agentIds.join() &&
    prev.runIds.join() === identity.runIds.join()
  ) {
    return;
  }
  if (groups) groups.set(groupKey, identity);
  else groupsByRoom.set(roomKey, new Map([[groupKey, identity]]));
  syncRoom(roomKey);
}

export function getThreadTailActivitySnapshot(
  roomKey: string | null,
): ThreadTailActivitySnapshot {
  return (roomKey && snapshotByRoom.get(roomKey)) || EMPTY;
}

export function isDockRunRepresentedInThread(
  snapshot: ThreadTailActivitySnapshot,
  target: {
    readonly agentId?: string;
    readonly runId?: string;
    readonly runStatusId?: string;
  },
): boolean {
  if (target.runId || target.runStatusId) {
    return Boolean(
      (target.runId && snapshot.runIds.has(target.runId)) ||
      (target.runStatusId && snapshot.runIds.has(target.runStatusId)),
    );
  }
  return Boolean(target.agentId && snapshot.agentIds.has(target.agentId));
}

export function useRegisterLiveActivityGroup(
  tenantId: string | undefined,
  roomId: string | undefined,
  groupKey: string,
  live: boolean,
  entries: readonly ActivityEntry[],
): void {
  const roomKey = makeLiveNarrationRoomKey(tenantId, roomId);
  const ids = useMemo(
    () => (live && roomKey ? extractActivityGroupSubjectIds(entries) : null),
    [entries, live, roomKey],
  );
  useEffect(() => {
    if (!roomKey || !ids) return;
    setThreadTailActivityGroup(roomKey, groupKey, ids);
    return () => setThreadTailActivityGroup(roomKey, groupKey, null);
  }, [groupKey, ids, roomKey]);
}

export function useLiveNarrationDedupe(input: {
  readonly agentId?: string;
  readonly disabled?: boolean;
  readonly roomId?: string;
  readonly runId?: string;
  readonly runStatusId?: string;
  readonly tenantId?: string;
}): boolean {
  const roomKey = makeLiveNarrationRoomKey(input.tenantId, input.roomId);
  const subscribe = useCallback(
    (listener: Listener) => {
      if (!roomKey) return () => undefined;
      let set = listenersByRoom.get(roomKey);
      if (!set) {
        set = new Set();
        listenersByRoom.set(roomKey, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) listenersByRoom.delete(roomKey);
      };
    },
    [roomKey],
  );
  const getSnapshot = useCallback(
    () => getThreadTailActivitySnapshot(roomKey),
    [roomKey],
  );
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return !input.disabled && isDockRunRepresentedInThread(snap, input);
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
