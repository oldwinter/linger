import type { QueryClient } from "@tanstack/react-query";

import {
  type AutoReviewBreakerAlert,
  type AutoReviewBreakerResetResponse,
  type AutoReviewOverviewResponse,
  isResumableBreakerAlert,
  sanitizeAutoReviewBreakerAlerts,
} from "./api";

export const AUTOREVIEW_WRITE_TIMEOUT_MS = 15_000;
const MAX_IDLE_ERROR_SCOPES = 16;

export class AutoReviewWriteTimeoutError extends Error {
  constructor() {
    super("Auto-review write timed out.");
    this.name = "AutoReviewWriteTimeoutError";
  }
}

export interface ScopedResetError {
  readonly message: string;
  readonly target: string | null;
}

export interface AutoreviewScopeSnapshot {
  readonly batchPending: boolean;
  readonly configSaving: boolean;
  readonly isResetting: boolean;
  readonly pendingTargets: ReadonlySet<string>;
  readonly resetError: ScopedResetError | null;
}

export interface AuthoritativeAlertsRecord {
  readonly alerts: readonly AutoReviewBreakerAlert[];
  readonly rev: number;
}

export interface AuthoritativeConfigRecord {
  readonly config: AutoReviewOverviewResponse["config"];
  readonly rev: number;
}

export interface AutoreviewScopeRuntime {
  activeGets: number;
  activeWrites: number;
  alertsCommitRev: number;
  batchPending: boolean;
  breakerWriteQueue: Promise<void>;
  configCommitRev: number;
  configSaving: boolean;
  configWriteQueue: Promise<void>;
  lastAuthoritativeAlerts: AuthoritativeAlertsRecord | null;
  lastAuthoritativeConfig: AuthoritativeConfigRecord | null;
  listeners: Set<() => void>;
  overviewAlertsCommitRev: number;
  pendingTargets: Set<string>;
  resetError: ScopedResetError | null;
  snapshot: AutoreviewScopeSnapshot;
}

const EMPTY_TARGET_SET: ReadonlySet<string> = new Set<string>();
export const EMPTY_SCOPE_SNAPSHOT: AutoreviewScopeSnapshot = Object.freeze({
  batchPending: false,
  configSaving: false,
  isResetting: false,
  pendingTargets: EMPTY_TARGET_SET,
  resetError: null,
});

let nextSourceId = 1;
const sourceIds = new WeakMap<object, number>();
const runtimeStoresByQueryClient = new WeakMap<
  QueryClient,
  Map<string, AutoreviewScopeRuntime>
>();

/**
 * Assigns a stable monotonic ID to a data-source object (`TeamHubClient` or
 * injected `AutoReviewClient`) without strong retention so shared runtimes
 * deduplicate queries while distinct injected clients stay isolated.
 */
export function getAutoreviewSourceId(
  source: object | null | undefined,
): string {
  if (!source) return "none";
  let id = sourceIds.get(source);
  if (id === undefined) {
    id = nextSourceId;
    nextSourceId += 1;
    sourceIds.set(source, id);
  }
  return `src-${id}`;
}

export function buildAutoreviewScopeKey(
  sourceId: string,
  tenantId: string,
  computerId: string,
): string {
  return JSON.stringify([sourceId, tenantId, computerId]);
}

export function autoreviewOverviewQueryKey(
  tenantId: string,
  computerId: string,
  sourceId = "default",
) {
  return ["autoreview", "overview", sourceId, tenantId, computerId] as const;
}

function getQueryClientStore(
  queryClient: QueryClient,
): Map<string, AutoreviewScopeRuntime> {
  let map = runtimeStoresByQueryClient.get(queryClient);
  if (!map) {
    map = new Map<string, AutoreviewScopeRuntime>();
    runtimeStoresByQueryClient.set(queryClient, map);
  }
  return map;
}

export function getExistingScopeRuntime(
  queryClient: QueryClient,
  scopeKey: string,
): AutoreviewScopeRuntime | undefined {
  return runtimeStoresByQueryClient.get(queryClient)?.get(scopeKey);
}

export function getOrCreateScopeRuntime(
  queryClient: QueryClient,
  scopeKey: string,
): AutoreviewScopeRuntime {
  const store = getQueryClientStore(queryClient);
  let runtime = store.get(scopeKey);
  if (!runtime) {
    runtime = {
      activeGets: 0,
      activeWrites: 0,
      alertsCommitRev: 0,
      batchPending: false,
      breakerWriteQueue: Promise.resolve(),
      configCommitRev: 0,
      configSaving: false,
      configWriteQueue: Promise.resolve(),
      lastAuthoritativeAlerts: null,
      lastAuthoritativeConfig: null,
      listeners: new Set<() => void>(),
      overviewAlertsCommitRev: 0,
      pendingTargets: new Set<string>(),
      resetError: null,
      snapshot: EMPTY_SCOPE_SNAPSHOT,
    };
    store.set(scopeKey, runtime);
  }
  return runtime;
}

