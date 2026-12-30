import { errorMessage } from "@linger/service-kit";
import {
  type QueryClient,
  queryOptions,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  type AutoReviewBreakerAlert,
  type AutoReviewClient,
  type AutoReviewOverviewResponse,
  createAutoReviewClient,
  isResumableBreakerAlert,
  normalizeAutoReviewOverview,
  normalizeBreakerTarget,
  sanitizeAutoReviewBreakerAlerts,
} from "./api";
import { autoreviewMessages as m } from "./autoreview.messages";

export type AutoReviewErrorContext =
  | "default"
  | "dry_run"
  | "overview"
  | "reset";

interface BreakerSnapshot {
  readonly batchPending: boolean;
  readonly isResetting: boolean;
  readonly pendingTargets: ReadonlySet<string>;
  readonly resetError: string | null;
}

interface AuthoritativeAlertsRecord {
  readonly alerts: readonly AutoReviewBreakerAlert[];
  readonly seq: number;
}

interface ScopeRuntime {
  activeWrites: number;
  batchPending: boolean;
  lastAuthoritativeAlerts: AuthoritativeAlertsRecord | null;
  listeners: Set<() => void>;
  pendingTargets: Set<string>;
  resetError: string | null;
  snapshot: BreakerSnapshot;
  writeQueue: Promise<void>;
  writeSeq: number;
}

interface HookLifecycleToken {
  active: boolean;
}

const EMPTY_TARGET_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_BREAKER_SNAPSHOT: BreakerSnapshot = Object.freeze({
  batchPending: false,
  isResetting: false,
  pendingTargets: EMPTY_TARGET_SET,
  resetError: null,
});

let nextSourceId = 1;
const sourceIds = new WeakMap<object, number>();
const runtimeStoresByQueryClient = new WeakMap<
  QueryClient,
  Map<string, ScopeRuntime>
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
): Map<string, ScopeRuntime> {
  let map = runtimeStoresByQueryClient.get(queryClient);
  if (!map) {
    map = new Map<string, ScopeRuntime>();
    runtimeStoresByQueryClient.set(queryClient, map);
  }
  return map;
}

function getExistingScopeRuntime(
  queryClient: QueryClient,
  scopeKey: string,
): ScopeRuntime | undefined {
  return runtimeStoresByQueryClient.get(queryClient)?.get(scopeKey);
}

function getOrCreateScopeRuntime(
  queryClient: QueryClient,
  scopeKey: string,
): ScopeRuntime {
  const store = getQueryClientStore(queryClient);
  let runtime = store.get(scopeKey);
  if (!runtime) {
    runtime = {
      activeWrites: 0,
      batchPending: false,
      lastAuthoritativeAlerts: null,
      listeners: new Set<() => void>(),
      pendingTargets: new Set<string>(),
      resetError: null,
      snapshot: EMPTY_BREAKER_SNAPSHOT,
      writeQueue: Promise.resolve(),
      writeSeq: 0,
    };
    store.set(scopeKey, runtime);
  }
  return runtime;
}

