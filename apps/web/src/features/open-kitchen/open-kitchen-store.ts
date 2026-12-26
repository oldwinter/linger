import { useEffect, useSyncExternalStore } from "react";

import type {
  BrowserEnvActionResult,
  BrowserEnvCookieImportPreview,
  BrowserEnvCookieImportResult,
  BrowserEnvironmentColor,
  BrowserEnvironmentsSnapshot,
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
  readonly dismissedVersion: number;
  readonly supported: boolean;
  readonly snapshot: OpenKitchenSnapshot | null;
}

const listeners = new Set<() => void>();
const dismissedErrorSessions = new Map<string, string>();
let currentState: StoreState = {
  dismissedVersion: 0,
  supported: false,
  snapshot: null,
};
let desktopUnsubscribe: (() => void) | null = null;
let subscribedBridge: OpenKitchenBridgeApi | null = null;
let inflightRefresh: Promise<OpenKitchenSnapshot | null> | null = null;
let bridgeEpoch = 0;
let connectionEpoch = 0;
let storeApplySeq = 0;
let lastDaemonInstanceId: string | undefined;
let lastStateSeq = 0;
const retiredDaemonInstanceIds = new Set<string>();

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

const SAFE_OPEN_KITCHEN_FRAME_RE = /^data:image\/(?:png|jpeg|webp);base64,/i;

/**
 * Only inline base64 PNG/JPEG/WebP data URLs are permitted for Open Kitchen
 * live frames so untrusted payloads cannot trigger external HTTP requests.
 */
export function sanitizeOpenKitchenFrameDataUrl(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_OPEN_KITCHEN_FRAME_RE.test(trimmed) ? trimmed : undefined;
}

function normalizeSessions(
  sessions:
    | readonly (OpenKitchenSessionView | null | undefined)[]
    | null
    | undefined,
): OpenKitchenSessionView[] {
  if (!Array.isArray(sessions)) return [];
  const valid: OpenKitchenSessionView[] = [];
  for (const entry of sessions) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.sessionId !== "string" || !entry.sessionId) continue;
    valid.push({
      ...entry,
      frameDataUrl: sanitizeOpenKitchenFrameDataUrl(entry.frameDataUrl),
    });
  }
  return valid;
}

export function normalizeOpenKitchenSnapshot(
  snapshot: OpenKitchenSnapshot | null | undefined,
): OpenKitchenSnapshot | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  return {
    ...snapshot,
    sessions: normalizeSessions(snapshot.sessions),
  };
}

export function normalizeOpenKitchenProfileSites(
  raw: OpenKitchenProfileSitesSnapshot | null | undefined,
): OpenKitchenProfileSitesSnapshot {
  const rawSites = Array.isArray(raw?.sites) ? raw.sites : [];
  const sites = rawSites.filter(
    (site): site is OpenKitchenProfileSitesSnapshot["sites"][number] =>
      Boolean(site) &&
      typeof site === "object" &&
      typeof site.domain === "string" &&
      site.domain.length > 0,
  );
  return {
    ...(typeof raw?.envId === "string" && raw.envId
      ? { envId: raw.envId }
      : {}),
    profileIsolated: Boolean(raw?.profileIsolated ?? true),
    sites,
  };
}