export function getTrackedAutoreviewScopeCount(
  queryClient: QueryClient,
): number {
  return runtimeStoresByQueryClient.get(queryClient)?.size ?? 0;
}

function isRuntimeIdleUnsubscribed(runtime: AutoreviewScopeRuntime): boolean {
  return (
    runtime.listeners.size === 0 &&
    runtime.activeWrites === 0 &&
    !runtime.configSaving &&
    runtime.activeGets === 0
  );
}

/**
 * Prevents unbounded Map growth across long-lived QueryClients: deletes idle
 * unsubscribed scopes immediately when error-free, and LRU-caps idle
 * unsubscribed error-bearing scopes so remounting preserves active failures
 * while bounding memory.
 */
export function pruneScopeRuntimeIfIdle(
  queryClient: QueryClient,
  scopeKey: string,
): void {
  const store = runtimeStoresByQueryClient.get(queryClient);
  if (!store) return;
  const runtime = store.get(scopeKey);
  if (!runtime || !isRuntimeIdleUnsubscribed(runtime)) return;

  if (runtime.resetError === null) {
    store.delete(scopeKey);
    return;
  }

  // Refresh LRU recency for idle unsubscribed scopes carrying an error.
  store.delete(scopeKey);
  store.set(scopeKey, runtime);

  const idleErrorKeys: string[] = [];
  for (const [key, candidate] of store.entries()) {
    if (isRuntimeIdleUnsubscribed(candidate) && candidate.resetError !== null) {
      idleErrorKeys.push(key);
    }
  }
  const excess = idleErrorKeys.length - MAX_IDLE_ERROR_SCOPES;
  for (let i = 0; i < excess; i += 1) {
    const oldestKey = idleErrorKeys[i];
    if (oldestKey !== undefined) {
      store.delete(oldestKey);
    }
  }
}

export function publishScopeSnapshot(runtime: AutoreviewScopeRuntime): void {
  const isResetting =
    runtime.activeWrites > 0 ||
    runtime.batchPending ||
    runtime.pendingTargets.size > 0;
  runtime.snapshot = Object.freeze({
    batchPending: runtime.batchPending,
    configSaving: runtime.configSaving,
    isResetting,
    pendingTargets:
      runtime.pendingTargets.size > 0
        ? new Set(runtime.pendingTargets)
        : EMPTY_TARGET_SET,
    resetError: runtime.resetError,
  });
  for (const listener of runtime.listeners) {
    listener();
  }
}

export function subscribeScopeRuntime(
  queryClient: QueryClient,
  scopeKey: string,
  listener: () => void,
): () => void {
  const runtime = getOrCreateScopeRuntime(queryClient, scopeKey);
  runtime.listeners.add(listener);
  return () => {
    runtime.listeners.delete(listener);
    pruneScopeRuntimeIfIdle(queryClient, scopeKey);
  };
}

export function getScopeSnapshot(
  queryClient: QueryClient,
  scopeKey: string,
): AutoreviewScopeSnapshot {
  return (
    getExistingScopeRuntime(queryClient, scopeKey)?.snapshot ??
    EMPTY_SCOPE_SNAPSHOT
  );
}

/**
 * Clears a stored target-scoped reset error once authoritative alerts confirm
 * that target is no longer active, preventing stale failures from lingering
 * alongside newly arrived alerts.
 */
export function reconcileResetErrorAgainstAlerts(
  runtime: AutoreviewScopeRuntime,
  alerts: readonly AutoReviewBreakerAlert[],
): boolean {
  const err = runtime.resetError;
  if (!err || err.target === null) return false;
  if (alerts.some((alert) => alert.target === err.target)) return false;
  runtime.resetError = null;
  return true;
}

export function applyAuthoritativeResetAlerts(
  queryClient: QueryClient,
  runtime: AutoreviewScopeRuntime,
  capturedQueryKey: ReturnType<typeof autoreviewOverviewQueryKey>,
  circuitBreakerAlerts: unknown,
): AutoReviewBreakerAlert[] | undefined {
  if (!Array.isArray(circuitBreakerAlerts)) return undefined;
  const nextAlerts = sanitizeAutoReviewBreakerAlerts(circuitBreakerAlerts);
  runtime.lastAuthoritativeAlerts = {
    alerts: nextAlerts,
    rev: runtime.alertsCommitRev,
  };
  reconcileResetErrorAgainstAlerts(runtime, nextAlerts);
  queryClient.setQueryData<AutoReviewOverviewResponse>(
    capturedQueryKey,
    (current) =>
      current ? { ...current, circuit_breaker_alerts: nextAlerts } : current,
  );
  return nextAlerts;
}

