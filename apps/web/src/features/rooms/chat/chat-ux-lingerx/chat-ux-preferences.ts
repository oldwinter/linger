import { useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { createPreferenceStorage } from "@/lib/preference-storage";

export type StreamingScrollMode = "follow_bottom" | "stay_at_prompt";

export const DEFAULT_STREAMING_SCROLL_MODE: StreamingScrollMode =
  "follow_bottom";

export const STREAMING_SCROLL_STORAGE_KEY =
  "lingerx.chat-ux.streaming-scroll.v1";
export const COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY =
  "lingerx.chat-ux.composer-height.v1";

export const MIN_COMPOSER_RESIZE_HEIGHT = 72;
export const MAX_COMPOSER_RESIZE_HEIGHT = 600;
export const MAX_COMPOSER_VIEWPORT_RATIO = 0.55;

const CHAT_UX_PREFERENCES_CHANGE_EVENT = "lingerx:chat-ux-preferences-changed";

const storage = createPreferenceStorage(() => window.localStorage);

export function isStreamingScrollMode(
  value: unknown,
): value is StreamingScrollMode {
  return value === "follow_bottom" || value === "stay_at_prompt";
}

export function computeMaxComposerHeight(viewportHeight?: number): number {
  const height =
    viewportHeight ?? (typeof window !== "undefined" ? window.innerHeight : 0);
  if (!Number.isFinite(height) || height <= 0) {
    return MAX_COMPOSER_RESIZE_HEIGHT;
  }
  const viewportCap = Math.round(height * MAX_COMPOSER_VIEWPORT_RATIO);
  return Math.max(
    MIN_COMPOSER_RESIZE_HEIGHT,
    Math.min(MAX_COMPOSER_RESIZE_HEIGHT, viewportCap),
  );
}

export function clampComposerCustomHeight(
  height: number,
  viewportHeight?: number,
): number {
  const maxHeight = computeMaxComposerHeight(viewportHeight);
  const rounded = Math.round(height);
  if (!Number.isFinite(rounded)) return MIN_COMPOSER_RESIZE_HEIGHT;
  return Math.max(MIN_COMPOSER_RESIZE_HEIGHT, Math.min(maxHeight, rounded));
}

export function readStreamingScrollMode(): StreamingScrollMode {
  const raw = storage.read(STREAMING_SCROLL_STORAGE_KEY);
  return isStreamingScrollMode(raw) ? raw : DEFAULT_STREAMING_SCROLL_MODE;
}

export function writeStreamingScrollMode(next: StreamingScrollMode): void {
  if (!isStreamingScrollMode(next)) return;
  storage.write(
    STREAMING_SCROLL_STORAGE_KEY,
    next === DEFAULT_STREAMING_SCROLL_MODE ? null : next,
  );
  notifyPreferenceChange(CHAT_UX_PREFERENCES_CHANGE_EVENT);
}

export function readComposerCustomHeight(): number | null {
  const raw = storage.read(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY);
  if (raw === null) return null;
  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    parsed < MIN_COMPOSER_RESIZE_HEIGHT ||
    parsed > MAX_COMPOSER_RESIZE_HEIGHT
  ) {
    return null;
  }
  return Math.round(parsed);
}

export function writeComposerCustomHeight(next: number | null): void {
  const normalized =
    next === null
      ? null
      : Math.max(
          MIN_COMPOSER_RESIZE_HEIGHT,
          Math.min(MAX_COMPOSER_RESIZE_HEIGHT, Math.round(next)),
        );
  if (normalized !== null && !Number.isFinite(normalized)) return;
  storage.write(
    COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY,
    normalized === null ? null : String(normalized),
  );
  notifyPreferenceChange(CHAT_UX_PREFERENCES_CHANGE_EVENT);
}

export function hasChatUxPreferences(): boolean {
  return (
    storage.read(STREAMING_SCROLL_STORAGE_KEY) !== null ||
    storage.read(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY) !== null
  );
}

export function clearChatUxPreferences(): void {
  storage.write(STREAMING_SCROLL_STORAGE_KEY, null);
  storage.write(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY, null);
  notifyPreferenceChange(CHAT_UX_PREFERENCES_CHANGE_EVENT);
}

export function subscribeChatUxPreferences(listener: () => void): () => void {
  return subscribePreferenceChange(CHAT_UX_PREFERENCES_CHANGE_EVENT, listener);
}

export function useStreamingScrollMode(): StreamingScrollMode {
  return useSyncExternalStore(
    subscribeChatUxPreferences,
    readStreamingScrollMode,
    () => DEFAULT_STREAMING_SCROLL_MODE,
  );
}

export function isCoarseOrNarrowViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") {
    if (window.matchMedia("(pointer: coarse)").matches) return true;
    if (window.matchMedia("(max-width: 767px)").matches) return true;
  }
  return (
    typeof window.innerWidth === "number" &&
    window.innerWidth > 0 &&
    window.innerWidth <= 767
  );
}

export function useComposerCustomHeight(): number | null {
  return useSyncExternalStore(
    subscribeChatUxPreferences,
    readComposerCustomHeight,
    () => null,
  );
}
