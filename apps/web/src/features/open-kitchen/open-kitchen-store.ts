import { useEffect, useSyncExternalStore } from "react";

import type {
  OpenKitchenActionResult,
  OpenKitchenBridgeApi,
  OpenKitchenProfileActionResult,
  OpenKitchenProfileSitesSnapshot,
  OpenKitchenSessionState,
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
  OpenKitchenTakeoverInput,
  OpenKitchenWindow,
} from "./open-kitchen-types";

interface StoreState {
  readonly supported: boolean;
  readonly snapshot: OpenKitchenSnapshot | null;
}

const listeners = new Set<() => void>();
let currentState: StoreState = { supported: false, snapshot: null };
let desktopUnsubscribe: (() => void) | null = null;
let subscribedBridge: OpenKitchenBridgeApi | null = null;
let inflightRefresh: Promise<OpenKitchenSnapshot | null> | null = null;

export function getOpenKitchenBridge(): OpenKitchenBridgeApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as OpenKitchenWindow).lingerDesktop?.openKitchen;
}

function emitState(next: StoreState): void {
  currentState = next;
  for (const listener of listeners) {
    listener();
  }
}

function mergeIncomingSnapshot(
  prev: OpenKitchenSnapshot | null,
  incoming: OpenKitchenSnapshot,
): OpenKitchenSnapshot {
  if (!prev) return incoming;
  const prevById = new Map(prev.sessions.map((s) => [s.sessionId, s]));
  const mergedSessions = incoming.sessions.map((session) => {
    if (session.frameDataUrl || session.state === "stopped") {
      return session;
    }
    const prior = prevById.get(session.sessionId);
    if (
      prior?.frameDataUrl &&
      prior.frameSeq > 0 &&
      prior.frameSeq === session.frameSeq
    ) {
      return { ...session, frameDataUrl: prior.frameDataUrl };
    }
    return session;
  });
  return { ...incoming, sessions: mergedSessions };
}

function applySnapshot(snapshot: OpenKitchenSnapshot | null): void {
  const bridge = getOpenKitchenBridge();
  if (!snapshot) {
    emitState({ supported: Boolean(bridge), snapshot: currentState.snapshot });
    return;
  }
  emitState({
    supported: true,
    snapshot: mergeIncomingSnapshot(currentState.snapshot, snapshot),
  });
}

function ensureDesktopSubscription(): void {
  const bridge = getOpenKitchenBridge();
  if (!bridge) {
    if (currentState.supported || currentState.snapshot !== null) {
      emitState({ supported: false, snapshot: null });
    }
    return;
  }
  if (subscribedBridge === bridge && desktopUnsubscribe) {
    return;
  }
  desktopUnsubscribe?.();
  subscribedBridge = bridge;
  if (!currentState.supported) {
    emitState({ supported: true, snapshot: currentState.snapshot });
  }
  desktopUnsubscribe = bridge.subscribe((snapshot) => {
    applySnapshot(snapshot);
  });
  void refreshOpenKitchenSnapshot();
}

function teardownDesktopSubscriptionIfIdle(): void {
  if (listeners.size > 0) return;
  desktopUnsubscribe?.();
  desktopUnsubscribe = null;
  subscribedBridge = null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  ensureDesktopSubscription();
  return () => {
    listeners.delete(listener);
    teardownDesktopSubscriptionIfIdle();
  };
}

function getSnapshotState(): StoreState {
  const bridge = getOpenKitchenBridge();
  if (!bridge && currentState.supported) {
    currentState = { supported: false, snapshot: null };
  }
  return currentState;
}

export async function refreshOpenKitchenSnapshot(): Promise<OpenKitchenSnapshot | null> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) return null;
  if (inflightRefresh) return inflightRefresh;
  inflightRefresh = bridge
    .getState({ includeFrame: true })
    .then((snap) => {
      if (snap) applySnapshot(snap);
      return snap;
    })
    .catch(() => null)
    .finally(() => {
      inflightRefresh = null;
    });
  return inflightRefresh;
}

export function useOpenKitchenSnapshot(): {
  readonly supported: boolean;
  readonly snapshot: OpenKitchenSnapshot | null;
  readonly refresh: () => Promise<OpenKitchenSnapshot | null>;
} {
  const state = useSyncExternalStore(
    subscribe,
    getSnapshotState,
    getSnapshotState,
  );
  useEffect(() => {
    ensureDesktopSubscription();
  }, []);
  return {
    supported: state.supported,
    snapshot: state.snapshot,
    refresh: refreshOpenKitchenSnapshot,
  };
}