export function clearStaleAuthoritativeAndPruneTarget(
  queryClient: QueryClient,
  runtime: AutoreviewScopeRuntime,
  capturedQueryKey: ReturnType<typeof autoreviewOverviewQueryKey>,
  target: string,
  didClear: boolean,
): void {
  runtime.lastAuthoritativeAlerts = null;
  if (!didClear) return;
  queryClient.setQueryData<AutoReviewOverviewResponse>(
    capturedQueryKey,
    (current) => {
      if (!current) return current;
      const filtered = current.circuit_breaker_alerts.filter(
        (alert) => alert.target !== target,
      );
      if (filtered.length === current.circuit_breaker_alerts.length) {
        return current;
      }
      return {
        ...current,
        circuit_breaker_alerts: filtered,
      };
    },
  );
}

export function isTargetStillResumableAfterUpdates(
  queryClient: QueryClient,
  runtime: AutoreviewScopeRuntime,
  capturedQueryKey: ReturnType<typeof autoreviewOverviewQueryKey>,
  target: string,
  enqueuedAlertsRev: number,
  enqueuedOverviewAlertsRev: number,
): boolean {
  const hasNewerAlertState =
    runtime.alertsCommitRev > enqueuedAlertsRev ||
    runtime.overviewAlertsCommitRev > enqueuedOverviewAlertsRev;
  if (!hasNewerAlertState) return true;

  const latestAlerts =
    runtime.lastAuthoritativeAlerts !== null &&
    runtime.lastAuthoritativeAlerts.rev > enqueuedAlertsRev
      ? runtime.lastAuthoritativeAlerts.alerts
      : queryClient.getQueryData<AutoReviewOverviewResponse>(capturedQueryKey)
          ?.circuit_breaker_alerts;

  if (latestAlerts === undefined) return true;
  return latestAlerts.some(
    (alert) => alert.target === target && isResumableBreakerAlert(alert),
  );
}

/**
 * Validates whether a breaker reset response confirms clearance of `target`.
 * Requires either a finite positive numeric `cleared` count or, when `cleared`
 * is omitted, an authoritative alert list proving `target` is no longer
 * resumable. Never treats `"0"`, `NaN`, `0`, or missing payloads as cleared.
 */
export function didResetClearTarget(
  res: AutoReviewBreakerResetResponse | undefined,
  target: string,
  sanitizedAlerts: readonly AutoReviewBreakerAlert[] | undefined,
): boolean {
  if (typeof res?.cleared === "number" && Number.isFinite(res.cleared)) {
    return res.cleared > 0;
  }
  if (res?.cleared === undefined && sanitizedAlerts !== undefined) {
    return !sanitizedAlerts.some(
      (alert) => alert.target === target && isResumableBreakerAlert(alert),
    );
  }
  return false;
}

/**
 * Executes an async write with an AbortController timeout guard so hung
 * transports or never-settling Promises release locks/queues on timeout,
 * suppress obsolete late state mutations, and swallow late rejections cleanly.
 */
export function runBoundedWrite<T>(
  execute: (signal: AbortSignal) => Promise<T>,
  timeoutMs = AUTOREVIEW_WRITE_TIMEOUT_MS,
  onLateResolved?: () => void,
): Promise<T> {
  const controller = new AbortController();
  let settled = false;
  let timerId: ReturnType<typeof globalThis.setTimeout> | undefined;

  return new Promise<T>((resolve, reject) => {
    timerId = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort();
      reject(new AutoReviewWriteTimeoutError());
    }, timeoutMs);

    let taskPromise: Promise<T>;
    try {
      taskPromise = execute(controller.signal);
    } catch (syncErr) {
      settled = true;
      if (timerId !== undefined) globalThis.clearTimeout(timerId);
      reject(syncErr);
      return;
    }

    taskPromise.then(
      (value) => {
        if (settled) {
          onLateResolved?.();
          return;
        }
        settled = true;
        if (timerId !== undefined) globalThis.clearTimeout(timerId);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) {
          // Swallow late rejection after timeout to avoid unhandled rejections.
          return;
        }
        settled = true;
        if (timerId !== undefined) globalThis.clearTimeout(timerId);
        reject(err);
      },
    );
  });
}
