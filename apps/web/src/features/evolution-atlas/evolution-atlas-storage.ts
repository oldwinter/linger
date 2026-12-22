/**
 * Lightweight browser-local persistence for the LingerX Evolution Atlas.
 *
 * Kept intentionally tiny and free of manifest/UI imports so entry points such
 * as AccountMenu can check for an unseen evolution pulse with negligible
 * initial-bundle footprint.
 */

export const EVOLUTION_ATLAS_SEEN_VERSION_KEY =
  "lingerx.evolutionAtlas.seenVersion.v1";

export const EVOLUTION_ATLAS_EXPLORED_KEY =
  "lingerx.evolutionAtlas.exploredNodes.v1";

export const EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY =
  "lingerx.evolutionAtlas.inspectorPinned.v1";

export const EVOLUTION_ATLAS_CHANGE_EVENT = "linger:evolution-atlas-changed";

/** Latest Evolution Atlas edition marker tied to current fork milestones. */
export const EVOLUTION_ATLAS_EDITION = "0.13.0.20261222";

const MAX_STORED_NODE_IDS = 128;

export interface ExploredNodeState {
  readonly manual: ReadonlySet<string>;
  readonly dismissed: ReadonlySet<string>;
}

function getStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function emitEvolutionAtlasChange(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVOLUTION_ATLAS_CHANGE_EVENT));
}

export function subscribeEvolutionAtlasChange(
  listener: () => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === EVOLUTION_ATLAS_SEEN_VERSION_KEY ||
      event.key === EVOLUTION_ATLAS_EXPLORED_KEY ||
      event.key === EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY
    ) {
      listener();
    }
  };
  window.addEventListener(EVOLUTION_ATLAS_CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(EVOLUTION_ATLAS_CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function readEvolutionAtlasSeenVersion(
  storage: Pick<Storage, "getItem"> | undefined = getStorage(),
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(EVOLUTION_ATLAS_SEEN_VERSION_KEY);
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Returns true when the user has not yet opened the current Evolution Atlas
 * edition (or when Desktop reports an upgraded version newer than seen).
 */
export function hasUnseenEvolutionPulse(
  options: {
    readonly desktopVersion?: string;
    readonly storage?: Pick<Storage, "getItem">;
  } = {},
): boolean {
  const target = resolveAtlasEditionMarker(options.desktopVersion);
  const seen = readEvolutionAtlasSeenVersion(options.storage);
  return seen !== target;
}

export function resolveAtlasEditionMarker(desktopVersion?: string): string {
  const cleanDesktop =
    typeof desktopVersion === "string"
      ? desktopVersion.trim().replace(/^v/i, "")
      : "";
  return cleanDesktop
    ? `${EVOLUTION_ATLAS_EDITION}@${cleanDesktop}`
    : EVOLUTION_ATLAS_EDITION;
}

export function markEvolutionAtlasSeen(
  desktopVersion?: string,
  storage: Pick<Storage, "setItem"> | undefined = getStorage(),
): void {
  if (!storage) return;
  const target = resolveAtlasEditionMarker(desktopVersion);
  try {
    storage.setItem(EVOLUTION_ATLAS_SEEN_VERSION_KEY, target);
    emitEvolutionAtlasChange();
  } catch {
    // Private browsing or quota errors must never break navigation.
  }
}

function sanitizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 80 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_STORED_NODE_IDS) break;
  }
  return result;
}

export function readExploredNodeState(
  storage: Pick<Storage, "getItem"> | undefined = getStorage(),
): ExploredNodeState {
  if (!storage) {
    return { manual: new Set(), dismissed: new Set() };
  }
  try {
    const raw = storage.getItem(EVOLUTION_ATLAS_EXPLORED_KEY);
    if (!raw) return { manual: new Set(), dismissed: new Set() };
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { manual: new Set(), dismissed: new Set() };
    }
    return {
      manual: new Set(sanitizeIdList(parsed.manual)),
      dismissed: new Set(sanitizeIdList(parsed.dismissed)),
    };
  } catch {
    return { manual: new Set(), dismissed: new Set() };
  }
}

function writeExploredNodeState(
  state: ExploredNodeState,
  storage: Pick<Storage, "setItem"> | undefined = getStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      EVOLUTION_ATLAS_EXPLORED_KEY,
      JSON.stringify({
        version: 1,
        manual: [...state.manual].slice(0, MAX_STORED_NODE_IDS),
        dismissed: [...state.dismissed].slice(0, MAX_STORED_NODE_IDS),
      }),
    );
    emitEvolutionAtlasChange();
  } catch {
    // Ignore storage write failures cleanly.
  }
}

export function recordExploredNode(
  nodeId: string,
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = getStorage(),
): ExploredNodeState {
  const current = readExploredNodeState(storage);
  const manual = new Set(current.manual);
  const dismissed = new Set(current.dismissed);
  manual.add(nodeId);
  dismissed.delete(nodeId);
  const next: ExploredNodeState = { manual, dismissed };
  writeExploredNodeState(next, storage);
  return next;
}

export function toggleExploredNode(
  nodeId: string,
  currentlyExplored: boolean,
  storage: Pick<Storage, "getItem" | "setItem"> | undefined = getStorage(),
): ExploredNodeState {
  const current = readExploredNodeState(storage);
  const manual = new Set(current.manual);
  const dismissed = new Set(current.dismissed);
  if (currentlyExplored) {
    manual.delete(nodeId);
    dismissed.add(nodeId);
  } else {
    manual.add(nodeId);
    dismissed.delete(nodeId);
  }
  const next: ExploredNodeState = { manual, dismissed };
  writeExploredNodeState(next, storage);
  return next;
}

/**
 * Reads the user's desktop Specimen Inspector pin preference. Defaults to
 * `false` so Evolution Atlas opens in full 6-column panoramic view.
 */
export function readInspectorPinned(
  storage: Pick<Storage, "getItem"> | undefined = getStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY) === "pinned";
  } catch {
    return false;
  }
}

/**
 * Persists whether the desktop Specimen Inspector stays pinned open across
 * visits (`"pinned"` vs `"collapsed"`).
 */
export function writeInspectorPinned(
  pinned: boolean,
  storage: Pick<Storage, "setItem"> | undefined = getStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      EVOLUTION_ATLAS_INSPECTOR_PINNED_KEY,
      pinned ? "pinned" : "collapsed",
    );
    emitEvolutionAtlasChange();
  } catch {
    // Ignore storage write failures cleanly.
  }
}