export function isOpenKitchenSessionVisibleState(
  state: OpenKitchenSessionState,
): boolean {
  return (
    state === "browsing" ||
    state === "needs_takeover" ||
    state === "user_taking_over" ||
    state === "resuming" ||
    state === "airgap_blocked" ||
    state === "pack_required"
  );
}

export function selectOpenKitchenSession(
  snapshot: OpenKitchenSnapshot | null,
  scope?: {
    readonly roomId?: string;
    readonly runRef?: string;
    readonly agentId?: string;
  },
): OpenKitchenSessionView | null {
  if (!snapshot || snapshot.sessions.length === 0) return null;
  const visible = snapshot.sessions.filter((s) =>
    isOpenKitchenSessionVisibleState(s.state),
  );
  if (visible.length === 0) return null;

  if (scope?.runRef) {
    const byRun = visible.find((s) => s.runRef === scope.runRef);
    if (byRun) return byRun;
  }
  if (scope?.roomId) {
    const byRoom = visible.find((s) => s.roomId === scope.roomId);
    if (byRoom) return byRoom;
  }
  if (scope?.agentId) {
    const byAgent = visible.find((s) => s.agentId === scope.agentId);
    if (byAgent) return byAgent;
  }
  // If a session urgently needs user takeover or is actively watched on this
  // local computer, surface it even when roomId metadata is omitted.
  const urgent = visible.find(
    (s) =>
      s.state === "needs_takeover" ||
      s.state === "user_taking_over" ||
      (!s.roomId && s.sessionId === snapshot.activeSessionId),
  );
  if (urgent) return urgent;
  if (!scope?.roomId && !scope?.runRef && !scope?.agentId) {
    return (
      visible.find((s) => s.sessionId === snapshot.activeSessionId) ??
      visible[0] ??
      null
    );
  }
  return null;
}

async function runSessionMutation(
  fn: (bridge: OpenKitchenBridgeApi) => Promise<OpenKitchenActionResult>,
): Promise<OpenKitchenActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) {
    return {
      ok: false,
      code: "UNSUPPORTED",
      error: "Desktop bridge unavailable",
    };
  }
  try {
    const result = await fn(bridge);
    if (result.snapshot) {
      applySnapshot(result.snapshot);
    }
    return result;
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export function setOpenKitchenWatching(
  sessionId: string,
  watching: boolean,
): Promise<OpenKitchenActionResult> {
  return runSessionMutation((b) => b.setWatching(sessionId, watching));
}

export function startOpenKitchenTakeover(
  sessionId: string,
): Promise<OpenKitchenActionResult> {
  return runSessionMutation((b) => b.startTakeover(sessionId));
}

export function resumeOpenKitchenTakeover(
  sessionId: string,
): Promise<OpenKitchenActionResult> {
  return runSessionMutation((b) => b.resumeTakeover(sessionId));
}

export function sendOpenKitchenTakeoverInput(
  sessionId: string,
  input: OpenKitchenTakeoverInput,
): Promise<OpenKitchenActionResult> {
  return runSessionMutation((b) => b.sendTakeoverInput(sessionId, input));
}

export function stopOpenKitchenSession(
  sessionId: string,
): Promise<OpenKitchenActionResult> {
  return runSessionMutation((b) => b.stopSession(sessionId));
}

export async function listOpenKitchenProfileSites(): Promise<OpenKitchenProfileSitesSnapshot> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) return { profileIsolated: true, sites: [] };
  try {
    return await bridge.listProfileSites();
  } catch {
    return { profileIsolated: true, sites: [] };
  }
}

export async function clearOpenKitchenSiteSession(
  domain: string,
): Promise<OpenKitchenProfileActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) return { ok: false, code: "UNSUPPORTED" };
  try {
    return await bridge.clearSiteSession(domain);
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export async function clearAllOpenKitchenSessions(): Promise<OpenKitchenProfileActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) return { ok: false, code: "UNSUPPORTED" };
  try {
    return await bridge.clearAllSessions();
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

/** Resets module-level singleton store state for isolated unit tests. */
export function resetOpenKitchenStoreForTests(): void {
  desktopUnsubscribe?.();
  desktopUnsubscribe = null;
  subscribedBridge = null;
  inflightRefresh = null;
  listeners.clear();
  currentState = { supported: false, snapshot: null };
}
