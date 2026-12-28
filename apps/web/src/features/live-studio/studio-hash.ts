export interface StudioSelectionHandoff {
  actorId?: string | null;
  roomId?: string | null;
  /**
   * True when `roomId` was explicitly cleared because authoritative rooms
   * confirmed the room was archived/deleted, so 2D does not reconstruct the
   * removed room from a stale snapshot's `agent.room_id`.
   */
  roomCleared?: boolean;
}

export interface StudioHistoryState {
  studioGen?: number;
  studioCleared?: boolean;
}

export type StudioViewHash = "" | "#tower" | "#canvas";

export interface ParsedStudioHash {
  view: StudioViewHash;
  rawView: string;
  selection: StudioSelectionHandoff;
  hasSelectionParams: boolean;
}

export function parseStudioHash(hash: string): ParsedStudioHash {
  const [rawView = "", query = ""] = hash.split("?");
  const view: StudioViewHash =
    rawView === "#tower" || rawView === "#canvas" ? rawView : "";
  if (!query) {
    return { view, rawView, selection: {}, hasSelectionParams: false };
  }
  const params = new URLSearchParams(query);
  const actorId = params.get("actor");
  const roomId = params.get("room");
  return {
    view,
    rawView,
    selection: { actorId, roomId },
    hasSelectionParams: Boolean(actorId || roomId),
  };
}

export function isTowerHash(hash: string): boolean {
  return parseStudioHash(hash).view === "#tower";
}

export function buildTowerHash(selection: StudioSelectionHandoff): string {
  const params = new URLSearchParams();
  if (selection.actorId) params.set("actor", selection.actorId);
  if (selection.roomId) params.set("room", selection.roomId);
  const query = params.toString();
  return query ? `#tower?${query}` : "#tower";
}

export function buildStudioUrl(
  location: { pathname: string; search: string },
  hash: string,
): string {
  return `${location.pathname}${location.search}${hash}`;
}

export function readStudioHistoryState(state: unknown): StudioHistoryState {
  if (!state || typeof state !== "object") return {};
  const record = state as Record<string, unknown>;
  return {
    ...(typeof record.studioGen === "number"
      ? { studioGen: record.studioGen }
      : {}),
    ...(record.studioCleared === true ? { studioCleared: true } : {}),
  };
}

export function isUnmodifiedPrimaryClick(event: {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented?: boolean;
}): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

export function normalizeStudioSelection(
  selection: StudioSelectionHandoff | null | undefined,
): StudioSelectionHandoff {
  return {
    actorId: selection?.actorId ?? null,
    roomId: selection?.roomId ?? null,
    ...(selection?.roomCleared ? { roomCleared: true } : {}),
  };
}

export function sameStudioSelection(
  a: StudioSelectionHandoff,
  b: StudioSelectionHandoff,
): boolean {
  return (
    (a.actorId ?? null) === (b.actorId ?? null) &&
    (a.roomId ?? null) === (b.roomId ?? null) &&
    Boolean(a.roomCleared) === Boolean(b.roomCleared)
  );
}

function stationKey(actorId: string, roomId: string) {
  return `${actorId}\0${roomId}`;
}

export interface StudioSelectionStore {
  get: () => StudioSelectionHandoff;
  set: (next: StudioSelectionHandoff) => void;
  subscribe: (listener: () => void) => () => void;
  currentGen: () => number;
  markInvalidated: (actorId: string, roomId: string) => number;
  isEntryInvalidated: (
    actorId: string,
    roomId: string | null | undefined,
    entryGen: number,
  ) => boolean;
}

export function createStudioSelectionStore(
  initial: StudioSelectionHandoff = {},
): StudioSelectionStore {
  let current = normalizeStudioSelection(initial);
  let generation = 0;
  // Monotonic per-(actor, room) invalidation generations — NEVER wiped by later
  // fresh reselections and NEVER wildcarded across unrelated rooms.
  const invalidatedGenByStation = new Map<string, number>();
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next) {
      const normalized = normalizeStudioSelection(next);
      if (sameStudioSelection(current, normalized)) return;
      current = normalized;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    currentGen: () => generation,
    markInvalidated(actorId, roomId) {
      generation++;
      invalidatedGenByStation.set(stationKey(actorId, roomId), generation);
      return generation;
    },
    isEntryInvalidated(actorId, roomId, entryGen) {
      if (!roomId) return false;
      const invGen = invalidatedGenByStation.get(stationKey(actorId, roomId));
      return invGen !== undefined && entryGen < invGen;
    },
  };
}