function publishScopeSnapshot(runtime: ScopeRuntime): void {
  const isResetting =
    runtime.activeWrites > 0 ||
    runtime.batchPending ||
    runtime.pendingTargets.size > 0;
  runtime.snapshot = Object.freeze({
    batchPending: runtime.batchPending,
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

function subscribeScopeRuntime(
  queryClient: QueryClient,
  scopeKey: string,
  listener: () => void,
): () => void {
  const runtime = getOrCreateScopeRuntime(queryClient, scopeKey);
  runtime.listeners.add(listener);
  return () => {
    runtime.listeners.delete(listener);
  };
}

function getScopeSnapshot(
  queryClient: QueryClient,
  scopeKey: string,
): BreakerSnapshot {
  return (
    getExistingScopeRuntime(queryClient, scopeKey)?.snapshot ??
    EMPTY_BREAKER_SNAPSHOT
  );
}

export function getAutoreviewScopeWriteSeq(
  queryClient: QueryClient,
  scopeKey: string,
): number {
  return getExistingScopeRuntime(queryClient, scopeKey)?.writeSeq ?? 0;
}

export function getLatestAuthoritativeBreakerAlerts(
  queryClient: QueryClient,
  scopeKey: string,
  afterSeq: number,
): readonly AutoReviewBreakerAlert[] | undefined {
  const record = getExistingScopeRuntime(
    queryClient,
    scopeKey,
  )?.lastAuthoritativeAlerts;
  if (!record || record.seq <= afterSeq) return undefined;
  return record.alerts;
}

export function autoreviewOverviewQueryOptions(
  queryClient: QueryClient,
  client: AutoReviewClient,
  tenantId: string,
  computerId: string,
  sourceId: string,
) {
  const queryKey = autoreviewOverviewQueryKey(tenantId, computerId, sourceId);
  const scopeKey = buildAutoreviewScopeKey(sourceId, tenantId, computerId);
  return queryOptions({
    queryFn: async ({ signal }) => {
      const startSeq = getAutoreviewScopeWriteSeq(queryClient, scopeKey);
      const fetched = normalizeAutoReviewOverview(
        await client.getOverview({ signal }),
      );
      const currentSeq = getAutoreviewScopeWriteSeq(queryClient, scopeKey);
      if (currentSeq !== startSeq) {
        const authoritative = getLatestAuthoritativeBreakerAlerts(
          queryClient,
          scopeKey,
          startSeq,
        );
        if (authoritative !== undefined) {
          return {
            ...fetched,
            circuit_breaker_alerts: [...authoritative],
          };
        }
        const cached =
          queryClient.getQueryData<AutoReviewOverviewResponse>(queryKey);
        if (cached) {
          return {
            ...fetched,
            circuit_breaker_alerts: cached.circuit_breaker_alerts,
          };
        }
      }
      return fetched;
    },
    queryKey,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 2_000,
  });
}

export function formatAutoReviewError(
  err: unknown,
  t: Translate,
  context: AutoReviewErrorContext = "default",
): string {
  if (err instanceof TeamHubTransportError) {
    return t(m.errorNetworkUnreachable);
  }
  if (err instanceof TeamHubError) {
    switch (err.code) {
      case "AUTOREVIEW_EVALUATE_FAILED":
        return t(m.errorEvaluateFailed);
      case "AUTOREVIEW_DAEMON_SYNC_FAILED":
        return t(m.errorConfigSyncFailed);
      case "AUTOREVIEW_RULE_SAVE_FAILED":
        return t(m.errorRuleSaveFailed);
      case "AUTOREVIEW_RULE_DELETE_FAILED":
        return t(m.errorRuleDeleteFailed);
      case "AUTOREVIEW_NON_LOOPBACK_ENDPOINT":
        return t(m.errorNonLoopbackEndpoint);
      case "AUTOREVIEW_INVALID":
      case "INVALID_REQUEST":
        return t(m.errorInvalidRequest);
      case "POLICY_LOCKED":
      case "AUTOREVIEW_POLICY_LOCKED":
      case "ENTERPRISE_POLICY_LOCKED":
        return t(m.errorPolicyLocked);
      case "LOCAL_COMPUTER_OFFLINE":
        return t(m.errorComputerOffline);
      case "LOCAL_AI_CONTROL_UNSUPPORTED":
        return t(m.errorUnsupported);
      case "LOCAL_AI_CONTROL_TIMEOUT":
      case "LOCAL_AI_CONTROL_EXPIRED":
        return t(m.errorTimeout);
      case "FORBIDDEN":
        return t(m.errorForbidden);
      case "SERVICE_UNAVAILABLE":
      case "BAD_GATEWAY":
        if (context === "dry_run") return t(m.errorEvaluateFailed);
        if (context === "overview") return t(m.loadFailed);
        return t(m.errorGeneric);
      default:
        return err.message || t(m.errorGeneric);
    }
  }
  return errorMessage(err) || t(m.errorGeneric);
}

export interface AutoreviewScope {
  readonly client: AutoReviewClient | null;
  readonly queryKey: ReturnType<typeof autoreviewOverviewQueryKey>;
  readonly scopeKey: string;
  readonly sourceId: string;
}

export function useAutoreviewScope(
  tenantId: string,
  computerId: string,
  clientOverride?: AutoReviewClient,
): AutoreviewScope {
  const teamHubRuntime = useOptionalTeamHubRuntime();
  return useMemo(() => {
    if (clientOverride) {
      const sourceId = getAutoreviewSourceId(clientOverride);
      return {
        client: clientOverride,
        queryKey: autoreviewOverviewQueryKey(tenantId, computerId, sourceId),
        scopeKey: buildAutoreviewScopeKey(sourceId, tenantId, computerId),
        sourceId,
      };
    }
    if (!teamHubRuntime || !tenantId || !computerId) {
      const sourceId = "none";
      return {
        client: null,
        queryKey: autoreviewOverviewQueryKey(tenantId, computerId, sourceId),
        scopeKey: buildAutoreviewScopeKey(sourceId, tenantId, computerId),
        sourceId,
      };
    }
    const sourceId = getAutoreviewSourceId(teamHubRuntime.client);
    return {
      client: createAutoReviewClient(
        teamHubRuntime.client,
        tenantId,
        computerId,
      ),
      queryKey: autoreviewOverviewQueryKey(tenantId, computerId, sourceId),
      scopeKey: buildAutoreviewScopeKey(sourceId, tenantId, computerId),
      sourceId,
    };
  }, [clientOverride, computerId, teamHubRuntime, tenantId]);
}

export function useAutoreviewOverview(
  client: AutoReviewClient | null,
  tenantId: string,
  computerId: string,
  sourceId: string,
) {
  const queryClient = useQueryClient();
  const query = useQuery(
    client
      ? autoreviewOverviewQueryOptions(
          queryClient,
          client,
          tenantId,
          computerId,
          sourceId,
        )
      : {
          queryFn: skipToken,
          queryKey: autoreviewOverviewQueryKey(tenantId, computerId, sourceId),
        },
  );

  const overview = useMemo(
    () => (query.data ? normalizeAutoReviewOverview(query.data) : undefined),
    [query.data],
  );

  return {
    overview,
    query,
  };
}

export interface UseResetOutboundBreakerOptions {
  readonly client: AutoReviewClient | null;
  readonly tenantId: string;
  readonly computerId: string;
  readonly sourceId: string;
  readonly onResetError?: () => void;
  readonly onSuccessNotice?: (message: string) => void;
}

export interface ResetOutboundBreakerState {
  readonly isResetting: boolean;
  readonly resetError: string | null;
  readonly resetAll: (targets: readonly string[]) => void;
  readonly resetTarget: (target: string) => void;
}

function applyResetResponse(
  queryClient: QueryClient,
  runtime: ScopeRuntime,
  capturedQueryKey: ReturnType<typeof autoreviewOverviewQueryKey>,
  circuitBreakerAlerts: unknown,
): AutoReviewBreakerAlert[] | undefined {
  if (!Array.isArray(circuitBreakerAlerts)) return undefined;
  const nextAlerts = sanitizeAutoReviewBreakerAlerts(circuitBreakerAlerts);
  runtime.lastAuthoritativeAlerts = {
    alerts: nextAlerts,
    seq: runtime.writeSeq,
  };
  queryClient.setQueryData<AutoReviewOverviewResponse>(
    capturedQueryKey,
    (current) =>
      current ? { ...current, circuit_breaker_alerts: nextAlerts } : current,
  );
  return nextAlerts;
}

/**
 * Coordinates single and batch manual outbound breaker resets through a
 * `QueryClient`-scoped shared runtime store, synchronizing observable pending
 * and error state across dual consumers and remounts, serializing conflicting
 * per-scope writes, cancelling stale overview reads, and halting pending batch
 * steps synchronously on scope change or unmount.
 */
export function useResetOutboundBreaker({
  client,
  computerId,
  onResetError,
  onSuccessNotice,
  sourceId,
  tenantId,
}: UseResetOutboundBreakerOptions): ResetOutboundBreakerState {
  const t = useT();
  const queryClient = useQueryClient();
  const scopeKey = buildAutoreviewScopeKey(sourceId, tenantId, computerId);

  const lifecycleTokenRef = useRef<HookLifecycleToken>({ active: true });
  const tRef = useRef(t);
  const onResetErrorRef = useRef(onResetError);
  const onSuccessNoticeRef = useRef(onSuccessNotice);

  useLayoutEffect(() => {
    tRef.current = t;
    onResetErrorRef.current = onResetError;
    onSuccessNoticeRef.current = onSuccessNotice;
  }, [onResetError, onSuccessNotice, t]);

  useLayoutEffect(() => {
    const token: HookLifecycleToken = { active: true };
    lifecycleTokenRef.current = token;
    return () => {
      token.active = false;
    };
  }, [scopeKey]);

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeScopeRuntime(queryClient, scopeKey, onStoreChange),
    [queryClient, scopeKey],
  );
  const getSnapshot = useCallback(
    () => getScopeSnapshot(queryClient, scopeKey),
    [queryClient, scopeKey],
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => EMPTY_BREAKER_SNAPSHOT,
  );

  function resetTarget(rawTarget: string) {
    const target = normalizeBreakerTarget(rawTarget);
    if (!client || !target) return;

    const capturedToken = lifecycleTokenRef.current;
    if (!capturedToken.active) return;

    const capturedClient = client;
    const capturedScopeKey = scopeKey;
    const capturedQueryKey = autoreviewOverviewQueryKey(
      tenantId,
      computerId,
      sourceId,
    );
    const runtime = getOrCreateScopeRuntime(queryClient, capturedScopeKey);

    if (runtime.batchPending || runtime.pendingTargets.has(target)) return;
    const queuedBehindOtherWrite = runtime.activeWrites > 0;

    runtime.pendingTargets.add(target);
    runtime.activeWrites += 1;
    runtime.resetError = null;
    publishScopeSnapshot(runtime);

    const run = async () => {
      try {
        if (queuedBehindOtherWrite && !capturedToken.active) return;
        runtime.writeSeq += 1;
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        if (queuedBehindOtherWrite && !capturedToken.active) return;

        const res = await capturedClient.resetBreaker(target);
        runtime.writeSeq += 1;
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        applyResetResponse(
          queryClient,
          runtime,
          capturedQueryKey,
          res?.circuit_breaker_alerts,
        );
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        runtime.resetError = null;

        const didClear = typeof res?.cleared !== "number" || res.cleared > 0;
        if (didClear && capturedToken.active) {
          onSuccessNoticeRef.current?.(
            tRef.current(m.breakerResetNotice, { target }),
          );
        }
      } catch (err: unknown) {
        runtime.resetError = formatAutoReviewError(err, tRef.current, "reset");
        if (capturedToken.active) {
          onResetErrorRef.current?.();
        }
      } finally {
        runtime.pendingTargets.delete(target);
        runtime.activeWrites = Math.max(0, runtime.activeWrites - 1);
        publishScopeSnapshot(runtime);
      }
    };

    runtime.writeQueue = runtime.writeQueue.then(run, run);
  }

  function resetAll(rawTargets: readonly string[]) {
    if (!client) return;
    const capturedToken = lifecycleTokenRef.current;
    if (!capturedToken.active) return;

    const seen = new Set<string>();
    const initialTargets: string[] = [];
    for (const item of rawTargets) {
      const normalized = normalizeBreakerTarget(item);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      initialTargets.push(normalized);
    }
    if (initialTargets.length === 0) return;

    const capturedClient = client;
    const capturedScopeKey = scopeKey;
    const capturedQueryKey = autoreviewOverviewQueryKey(
      tenantId,
      computerId,
      sourceId,
    );
    const runtime = getOrCreateScopeRuntime(queryClient, capturedScopeKey);

    if (
      runtime.batchPending ||
      runtime.pendingTargets.size > 0 ||
      runtime.activeWrites > 0
    ) {
      return;
    }

    runtime.batchPending = true;
    runtime.activeWrites += 1;
    runtime.resetError = null;
    publishScopeSnapshot(runtime);

    const run = async () => {
      const attemptedTargets = new Set<string>();
      let remainingTargets = [...initialTargets];
      const clearedTargets: string[] = [];
      let ranAny = false;

      async function runNext(): Promise<void> {
        if (!capturedToken.active) return;
        const target = remainingTargets.shift();
        if (!target) return;
        if (attemptedTargets.has(target)) {
          return runNext();
        }
        attemptedTargets.add(target);

        runtime.writeSeq += 1;
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        if (!capturedToken.active) return;

        const res = await capturedClient.resetBreaker(target);
        ranAny = true;
        runtime.writeSeq += 1;
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });

        const hasAuthoritativeAlerts = Array.isArray(
          res?.circuit_breaker_alerts,
        );
        const sanitizedAlerts = hasAuthoritativeAlerts
          ? applyResetResponse(
              queryClient,
              runtime,
              capturedQueryKey,
              res.circuit_breaker_alerts,
            )
          : undefined;

        const didClear = typeof res?.cleared !== "number" || res.cleared > 0;
        if (didClear) {
          clearedTargets.push(target);
        }

        if (hasAuthoritativeAlerts && sanitizedAlerts) {
          const stillEligible = new Set<string>();
          for (const alert of sanitizedAlerts) {
            if (isResumableBreakerAlert(alert)) {
              stillEligible.add(alert.target);
            }
          }
          remainingTargets = remainingTargets.filter((candidate) =>
            stillEligible.has(candidate),
          );
        }

        return runNext();
      }

      try {
        await runNext();
        runtime.resetError = null;
        if (clearedTargets.length > 0 && capturedToken.active) {
          onSuccessNoticeRef.current?.(
            tRef.current(m.breakerResetNotice, {
              target: clearedTargets.join(", "),
            }),
          );
        }
      } catch (err: unknown) {
        runtime.resetError = formatAutoReviewError(err, tRef.current, "reset");
        if (capturedToken.active) {
          onResetErrorRef.current?.();
        }
      } finally {
        if (ranAny) {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: capturedQueryKey,
          });
        }
        runtime.batchPending = false;
        runtime.activeWrites = Math.max(0, runtime.activeWrites - 1);
        publishScopeSnapshot(runtime);
      }
    };

    runtime.writeQueue = runtime.writeQueue.then(run, run);
  }

  return {
    isResetting: snapshot.isResetting,
    resetAll,
    resetError: snapshot.resetError,
    resetTarget,
  };
}
