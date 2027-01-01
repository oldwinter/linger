import {
  notifyPreferenceChange,
  registerAccountPreferenceCleaner,
  removePreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { outfits, type Outfit } from "./wardrobe";

export type Clothes = Record<string, Outfit>;
export type CharacterMode = "bots" | "minis";
export type FigureOverrides = Record<string, string>;

const FIGURE_ID_RE = /^(?:band|beat|note)_(?:0[1-9]|1[0-9]|2[0-7])$/;
const FIGURE_OVERRIDES_CHANGE_EVENT = "lingerx:tower-figures-changed";

registerAccountPreferenceCleaner(() => {
  removePreferenceKeys(["lingerx:tower:outfits:"]);
  notifyPreferenceChange(FIGURE_OVERRIDES_CHANGE_EVENT);
});

function key(tenant: string) {
  return "lingerx:tower:outfits:" + tenant;
}
function modeKey(tenant: string) {
  return "lingerx:tower:outfits:mode:" + tenant;
}
function figuresKey(tenant: string) {
  return "lingerx:tower:outfits:figures:" + tenant;
}
export function readOutfits(tenant: string): Clothes {
  try {
    const values: unknown = JSON.parse(
      localStorage.getItem(key(tenant)) ?? "{}",
    );
    if (values && typeof values === "object")
      return Object.fromEntries(
        Object.entries(values).filter(
          ([, value]) =>
            typeof value === "string" && Object.hasOwn(outfits, value),
        ),
      );
  } catch {
    /* Storage can be unavailable. */
  }
  return {};
}
export function saveOutfits(tenant: string, values: Clothes) {
  try {
    localStorage.setItem(key(tenant), JSON.stringify(values));
  } catch {
    /* Keep the session selection. */
  }
}

export function readCharacterMode(tenant: string): CharacterMode {
  try {
    const value = localStorage.getItem(modeKey(tenant));
    if (value === "minis" || value === "bots") return value;
  } catch {
    /* Storage can be unavailable. */
  }
  return "bots";
}

export function saveCharacterMode(tenant: string, mode: CharacterMode) {
  try {
    if (mode === "minis") localStorage.setItem(modeKey(tenant), mode);
    else localStorage.removeItem(modeKey(tenant));
  } catch {
    /* Keep the session selection. */
  }
}

export function readFigureOverrides(tenant: string): FigureOverrides {
  try {
    const values: unknown = JSON.parse(
      localStorage.getItem(figuresKey(tenant)) ?? "{}",
    );
    if (values && typeof values === "object") {
      return Object.fromEntries(
        Object.entries(values).filter(
          ([actorId, value]) =>
            actorId !== "__proto__" &&
            actorId !== "constructor" &&
            actorId !== "prototype" &&
            typeof value === "string" &&
            FIGURE_ID_RE.test(value),
        ),
      );
    }
  } catch {
    /* Storage can be unavailable. */
  }
  return {};
}

export function saveFigureOverrides(tenant: string, values: FigureOverrides) {
  try {
    if (Object.keys(values).length > 0) {
      localStorage.setItem(figuresKey(tenant), JSON.stringify(values));
    } else {
      localStorage.removeItem(figuresKey(tenant));
    }
  } catch {
    /* Keep the session selection. */
  }
  notifyPreferenceChange(FIGURE_OVERRIDES_CHANGE_EVENT);
}

export function setFigureOverride(
  tenant: string,
  actorId: string,
  figureId?: string,
): FigureOverrides {
  const next = readFigureOverrides(tenant);
  if (
    !actorId ||
    actorId === "__proto__" ||
    actorId === "constructor" ||
    actorId === "prototype"
  ) {
    return next;
  }
  if (figureId && FIGURE_ID_RE.test(figureId)) {
    next[actorId] = figureId;
  } else {
    delete next[actorId];
  }
  saveFigureOverrides(tenant, next);
  return next;
}

export function subscribeFigureOverrides(listener: () => void): () => void {
  return subscribePreferenceChange(FIGURE_OVERRIDES_CHANGE_EVENT, listener);
}

function stowedKey(tenant: string) {
  return "lingerx:tower:stowed:" + tenant;
}

export function readStowed(tenant: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(
      localStorage.getItem(stowedKey(tenant)) ?? "[]",
    );
    if (Array.isArray(ids))
      return new Set(ids.filter((id) => typeof id === "string" && id));
  } catch {
    // Denied storage still allows session-only choices.
  }
  return new Set();
}

export function saveStowed(tenant: string, ids: ReadonlySet<string>) {
  try {
    if (ids.size)
      localStorage.setItem(stowedKey(tenant), JSON.stringify([...ids]));
    else localStorage.removeItem(stowedKey(tenant));
  } catch {
    // Keep the session selection.
  }
}