function mergeIncomingSnapshot(
  prev: OpenKitchenSnapshot | null,
  incoming: OpenKitchenSnapshot,
): OpenKitchenSnapshot {
  const normalizedIncoming = normalizeOpenKitchenSnapshot(incoming);
  if (!normalizedIncoming) {
    return {
      available: false,
      packInstalled: false,
      airgapEnabled: false,
      sessions: [],
      updatedAt: "",
    };
  }
  const preservedPrefs =
    normalizedIncoming.available &&
    normalizedIncoming.humanTakeoverPrefs === undefined &&
    prev?.humanTakeoverPrefs !== undefined
      ? prev.humanTakeoverPrefs
      : normalizedIncoming.humanTakeoverPrefs;
  const prevSessions = normalizeSessions(prev?.sessions);
  if (!prev || prevSessions.length === 0) {
    return preservedPrefs !== undefined
      ? { ...normalizedIncoming, humanTakeoverPrefs: preservedPrefs }
      : normalizedIncoming;
  }
  const prevById = new Map(prevSessions.map((s) => [s.sessionId, s]));
  const mergedSessions = normalizedIncoming.sessions.map((session) => {
    if (session.frameDataUrl || session.state === "stopped") {
      return session;
    }
    const prior = prevById.get(session.sessionId);
    if (
      prior?.frameDataUrl &&
      prior.browserEnvId === session.browserEnvId &&
      prior.isolated === session.isolated &&
      prior.frameSeq > 0 &&
      prior.frameSeq === session.frameSeq
    ) {
      return { ...session, frameDataUrl: prior.frameDataUrl };
    }
    return session;
  });
  return {
    ...normalizedIncoming,
    ...(preservedPrefs !== undefined
      ? { humanTakeoverPrefs: preservedPrefs }
      : {}),
    sessions: mergedSessions,
  };
}

function reconcileDismissedErrors(
  sessions: readonly OpenKitchenSessionView[],
): void {
  if (dismissedErrorSessions.size === 0) return;
  for (const session of sessions) {
    const dismissedAt = dismissedErrorSessions.get(session.sessionId);
    if (dismissedAt === undefined) continue;
    if (session.state !== "error" || session.updatedAt !== dismissedAt) {
      dismissedErrorSessions.delete(session.sessionId);
    }
  }
}

function isErrorSessionDismissed(session: OpenKitchenSessionView): boolean {
  if (session.state !== "error") return false;
  const dismissedAt = dismissedErrorSessions.get(session.sessionId);
  return dismissedAt !== undefined && dismissedAt === session.updatedAt;
}

export function dismissOpenKitchenError(
  sessionId: string,
  updatedAt?: string,
): void {
  if (!sessionId) return;
  const currentSession = currentState.snapshot?.sessions.find(
    (s) => s.sessionId === sessionId,
  );
  const targetUpdatedAt = updatedAt ?? currentSession?.updatedAt ?? "";
  dismissedErrorSessions.set(sessionId, targetUpdatedAt);
  emitState({
    ...currentState,
    dismissedVersion: currentState.dismissedVersion + 1,
  });
}

interface SnapshotRequestMeta {
  readonly requestApplySeq: number;
  readonly requestBridge: OpenKitchenBridgeApi;
  readonly requestBridgeEpoch: number;
  readonly requestConnectionEpoch: number;
  readonly source: "get" | "mutation";
}

function shouldAcceptIncomingSnapshot(
  prev: OpenKitchenSnapshot | null,
  incoming: OpenKitchenSnapshot,
  requestMeta?: SnapshotRequestMeta,
): boolean {
  if (requestMeta) {
    if (
      getOpenKitchenBridge() !== requestMeta.requestBridge ||
      requestMeta.requestBridgeEpoch !== bridgeEpoch ||
      requestMeta.requestConnectionEpoch !== connectionEpoch
    ) {
      return false;
    }
    // An in-flight GET that finishes AFTER any newer SSE, disconnect, restart,
    // or mutation snapshot must NEVER overwrite newer state, even if it carries
    // an older daemonInstanceId/stateSeq pair.
    if (
      requestMeta.source === "get" &&
      storeApplySeq > requestMeta.requestApplySeq
    ) {
      return false;
    }
  }
  if (!incoming.available) {
    return true;
  }
  if (
    typeof incoming.daemonInstanceId === "string" &&
    incoming.daemonInstanceId.length > 0 &&
    typeof incoming.stateSeq === "number"
  ) {
    if (retiredDaemonInstanceIds.has(incoming.daemonInstanceId)) {
      return false;
    }
    if (lastDaemonInstanceId === incoming.daemonInstanceId) {
      // Strictly require stateSeq > lastStateSeq for the same daemon instance
      // even after a disconnect so replaying the last pre-disconnect snapshot
      // can NEVER resurrect a dismissed banner or re-enable stale controls.
      if (incoming.stateSeq <= lastStateSeq) {
        return false;
      }
      return true;
    }
    if (
      lastDaemonInstanceId &&
      requestMeta &&
      storeApplySeq > requestMeta.requestApplySeq
    ) {
      return false;
    }
    return true;
  }

  // Fallback ordering guard for snapshots without explicit daemon sequence
  // numbers.
  if (requestMeta && storeApplySeq > requestMeta.requestApplySeq) {
    return false;
  }
  if (
    prev &&
    incoming.available &&
    prev.available &&
    prev.updatedAt &&
    incoming.updatedAt &&
    incoming.updatedAt < prev.updatedAt
  ) {
    return false;
  }
  return true;
}

