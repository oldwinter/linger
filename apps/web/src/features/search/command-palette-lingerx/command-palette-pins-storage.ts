import { useCallback, useSyncExternalStore } from "react";

import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

import type { SearchResult } from "../global-search-model";

export const COMMAND_PALETTE_PINS_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.commandPalettePins;
export const MAX_PINNED_COMMAND_PALETTE_ITEMS = 8;

const COMMAND_PALETTE_PINS_CHANGED = "lingerx:command-palette-pins-changed";
const EMPTY_PINS: readonly string[] = Object.freeze([]);

const fallbackStore = new Map<string, readonly string[]>();
const snapshotCache = new Map<
  string,
  { readonly raw: string | null; readonly value: readonly string[] }
>();

function storageKey(tenantId: string): string {
  return `${COMMAND_PALETTE_PINS_PREFIX}${tenantId}`;
}

function sanitizePinnedIds(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return EMPTY_PINS;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    if (result.length >= MAX_PINNED_COMMAND_PALETTE_ITEMS) break;
  }
  return result.length > 0 ? result : EMPTY_PINS;
}

/**
 * Returns the canonical pin key for pinnable command-palette rows (commands,
 * settings, and navigation places), or null for non-pinnable rows.
 */
export function canonicalPinId(result: SearchResult): string | null {
  if (result.kind === "command") return result.command.id;
  if (result.kind === "place") return result.place.id;
  return null;
}

export function readCommandPalettePins(tenantId: string): readonly string[] {
  if (!tenantId) return EMPTY_PINS;
  const key = storageKey(tenantId);
  try {
    const raw = window.localStorage.getItem(key);
    const cached = snapshotCache.get(tenantId);
    if (cached && cached.raw === raw) {
      return cached.value;
    }
    const parsed = raw ? sanitizePinnedIds(JSON.parse(raw)) : EMPTY_PINS;
    snapshotCache.set(tenantId, { raw, value: parsed });
    return parsed;
  } catch {
    return fallbackStore.get(tenantId) ?? EMPTY_PINS;
  }
}

export function writeCommandPalettePins(
  tenantId: string,
  ids: readonly string[],
): readonly string[] {
  if (!tenantId) return EMPTY_PINS;
  const sanitized = sanitizePinnedIds(ids);
  const key = storageKey(tenantId);
  if (sanitized.length === 0) {
    fallbackStore.delete(tenantId);
  } else {
    fallbackStore.set(tenantId, sanitized);
  }
  try {
    if (sanitized.length === 0) {
      window.localStorage.removeItem(key);
      snapshotCache.set(tenantId, { raw: null, value: EMPTY_PINS });
    } else {
      const serialized = JSON.stringify(sanitized);
      window.localStorage.setItem(key, serialized);
      snapshotCache.set(tenantId, { raw: serialized, value: sanitized });
    }
  } catch {
    snapshotCache.delete(tenantId);
  }
  notifyPreferenceChange(COMMAND_PALETTE_PINS_CHANGED);
  return sanitized;
}

/** Toggles pin state for one action/place ID, preserving order and cap. */
export function toggleCommandPalettePin(
  tenantId: string,
  pinId: string,
): readonly string[] {
  const trimmed = pinId.trim();
  if (!tenantId || !trimmed) return readCommandPalettePins(tenantId);
  const current = readCommandPalettePins(tenantId);
  if (current.includes(trimmed)) {
    return writeCommandPalettePins(
      tenantId,
      current.filter((item) => item !== trimmed),
    );
  }
  const next =
    current.length >= MAX_PINNED_COMMAND_PALETTE_ITEMS
      ? [...current.slice(-(MAX_PINNED_COMMAND_PALETTE_ITEMS - 1)), trimmed]
      : [...current, trimmed];
  return writeCommandPalettePins(tenantId, next);
}

export function hasCommandPalettePins(): boolean {
  if (storedPreferenceKeys([COMMAND_PALETTE_PINS_PREFIX]).length > 0) {
    return true;
  }
  return fallbackStore.size > 0;
}

export function clearCommandPalettePins(): void {
  fallbackStore.clear();
  snapshotCache.clear();
  removePreferenceKeys([COMMAND_PALETTE_PINS_PREFIX]);
  notifyPreferenceChange(COMMAND_PALETTE_PINS_CHANGED);
}

export function subscribeCommandPalettePins(listener: () => void): () => void {
  return subscribePreferenceChange(COMMAND_PALETTE_PINS_CHANGED, listener);
}

export function useCommandPalettePins(tenantId: string): readonly string[] {
  const getSnapshot = useCallback(
    () => readCommandPalettePins(tenantId),
    [tenantId],
  );
  return useSyncExternalStore(
    subscribeCommandPalettePins,
    getSnapshot,
    () => EMPTY_PINS,
  );
}
