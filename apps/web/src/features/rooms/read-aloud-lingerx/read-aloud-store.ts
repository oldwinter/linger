import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import {
  pauseLoadedBotFmForExclusiveAudio,
  subscribeBotFmClaimedExclusiveAudio,
} from "@/features/bot-fm/exclusive-audio-bus";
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

// Ordered per-message host registry so a message mounted simultaneously in the
// main timeline and a Thread panel renders only one playback bar, promotes cleanly
// if the primary host unmounts, and survives React StrictMode effect remounts.
const mountedMessageHosts = new Map<string, Set<string>>();
const mountedRoomDocks = new Map<string, Set<string>>();

// Competing speech producers (such as Voice Mode dictation auto-read) register
// here so starting manual read-aloud cancels them synchronously and awaits
// confirmed hardware microphone mute readiness before producing sound.
export type ReadAloudExclusiveAudioHandler = () => Promise<void> | void;
export type ReadAloudExclusiveAudioReadyState = "aborted" | "failed" | "ready";
const exclusiveAudioClaimHandlers = new Set<ReadAloudExclusiveAudioHandler>();
let exclusiveAudioReadyToken = 0;
let exclusiveAudioReadyPromise: Promise<boolean> | null = null;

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

// Stop active manual read-aloud synchronously whenever Bot FM or World Radio
// starts or reclaims exclusive audio focus so both never overlap.
subscribeBotFmClaimedExclusiveAudio(() => {
  if (snapshot.status !== "idle") {
    stopReadAloud();
  }
});

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function notifyExclusiveAudioClaimHandlers(token: number): void {
  const pending: Promise<boolean>[] = [];
  let syncFailed = false;
  for (const handler of [...exclusiveAudioClaimHandlers]) {
    try {
      const result = handler();
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        pending.push(
          Promise.resolve(result).then(
            () => true,
            () => false,
          ),
        );
      }
    } catch {
      syncFailed = true;
    }
  }
  exclusiveAudioReadyToken = token;
  if (syncFailed) {
    for (const item of pending) {
      void item.catch(() => false);
    }
    exclusiveAudioReadyPromise = Promise.resolve(false);
  } else if (pending.length > 0) {
    exclusiveAudioReadyPromise = Promise.all(pending).then((results) =>
      results.every(Boolean),
    );
  } else {
    exclusiveAudioReadyPromise = null;
  }
}

/**
 * Waits until any active competing audio producer (such as Voice Mode dictation
 * muting its physical microphone) has confirmed exclusive audio readiness for
 * `token`. Returns `"ready"` immediately when no async barrier was registered,
 * `"aborted"` if the session was superseded/aborted, and `"failed"` if any
 * required readiness barrier rejected (fail-closed — callers must not play).
 */
export function waitForReadAloudExclusiveAudioReady(
  token: number,
  signal?: AbortSignal,
): Promise<ReadAloudExclusiveAudioReadyState> {
  if (token !== sessionToken || signal?.aborted) {
    return Promise.resolve("aborted");
  }
  if (token !== exclusiveAudioReadyToken || !exclusiveAudioReadyPromise) {
    return Promise.resolve("ready");
  }
  const barrier = exclusiveAudioReadyPromise;
  return new Promise<ReadAloudExclusiveAudioReadyState>((resolve) => {
    let settled = false;
    const finish = (outcome: ReadAloudExclusiveAudioReadyState) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = () => finish("aborted");
    signal?.addEventListener("abort", onAbort, { once: true });
    void barrier.then(
      (ok) => {
        if (signal?.aborted || token !== sessionToken) {
          finish("aborted");
        } else {
          finish(ok ? "ready" : "failed");
        }
      },
      () => {
        if (signal?.aborted || token !== sessionToken) {
          finish("aborted");
        } else {
          finish("failed");
        }
      },
    );
  });
}

