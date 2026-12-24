import { useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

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

let fallbackScrollMode: StreamingScrollMode = DEFAULT_STREAMING_SCROLL_MODE;
let fallbackComposerHeight: number | null = null;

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
  try {
    const raw = window.localStorage.getItem(STREAMING_SCROLL_STORAGE_KEY);
    return isStreamingScrollMode(raw) ? raw : DEFAULT_STREAMING_SCROLL_MODE;
  } catch {
    return fallbackScrollMode;
  }
}

export function writeStreamingScrollMode(next: StreamingScrollMode): void {
  if (!isStreamingScrollMode(next)) return;
  fallbackScrollMode = next;
  try {
    if (next === DEFAULT_STREAMING_SCROLL_MODE) {
      window.localStorage.removeItem(STREAMING_SCROLL_STORAGE_KEY);
    } else {
      window.localStorage.setItem(STREAMING_SCROLL_STORAGE_KEY, next);
    }
  } catch {
    // Keep operating in restricted or private browser storage contexts.
  }
  notifyPreferenceChange(CHAT_UX_PREFERENCES_CHANGE_EVENT);
}

export function readComposerCustomHeight(): number | null {
  try {
    const raw = window.localStorage.getItem(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY);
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
  } catch {
    return fallbackComposerHeight;
  }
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
  fallbackComposerHeight = normalized;
  try {
    if (normalized === null) {
      window.localStorage.removeItem(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY,
        String(normalized),
      );
    }
  } catch {
    // Keep operating in restricted or private browser storage contexts.
  }
  notifyPreferenceChange(CHAT_UX_PREFERENCES_CHANGE_EVENT);
}

export function hasChatUxPreferences(): boolean {
  try {
    return (
      window.localStorage.getItem(STREAMING_SCROLL_STORAGE_KEY) !== null ||
      window.localStorage.getItem(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY) !== null
    );
  } catch {
    return (
      fallbackScrollMode !== DEFAULT_STREAMING_SCROLL_MODE ||
      fallbackComposerHeight !== null
    );
  }
}

export function clearChatUxPreferences(): void {
  fallbackScrollMode = DEFAULT_STREAMING_SCROLL_MODE;
  fallbackComposerHeight = null;
  try {
    window.localStorage.removeItem(STREAMING_SCROLL_STORAGE_KEY);
    window.localStorage.removeItem(COMPOSER_CUSTOM_HEIGHT_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors in restricted contexts.
  }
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