function applySnapshot(
  snapshot: OpenKitchenSnapshot | null,
  requestMeta?: SnapshotRequestMeta,
): void {
  const bridge = getOpenKitchenBridge();
  if (!snapshot) {
    emitState({
      ...currentState,
      supported: Boolean(bridge),
      snapshot: currentState.snapshot,
    });
    return;
  }
  if (
    !shouldAcceptIncomingSnapshot(currentState.snapshot, snapshot, requestMeta)
  ) {
    return;
  }
  let merged = mergeIncomingSnapshot(currentState.snapshot, snapshot);
  // If daemon disconnected or became unavailable, increment connectionEpoch to
  // invalidate all pre-disconnect in-flight GETs/mutations and clear paused controls.
  if (!merged.available) {
    connectionEpoch += 1;
    if (merged.humanTakeover?.paused) {
      merged = {
        ...merged,
        humanTakeover: {
          ...merged.humanTakeover,
          status: "idle",
          paused: false,
          manualHold: false,
          remainingMs: 0,
        },
      };
    }
  } else if (
    typeof merged.daemonInstanceId === "string" &&
    merged.daemonInstanceId.length > 0 &&
    typeof merged.stateSeq === "number"
  ) {
    if (
      lastDaemonInstanceId &&
      lastDaemonInstanceId !== merged.daemonInstanceId
    ) {
      retiredDaemonInstanceIds.add(lastDaemonInstanceId);
    }
    lastDaemonInstanceId = merged.daemonInstanceId;
    lastStateSeq = merged.stateSeq;
  }
  storeApplySeq += 1;
  reconcileDismissedErrors(merged.sessions);
  emitState({
    ...currentState,
    supported: true,
    snapshot: merged,
  });
}

function ensureDesktopSubscription(): void {
  const bridge = getOpenKitchenBridge();
  if (!bridge) {
    if (currentState.supported || currentState.snapshot !== null) {
      bridgeEpoch += 1;
      connectionEpoch += 1;
      inflightRefresh = null;
      lastDaemonInstanceId = undefined;
      lastStateSeq = 0;
      retiredDaemonInstanceIds.clear();
      emitState({
        ...currentState,
        supported: false,
        snapshot: null,
      });
    }
    return;
  }
  if (subscribedBridge === bridge && desktopUnsubscribe) {
    return;
  }
  desktopUnsubscribe?.();
  subscribedBridge = bridge;
  bridgeEpoch += 1;
  connectionEpoch += 1;
  inflightRefresh = null;
  lastDaemonInstanceId = undefined;
  lastStateSeq = 0;
  retiredDaemonInstanceIds.clear();
  emitState({
    ...currentState,
    supported: true,
    snapshot: null,
  });
  const activeEpoch = bridgeEpoch;
  const activeBridgeRef = bridge;
  desktopUnsubscribe = bridge.subscribe((snapshot) => {
    if (
      activeEpoch !== bridgeEpoch ||
      getOpenKitchenBridge() !== activeBridgeRef
    ) {
      return;
    }
    applySnapshot(snapshot);
  });
  void refreshOpenKitchenSnapshot();
}

