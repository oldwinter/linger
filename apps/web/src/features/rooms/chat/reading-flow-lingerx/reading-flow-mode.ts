import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

import type { ActivityEntry } from "../activity-group/activity-group-model";

export type MessageReadingMode = "direct-borderless" | "group-bubble";

/** Line threshold above which outgoing user prompts auto-fold with a gradient fade. */
export const USER_PROMPT_FOLD_LINE_THRESHOLD = 6;

/** Default line-height in pixels matching `.message-markdown` (22px). */
export const DEFAULT_LINE_HEIGHT_PX = 22;

/** Vertical breathing room added above the exact line count before clamping. */
export const FOLD_VERTICAL_BUFFER_PX = 12;

/** Default collapsed height budget matching six lines of 22px prose plus buffer. */
export const USER_PROMPT_FOLD_MAX_HEIGHT_PX =
  USER_PROMPT_FOLD_LINE_THRESHOLD * DEFAULT_LINE_HEIGHT_PX +
  FOLD_VERTICAL_BUFFER_PX;

/** Conservative single-line width estimate used when DOM layout metrics are absent (e.g. jsdom). */
export const USER_PROMPT_FOLD_ESTIMATED_CHARS_PER_LINE = 72;

/** Short messages below both bounds cannot exceed six lines even on narrow viewports. */
const FAST_PATH_SHORT_CHARS = 100;
const FAST_PATH_SHORT_NEWLINES = 5;

/**
 * Determines whether a message uses the 1:1 Direct Room borderless prose column
 * or preserves a distinct speaker bubble (multi-participant Group Rooms, own
 * messages, secondary/mentioned agents in a direct room, human peers, and
 * typed decision/delivery cards).
 */
export function resolveMessageReadingMode(input: {
  readonly authorId?: string;
  readonly authorKind: "agent" | "human";
  readonly directAgentPeer?: Pick<TeamHubActorRef, "id" | "kind">;
  readonly hasCard: boolean;
  readonly isOwn: boolean;
}): MessageReadingMode {
  const matchesDirectPeer =
    input.directAgentPeer?.kind === "agent" &&
    Boolean(input.authorId) &&
    input.authorId === input.directAgentPeer.id;
  if (
    matchesDirectPeer &&
    input.authorKind === "agent" &&
    !input.isOwn &&
    !input.hasCard
  ) {
    return "direct-borderless";
  }
  return "group-bubble";
}

/**
 * Fast-path eligibility check avoiding ResizeObserver allocation on ordinary
 * short user messages while never skipping messages that could wrap past 6 lines.
 */
export function canUserPromptOverflow(plainText: string): boolean {
  return (
    plainText.length >= FAST_PATH_SHORT_CHARS ||
    (plainText.match(/\n/g)?.length ?? 0) >= FAST_PATH_SHORT_NEWLINES
  );
}

/**
 * Pure O(n) line-count heuristic used as fallback when DOM layout measurement
 * reports zero height (for example inside non-layout test environments).
 */
export function shouldFoldUserPromptByText(
  plainText: string,
  lineThreshold: number = USER_PROMPT_FOLD_LINE_THRESHOLD,
  charsPerLine: number = USER_PROMPT_FOLD_ESTIMATED_CHARS_PER_LINE,
): boolean {
  const normalized = plainText.trim();
  if (!normalized) return false;
  const paragraphs = normalized.split("\n");
  let estimatedLines = 0;
  for (const paragraph of paragraphs) {
    const length = paragraph.length;
    estimatedLines += length === 0 ? 1 : Math.ceil(length / charsPerLine);
    if (estimatedLines > lineThreshold) return true;
  }
  return false;
}

type LiveNarrationListener = () => void;

export interface ActiveThreadActivityIdentity {
  readonly agentIds: readonly string[];
  readonly runIds: readonly string[];
}

export interface ThreadTailActivitySnapshot {
  /** Agents of live groups that carry no run ID (the only agent fallback). */
  readonly agentIds: ReadonlySet<string>;
  readonly runIds: ReadonlySet<string>;
}

const EMPTY_THREAD_TAIL_ACTIVITY: ThreadTailActivitySnapshot = Object.freeze({
  agentIds: new Set<string>(),
  runIds: new Set<string>(),
});

const groupsByRoom = new Map<
  string,
  Map<string, ActiveThreadActivityIdentity>
>();
const snapshotByRoom = new Map<string, ThreadTailActivitySnapshot>();
const listenersByRoom = new Map<string, Set<LiveNarrationListener>>();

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

function syncLiveNarrationRoom(key: string): void {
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
    if (groups?.delete(groupKey)) syncLiveNarrationRoom(roomKey);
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
  syncLiveNarrationRoom(roomKey);
}

export function getThreadTailActivitySnapshot(
  roomKey: string | null,
): ThreadTailActivitySnapshot {
  return (roomKey && snapshotByRoom.get(roomKey)) || EMPTY_THREAD_TAIL_ACTIVITY;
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
    (listener: LiveNarrationListener) => {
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
