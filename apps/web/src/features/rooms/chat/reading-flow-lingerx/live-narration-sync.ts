/**
 * Lightweight in-memory room-scoped pub/sub synchronizing active turn-tail
 * narration rendered inside `MessageTimeline` with `RoomExecutionDock`, so
 * identical live status text is never duplicated in both the thread and the
 * bottom dock simultaneously.
 */

type Listener = () => void;

const narrationByRoomKey = new Map<string, string>();
const listenersByRoomKey = new Map<string, Set<Listener>>();

export function makeLiveNarrationRoomKey(
  tenantId: string | undefined,
  roomId: string | undefined,
): string | null {
  const cleanRoom = roomId?.trim();
  if (!cleanRoom) return null;
  return JSON.stringify([tenantId?.trim() ?? "", cleanRoom]);
}

export function normalizeNarrationForComparison(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLocaleLowerCase();
}

function notify(key: string): void {
  const listeners = listenersByRoomKey.get(key);
  if (!listeners || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

export function setThreadTailNarration(
  key: string | null,
  narration: string | null,
): void {
  if (!key) return;
  const normalized = narration
    ? normalizeNarrationForComparison(narration)
    : "";
  const prev = narrationByRoomKey.get(key) ?? "";
  if (prev === normalized) return;
  if (!normalized) {
    narrationByRoomKey.delete(key);
  } else {
    narrationByRoomKey.set(key, normalized);
  }
  notify(key);
}

export function getThreadTailNarration(key: string | null): string {
  if (!key) return "";
  return narrationByRoomKey.get(key) ?? "";
}

export function subscribeThreadTailNarration(
  key: string | null,
  listener: Listener,
): () => void {
  if (!key) return () => undefined;
  let listeners = listenersByRoomKey.get(key);
  if (!listeners) {
    listeners = new Set();
    listenersByRoomKey.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByRoomKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      listenersByRoomKey.delete(key);
    }
  };
}

/**
 * True when the dock's active status line duplicates narration already rendered
 * at the active turn tail inside the thread.
 */
export function isDockNarrationDuplicatedByThread(
  threadNarration: string,
  dockStatusText: string,
): boolean {
  const normThread = normalizeNarrationForComparison(threadNarration);
  const normDock = normalizeNarrationForComparison(dockStatusText);
  if (!normThread || !normDock) return false;
  return (
    normThread === normDock ||
    normThread.includes(normDock) ||
    normDock.includes(normThread)
  );
}

export function resetLiveNarrationSyncForTest(): void {
  narrationByRoomKey.clear();
  listenersByRoomKey.clear();
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(resetLiveNarrationSyncForTest);
}
