import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import {
  DEFAULT_READ_ALOUD_RATE,
  isReadAloudRate,
  readReadAloudRate,
  subscribeReadAloudRate,
  writeReadAloudRate,
  type ReadAloudRate,
} from "./read-aloud-preference";
import type { SpeechLanguage } from "./speech-text-cleaner";

export type ReadAloudEngine = "local" | "system";
export type ReadAloudStatus = "idle" | "loading" | "playing" | "paused";

export interface ReadAloudSessionSnapshot {
  readonly chunkCount: number;
  readonly chunkIndex: number;
  readonly engine: ReadAloudEngine | null;
  readonly fallbackFromLocal: boolean;
  readonly inlineBarVisible: boolean;
  readonly messageId: string | null;
  readonly previewText: string;
  readonly rate: ReadAloudRate;
  readonly roomId: string | null;
  readonly status: ReadAloudStatus;
  readonly tenantId: string | null;
}

export interface ReadAloudPlaybackDriver {
  readonly pause: () => void;
  readonly resume: () => void;
  readonly setRate: (rate: ReadAloudRate) => void;
  readonly stop: () => void;
}

export interface StartReadAloudRequest {
  readonly client?: TeamHubClient;
  readonly fallbackLanguage?: SpeechLanguage;
  readonly messageId: string;
  readonly queryClient?: QueryClient;
  readonly rawText: string;
  readonly roomId: string;
  readonly tenantId: string;
}

function makeIdleSnapshot(rate: ReadAloudRate): ReadAloudSessionSnapshot {
  return {
    chunkCount: 0,
    chunkIndex: 0,
    engine: null,
    fallbackFromLocal: false,
    inlineBarVisible: true,
    messageId: null,
    previewText: "",
    rate,
    roomId: null,
    status: "idle",
    tenantId: null,
  };
}

let sessionToken = 0;
let snapshot: ReadAloudSessionSnapshot = makeIdleSnapshot(readReadAloudRate());
let activeDriver: ReadAloudPlaybackDriver | null = null;
let detachPageUnloadListeners: (() => void) | null = null;
const listeners = new Set<() => void>();