function teardownDesktopSubscriptionIfIdle(): void {
  if (listeners.size > 0) return;
  desktopUnsubscribe?.();
  desktopUnsubscribe = null;
  subscribedBridge = null;
  bridgeEpoch += 1;
  connectionEpoch += 1;
  inflightRefresh = null;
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
    currentState = {
      ...currentState,
      supported: false,
      snapshot: null,
    };
  }
  return currentState;
}

export async function refreshOpenKitchenSnapshot(): Promise<OpenKitchenSnapshot | null> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) return null;
  if (inflightRefresh) return inflightRefresh;
  const requestApplySeq = storeApplySeq;
  const requestBridge = bridge;
  const requestBridgeEpoch = bridgeEpoch;
  const requestConnectionEpoch = connectionEpoch;
  const pending = bridge
    .getState({ includeFrame: true })
    .then((snap) => {
      if (getOpenKitchenBridge() !== requestBridge) {
        ensureDesktopSubscription();
        return null;
      }
      if (snap) {
        applySnapshot(snap, {
          requestApplySeq,
          requestBridge,
          requestBridgeEpoch,
          requestConnectionEpoch,
          source: "get",
        });
      }
      return snap;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightRefresh === pending) {
        inflightRefresh = null;
      }
    });
  inflightRefresh = pending;
  return pending;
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
  const activeBridge = getOpenKitchenBridge();
  useEffect(() => {
    ensureDesktopSubscription();
  }, [activeBridge]);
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
    state === "pack_required" ||
    state === "error"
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
  const sessions = normalizeSessions(snapshot?.sessions);
  if (!snapshot || sessions.length === 0) return null;
  const visible = sessions.filter(
    (s) =>
      isOpenKitchenSessionVisibleState(s.state) && !isErrorSessionDismissed(s),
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

/**
 * Returns true when an Open Kitchen session belongs to a different Room than
 * the Room currently rendering the dock (i.e. a borrowed cross-room urgent
 * session surfaced for takeover visibility).
 */
export function isBorrowedCrossRoomSession(
  session: Pick<OpenKitchenSessionView, "roomId"> | null | undefined,
  currentRoomId?: string,
): boolean {
  return Boolean(
    session &&
    currentRoomId &&
    session.roomId &&
    session.roomId !== currentRoomId,
  );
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
  const requestApplySeq = storeApplySeq;
  const requestBridge = bridge;
  const requestBridgeEpoch = bridgeEpoch;
  const requestConnectionEpoch = connectionEpoch;
  try {
    const result = await fn(bridge);
    if (getOpenKitchenBridge() !== requestBridge) {
      ensureDesktopSubscription();
      return {
        ok: false,
        code: "BRIDGE_REPLACED",
        error: "Desktop bridge changed while request was in flight",
      };
    }
    if (result.snapshot) {
      applySnapshot(result.snapshot, {
        requestApplySeq,
        requestBridge,
        requestBridgeEpoch,
        requestConnectionEpoch,
        source: "mutation",
      });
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

export async function listOpenKitchenProfileSites(
  envId?: string,
): Promise<OpenKitchenProfileSitesSnapshot> {
  const bridge = getOpenKitchenBridge();
  if (!bridge)
    return { envId: envId || "default", profileIsolated: true, sites: [] };
  const raw =
    envId !== undefined
      ? await bridge.listProfileSites(envId)
      : await bridge.listProfileSites();
  return normalizeOpenKitchenProfileSites(raw);
}

export async function clearOpenKitchenSiteSession(
  domain: string,
  envId?: string,
): Promise<OpenKitchenProfileActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) return { ok: false, code: "UNSUPPORTED" };
  try {
    return envId !== undefined
      ? await bridge.clearSiteSession(domain, envId)
      : await bridge.clearSiteSession(domain);
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export async function clearAllOpenKitchenSessions(
  envId?: string,
): Promise<OpenKitchenProfileActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge) return { ok: false, code: "UNSUPPORTED" };
  try {
    return envId !== undefined
      ? await bridge.clearAllSessions(envId)
      : await bridge.clearAllSessions();
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

const DEFAULT_ENVS_SNAPSHOT: BrowserEnvironmentsSnapshot = {
  defaultEnvId: "default",
  environments: [
    { id: "default", name: "Default", color: "neutral", isDefault: true },
  ],
};

export async function listBrowserEnvironments(): Promise<BrowserEnvironmentsSnapshot> {
  const bridge = getOpenKitchenBridge();
  if (!bridge?.listEnvironments) return DEFAULT_ENVS_SNAPSHOT;
  try {
    const snap = await bridge.listEnvironments();
    if (
      !snap ||
      !Array.isArray(snap.environments) ||
      snap.environments.length === 0
    ) {
      return DEFAULT_ENVS_SNAPSHOT;
    }
    return snap;
  } catch {
    return DEFAULT_ENVS_SNAPSHOT;
  }
}

export async function createBrowserEnvironment(input: {
  readonly name: string;
  readonly color: BrowserEnvironmentColor;
}): Promise<BrowserEnvActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge?.createEnvironment) return { ok: false, code: "UNSUPPORTED" };
  try {
    return await bridge.createEnvironment(input);
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export async function updateBrowserEnvironment(input: {
  readonly id: string;
  readonly name: string;
  readonly color: BrowserEnvironmentColor;
}): Promise<BrowserEnvActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge?.updateEnvironment) return { ok: false, code: "UNSUPPORTED" };
  try {
    return await bridge.updateEnvironment(input);
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export async function deleteBrowserEnvironment(
  id: string,
): Promise<BrowserEnvActionResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge?.deleteEnvironment) return { ok: false, code: "UNSUPPORTED" };
  try {
    return await bridge.deleteEnvironment(id);
  } catch (cause) {
    return {
      ok: false,
      code: "IPC_ERROR",
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export async function previewBrowserEnvCookieImport(input: {
  readonly envId: string;
  readonly domain: string;
  readonly rawText: string;
}): Promise<BrowserEnvCookieImportPreview> {
  const bridge = getOpenKitchenBridge();
  if (!bridge?.previewCookieImport) {
    return {
      envId: input.envId,
      domain: input.domain,
      format: "",
      validCount: 0,
      rejectedCount: 0,
      canImport: false,
      errorCode: "UNSUPPORTED",
      errorMessage: "Cookie import is unavailable in this client.",
    };
  }
  try {
    return await bridge.previewCookieImport(input);
  } catch (cause) {
    return {
      envId: input.envId,
      domain: input.domain,
      format: "",
      validCount: 0,
      rejectedCount: 0,
      canImport: false,
      errorCode: "IPC_ERROR",
      errorMessage: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export async function importBrowserEnvCookies(input: {
  readonly envId: string;
  readonly domain: string;
  readonly rawText: string;
}): Promise<BrowserEnvCookieImportResult> {
  const bridge = getOpenKitchenBridge();
  if (!bridge?.importCookies) return { ok: false, code: "UNSUPPORTED" };
  try {
    return await bridge.importCookies(input);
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
  bridgeEpoch += 1;
  connectionEpoch += 1;
  storeApplySeq = 0;
  lastDaemonInstanceId = undefined;
  lastStateSeq = 0;
  retiredDaemonInstanceIds.clear();
  dismissedErrorSessions.clear();
  listeners.clear();
  currentState = { dismissedVersion: 0, supported: false, snapshot: null };
}
