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

function tombstoneKey(actorId: string, roomId?: string | null) {
  return `${actorId}\0${roomId ?? ""}`;
}

export interface StudioSelectionStore {
  get: () => StudioSelectionHandoff;
  set: (next: StudioSelectionHandoff) => void;
  subscribe: (listener: () => void) => () => void;
  setTowerMounted: (mounted: boolean) => void;
  isTowerMounted: () => boolean;
  markInvalidated: (actorId: string, roomId?: string | null) => void;
  clearInvalidated: (actorId: string, roomId?: string | null) => void;
  isInvalidated: (actorId: string, roomId?: string | null) => boolean;
}

export function createStudioSelectionStore(
  initial: StudioSelectionHandoff = {},
): StudioSelectionStore {
  let current = normalizeStudioSelection(initial);
  let towerMounted = false;
  const invalidated = new Set<string>();
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next) {
      const normalized = normalizeStudioSelection(next);
      if (normalized.actorId) {
        invalidated.delete(tombstoneKey(normalized.actorId, normalized.roomId));
        invalidated.delete(tombstoneKey(normalized.actorId, null));
      }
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
    setTowerMounted(mounted) {
      towerMounted = mounted;
    },
    isTowerMounted: () => towerMounted,
    markInvalidated(actorId, roomId) {
      invalidated.add(tombstoneKey(actorId, roomId));
      invalidated.add(tombstoneKey(actorId, null));
    },
    clearInvalidated(actorId, roomId) {
      invalidated.delete(tombstoneKey(actorId, roomId));
      invalidated.delete(tombstoneKey(actorId, null));
    },
    isInvalidated(actorId, roomId) {
      return (
        invalidated.has(tombstoneKey(actorId, roomId)) ||
        invalidated.has(tombstoneKey(actorId, null))
      );
    },
  };
}
