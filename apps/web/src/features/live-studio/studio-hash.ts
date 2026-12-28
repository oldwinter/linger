export interface StudioSelectionHandoff {
  actorId?: string | null;
  roomId?: string | null;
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

export function normalizeStudioSelection(
  selection: StudioSelectionHandoff | null | undefined,
): StudioSelectionHandoff {
  return {
    actorId: selection?.actorId ?? null,
    roomId: selection?.roomId ?? null,
  };
}

export function sameStudioSelection(
  a: StudioSelectionHandoff,
  b: StudioSelectionHandoff,
): boolean {
  return (
    (a.actorId ?? null) === (b.actorId ?? null) &&
    (a.roomId ?? null) === (b.roomId ?? null)
  );
}

export interface StudioSelectionStore {
  get: () => StudioSelectionHandoff;
  set: (next: StudioSelectionHandoff) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createStudioSelectionStore(
  initial: StudioSelectionHandoff = {},
): StudioSelectionStore {
  let current = normalizeStudioSelection(initial);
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
  };
}
