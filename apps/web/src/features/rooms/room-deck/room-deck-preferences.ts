import { useCallback, useEffect, useState } from "react";

import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export type RoomDeckStyle = "index-deck" | "orbital-dial" | "split-flap";

export interface RoomDeckPreferences {
  readonly style: RoomDeckStyle;
  readonly soundEnabled: boolean;
  readonly excludeChannels: boolean;
  readonly excludeAnotherMe: boolean;
}

export const DEFAULT_ROOM_DECK_PREFERENCES: RoomDeckPreferences = {
  excludeAnotherMe: true,
  excludeChannels: false,
  soundEnabled: false,
  style: "index-deck",
};

const PREFS_PREFIX = ACCOUNT_PREFERENCE_KEY_PREFIXES.roomDeckPreferences;
const PREFS_CHANGED = "room-deck-preferences-changed";
const ANONYMOUS_SCOPE = "default";

const VALID_STYLES = new Set<RoomDeckStyle>([
  "index-deck",
  "orbital-dial",
  "split-flap",
]);

function isRoomDeckStyle(value: unknown): value is RoomDeckStyle {
  return typeof value === "string" && VALID_STYLES.has(value as RoomDeckStyle);
}

function storageKey(accountId: string | undefined): string {
  return `${PREFS_PREFIX}${encodeURIComponent(accountId || ANONYMOUS_SCOPE)}`;
}

export function readRoomDeckPreferences(
  accountId: string | undefined,
): RoomDeckPreferences {
  try {
    const raw = window.localStorage.getItem(storageKey(accountId));
    if (!raw) return DEFAULT_ROOM_DECK_PREFERENCES;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_ROOM_DECK_PREFERENCES;
    }
    const candidate = parsed as Record<string, unknown>;
    return {
      excludeAnotherMe:
        typeof candidate.excludeAnotherMe === "boolean"
          ? candidate.excludeAnotherMe
          : DEFAULT_ROOM_DECK_PREFERENCES.excludeAnotherMe,
      excludeChannels:
        typeof candidate.excludeChannels === "boolean"
          ? candidate.excludeChannels
          : DEFAULT_ROOM_DECK_PREFERENCES.excludeChannels,
      soundEnabled:
        typeof candidate.soundEnabled === "boolean"
          ? candidate.soundEnabled
          : DEFAULT_ROOM_DECK_PREFERENCES.soundEnabled,
      style: isRoomDeckStyle(candidate.style)
        ? candidate.style
        : DEFAULT_ROOM_DECK_PREFERENCES.style,
    };
  } catch {
    return DEFAULT_ROOM_DECK_PREFERENCES;
  }
}

export function writeRoomDeckPreferences(
  accountId: string | undefined,
  next: RoomDeckPreferences,
): void {
  try {
    window.localStorage.setItem(storageKey(accountId), JSON.stringify(next));
  } catch {
    return;
  }
  notifyPreferenceChange(PREFS_CHANGED);
}

export function hasRoomDeckPreferences(): boolean {
  return storedPreferenceKeys([PREFS_PREFIX]).length > 0;
}

export function clearRoomDeckPreferences(): void {
  removePreferenceKeys([PREFS_PREFIX]);
  notifyPreferenceChange(PREFS_CHANGED);
}

export function useRoomDeckPreferences(accountId: string | undefined) {
  const [preferences, setPreferences] = useState<RoomDeckPreferences>(() =>
    readRoomDeckPreferences(accountId),
  );

  useEffect(() => {
    const sync = () => setPreferences(readRoomDeckPreferences(accountId));
    sync();
    return subscribePreferenceChange(PREFS_CHANGED, sync);
  }, [accountId]);

  const updatePreferences = useCallback(
    (
      patch:
        | Partial<RoomDeckPreferences>
        | ((current: RoomDeckPreferences) => RoomDeckPreferences),
    ) => {
      setPreferences((current) => {
        const next =
          typeof patch === "function"
            ? patch(current)
            : { ...current, ...patch };
        writeRoomDeckPreferences(accountId, next);
        return next;
      });
    },
    [accountId],
  );

  return { preferences, updatePreferences };
}