function getPrimaryMessageHost(messageId: string): string | undefined {
  const hosts = mountedMessageHosts.get(messageId);
  if (!hosts || hosts.size === 0) return undefined;
  return hosts.values().next().value;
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

/**
 * Registers a callback invoked synchronously whenever manual single-reply
 * read-aloud claims audio focus (for example, Voice Mode dictation reply speech).
 * Returning a Promise registers an async readiness barrier (such as physical
 * microphone mute confirmation) awaited before playback outputs sound.
 */
export function registerReadAloudExclusiveAudioHandler(
  handler: ReadAloudExclusiveAudioHandler,
): () => void {
  exclusiveAudioClaimHandlers.add(handler);
  return () => {
    exclusiveAudioClaimHandlers.delete(handler);
  };
}

/**
 * Registers a mounted `MessageReadAloudSlot` view host for `messageId`.
 * Only the earliest live registered host renders the inline playback bar and
 * tracks viewport visibility. Unmounting the final live host defers stopping
 * by a microtask so React StrictMode remounts and sibling Thread panels never
 * kill active playback prematurely.
 */
export function registerReadAloudMessageHost(
  messageId: string,
  hostId: string,
): () => void {
  const existing = mountedMessageHosts.get(messageId);
  const previousPrimary = existing?.values().next().value;
  const hosts = existing ?? new Set<string>();
  hosts.add(hostId);
  if (!existing) {
    mountedMessageHosts.set(messageId, hosts);
  }
  const nextPrimary = hosts.values().next().value;
  if (
    previousPrimary !== nextPrimary &&
    snapshot.status !== "idle" &&
    snapshot.messageId === messageId
  ) {
    emitChange();
  }

  return () => {
    const currentHosts = mountedMessageHosts.get(messageId);
    if (!currentHosts || !currentHosts.has(hostId)) return;
    const wasPrimary = currentHosts.values().next().value === hostId;
    currentHosts.delete(hostId);
    if (currentHosts.size === 0) {
      mountedMessageHosts.delete(messageId);
    }

    if (snapshot.status === "idle" || snapshot.messageId !== messageId) {
      return;
    }

    if (currentHosts.size > 0) {
      // Another live view for this message (e.g. main timeline or Thread panel)
      // remains mounted; promote ownership instead of stopping playback.
      if (wasPrimary) {
        if (!snapshot.inlineBarVisible) {
          snapshot = { ...snapshot, inlineBarVisible: true };
        }
        emitChange();
      }
      return;
    }

    const tokenAtUnmount = sessionToken;
    queueMicrotask(() => {
      if (sessionToken !== tokenAtUnmount) return;
      if (snapshot.status === "idle" || snapshot.messageId !== messageId) {
        return;
      }
      const liveHosts = mountedMessageHosts.get(messageId);
      if (liveHosts && liveHosts.size > 0) return;
      stopReadAloud();
    });
  };
}

/**
 * Registers a mounted Room-level dock for `roomId`. Deferring cleanup by one
 * microtask avoids stopping playback on React StrictMode effect remounts while
 * immediately stopping on genuine Room switches or unmounts.
 */
export function registerReadAloudRoomDock(
  roomId: string,
  dockId: string,
): () => void {
  const existing = mountedRoomDocks.get(roomId);
  const docks = existing ?? new Set<string>();
  docks.add(dockId);
  if (!existing) {
    mountedRoomDocks.set(roomId, docks);
  }

  return () => {
    const currentDocks = mountedRoomDocks.get(roomId);
    if (!currentDocks || !currentDocks.has(dockId)) return;
    currentDocks.delete(dockId);
    if (currentDocks.size === 0) {
      mountedRoomDocks.delete(roomId);
    }

    if (snapshot.status === "idle" || snapshot.roomId !== roomId) {
      return;
    }
    if (currentDocks.size > 0) return;

    const tokenAtUnmount = sessionToken;
    queueMicrotask(() => {
      if (sessionToken !== tokenAtUnmount) return;
      if (snapshot.status === "idle" || snapshot.roomId !== roomId) return;
      const liveDocks = mountedRoomDocks.get(roomId);
      if (liveDocks && liveDocks.size > 0) return;
      stopReadAloud();
    });
  };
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
 * Returns the active session snapshot only for the single designated primary
 * mounted host of `messageId` (and `null` for duplicate Thread copies or idle
 * rows) so duplicate playback bars never appear.
 */
export function useMessageReadAloudPrimaryState(
  messageId: string,
  hostId: string,
): ReadAloudSessionSnapshot | null {
  return useSyncExternalStore(
    subscribeReadAloud,
    () =>
      snapshot.messageId === messageId &&
      snapshot.status !== "idle" &&
      getPrimaryMessageHost(messageId) === hostId
        ? snapshot
        : null,
    () => null,
  );
}

/**
 * Synchronously stops any prior playback, notifies competing audio sources,
 * increments the global monotonic `sessionToken`, and opens a new loading
 * session for `target`.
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
  pauseLoadedBotFmForExclusiveAudio();
  notifyExclusiveAudioClaimHandlers(token);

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
  hostId?: string,
): void {
  if (snapshot.messageId !== messageId || snapshot.status === "idle") return;
  if (hostId !== undefined && getPrimaryMessageHost(messageId) !== hostId) {
    return;
  }
  if (snapshot.inlineBarVisible === visible) return;
  snapshot = { ...snapshot, inlineBarVisible: visible };
  emitChange();
}

export function finishReadAloudSession(token: number): void {
  if (token !== sessionToken) return;
  // Advance sessionToken on natural completion too so any late async callback
  // bound to the finished token immediately observes it as stale.
  sessionToken += 1;
  activeDriver = null;
  exclusiveAudioReadyPromise = null;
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
  exclusiveAudioReadyPromise = null;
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
  if (activeDriver) {
    activeDriver.resume();
    return;
  }
  // If paused before the playback driver finished initializing, clear the
  // pre-driver pause intent so initialization proceeds directly into playback.
  snapshot = { ...snapshot, status: "loading" };
  emitChange();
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

/** Resets store state, registries, and listeners between unit tests. */
export function resetReadAloudStoreForTest(): void {
  stopReadAloud();
  mountedMessageHosts.clear();
  mountedRoomDocks.clear();
  exclusiveAudioClaimHandlers.clear();
  exclusiveAudioReadyToken = 0;
  exclusiveAudioReadyPromise = null;
  snapshot = makeIdleSnapshot(readReadAloudRate());
  emitChange();
}