// Keep persisted rate in sync when changed in another tab or cleared in Settings.
let rateSubscriptionBound = false;
function ensureRateSubscription(): void {
  if (rateSubscriptionBound || typeof window === "undefined") return;
  rateSubscriptionBound = true;
  subscribeReadAloudRate(() => {
    const nextRate = readReadAloudRate();
    if (nextRate === snapshot.rate) return;
    snapshot = { ...snapshot, rate: nextRate };
    activeDriver?.setRate(nextRate);
    emitChange();
  });
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function attachPageUnloadGuard(): void {
  if (detachPageUnloadListeners || typeof window === "undefined") return;
  const onLeave = () => {
    stopReadAloud();
  };
  window.addEventListener("pagehide", onLeave);
  window.addEventListener("beforeunload", onLeave);
  detachPageUnloadListeners = () => {
    window.removeEventListener("pagehide", onLeave);
    window.removeEventListener("beforeunload", onLeave);
    detachPageUnloadListeners = null;
  };
}

function detachPageUnloadGuard(): void {
  detachPageUnloadListeners?.();
}

export function getReadAloudSessionToken(): number {
  return sessionToken;
}

export function isReadAloudTokenCurrent(token: number): boolean {
  return token === sessionToken;
}

export function getReadAloudSnapshot(): ReadAloudSessionSnapshot {
  ensureRateSubscription();
  return snapshot;
}

export function subscribeReadAloud(listener: () => void): () => void {
  ensureRateSubscription();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useReadAloudSession(): ReadAloudSessionSnapshot {
  return useSyncExternalStore(subscribeReadAloud, getReadAloudSnapshot, () =>
    makeIdleSnapshot(DEFAULT_READ_ALOUD_RATE),
  );
}

/**
 * Primitive boolean selector scoped to a single message so starting or stopping
 * read-aloud never causes unrelated MessageRow siblings to re-render.
 */
export function useIsMessageReadingAloud(messageId: string): boolean {
  return useSyncExternalStore(
    subscribeReadAloud,
    () => snapshot.messageId === messageId && snapshot.status !== "idle",
    () => false,
  );
}

/**
 * Returns the active session snapshot only for the currently reading message
 * and `null` for all other messages, keeping historical rows render-stable.
 */
export function useMessageReadAloudState(
  messageId: string,
): ReadAloudSessionSnapshot | null {
  return useSyncExternalStore(
    subscribeReadAloud,
    () =>
      snapshot.messageId === messageId && snapshot.status !== "idle"
        ? snapshot
        : null,
    () => null,
  );
}

/**
 * Synchronously stops any prior playback, increments the global monotonic
 * `sessionToken`, and opens a new loading session for `target`.
 */
export function beginReadAloudSession(target: {
  readonly messageId: string;
  readonly previewText: string;
  readonly roomId: string;
  readonly tenantId: string;
}): number {
  ensureRateSubscription();
  sessionToken += 1;
  const token = sessionToken;

  const previousDriver = activeDriver;
  activeDriver = null;
  previousDriver?.stop();

  const currentRate = readReadAloudRate();
  snapshot = {
    chunkCount: 0,
    chunkIndex: 0,
    engine: null,
    fallbackFromLocal: false,
    inlineBarVisible: true,
    messageId: target.messageId,
    previewText: target.previewText,
    rate: currentRate,
    roomId: target.roomId,
    status: "loading",
    tenantId: target.tenantId,
  };
  attachPageUnloadGuard();
  emitChange();
  return token;
}

export function registerReadAloudDriver(
  token: number,
  driver: ReadAloudPlaybackDriver,
): boolean {
  if (token !== sessionToken) {
    driver.stop();
    return false;
  }
  activeDriver = driver;
  return true;
}

export function updateReadAloudSession(
  token: number,
  patch: Partial<
    Pick<
      ReadAloudSessionSnapshot,
      | "chunkCount"
      | "chunkIndex"
      | "engine"
      | "fallbackFromLocal"
      | "previewText"
      | "status"
    >
  >,
): boolean {
  if (token !== sessionToken) return false;
  snapshot = { ...snapshot, ...patch };
  emitChange();
  return true;
}

export function setReadAloudInlineBarVisible(
  messageId: string,
  visible: boolean,
): void {
  if (snapshot.messageId !== messageId || snapshot.status === "idle") return;
  if (snapshot.inlineBarVisible === visible) return;
  snapshot = { ...snapshot, inlineBarVisible: visible };
  emitChange();
}

export function finishReadAloudSession(token: number): void {
  if (token !== sessionToken) return;
  activeDriver = null;
  detachPageUnloadGuard();
  if (snapshot.status === "idle") return;
  snapshot = makeIdleSnapshot(snapshot.rate);
  emitChange();
}

/**
 * Stops active read-aloud playback, invalidates any in-flight synthesis token,
 * and releases audio/speech resources. Strictly idempotent.
 */
export function stopReadAloud(): void {
  sessionToken += 1;
  const previousDriver = activeDriver;
  activeDriver = null;
  detachPageUnloadGuard();
  previousDriver?.stop();

  if (snapshot.status !== "idle") {
    snapshot = makeIdleSnapshot(snapshot.rate);
    emitChange();
  }
}

export function stopReadAloudIfRoom(roomId: string): void {
  if (snapshot.status !== "idle" && snapshot.roomId === roomId) {
    stopReadAloud();
  }
}

export function stopReadAloudIfMessage(messageId: string): void {
  if (snapshot.status !== "idle" && snapshot.messageId === messageId) {
    stopReadAloud();
  }
}

export function pauseReadAloud(): void {
  if (snapshot.status !== "playing" && snapshot.status !== "loading") return;
  activeDriver?.pause();
  if (getReadAloudSnapshot().status !== "paused") {
    snapshot = { ...snapshot, status: "paused" };
    emitChange();
  }
}

export function resumeReadAloud(): void {
  if (snapshot.status !== "paused") return;
  activeDriver?.resume();
}

export function togglePauseReadAloud(): void {
  if (snapshot.status === "paused") {
    resumeReadAloud();
  } else if (snapshot.status === "playing" || snapshot.status === "loading") {
    pauseReadAloud();
  }
}

export function setReadAloudRate(rate: ReadAloudRate): void {
  if (!isReadAloudRate(rate)) return;
  writeReadAloudRate(rate);
  if (snapshot.rate !== rate) {
    snapshot = { ...snapshot, rate };
    emitChange();
  }
  activeDriver?.setRate(rate);
}

/**
 * Toggles read-aloud for a single Assistant reply:
 * - clicking the currently reading message stops immediately
 * - clicking another message stops the previous message and starts the new one
 * Dynamically loads the playback controller so idle chat keeps zero extra weight.
 */
export function toggleMessageReadAloud(request: StartReadAloudRequest): void {
  if (snapshot.status !== "idle" && snapshot.messageId === request.messageId) {
    stopReadAloud();
    return;
  }

  const token = beginReadAloudSession({
    messageId: request.messageId,
    previewText: request.rawText.trim().slice(0, 96),
    roomId: request.roomId,
    tenantId: request.tenantId,
  });

  void import("./read-aloud-controller")
    .then(({ runReadAloudSession }) => runReadAloudSession(token, request))
    .catch(() => {
      finishReadAloudSession(token);
    });
}

/** Resets store state and listeners between unit tests. */
export function resetReadAloudStoreForTest(): void {
  stopReadAloud();
  snapshot = makeIdleSnapshot(readReadAloudRate());
  emitChange();
}
