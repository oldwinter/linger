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
import { formatSafeUiError } from "@/lib/safe-error-detail";

import {
  AutoReviewInvalidResponseError,
  type AutoReviewBreakerAlert,
  type AutoReviewClient,
  type AutoReviewConfigPatchRequest,
  type AutoReviewOverviewResponse,
  createAutoReviewClient,
  invokeAutoReviewResetBreaker,
  invokeAutoReviewUpdateConfig,
  isResumableBreakerAlert,
  normalizeAutoReviewOverview,
  normalizeBreakerTarget,
} from "./api";
import { autoreviewMessages as m } from "./autoreview.messages";
import {
  AUTOREVIEW_WRITE_TIMEOUT_MS,
  AutoReviewWriteTimeoutError,
  EMPTY_SCOPE_SNAPSHOT,
  applyAuthoritativeResetAlerts,
  autoreviewOverviewQueryKey,
  buildAutoreviewScopeKey,
  clearStaleAuthoritativeAndPruneTarget,
  didResetClearTarget,
  getAutoreviewSourceId,
  getOrCreateScopeRuntime,
  getScopeSnapshot,
  getTrackedAutoreviewScopeCount,
  isTargetStillResumableAfterUpdates,
  pruneScopeRuntimeIfIdle,
  publishScopeSnapshot,
  reconcileResetErrorAgainstAlerts,
  runBoundedWrite,
  subscribeScopeRuntime,
} from "./scope-store";

export {
  AUTOREVIEW_WRITE_TIMEOUT_MS,
  AutoReviewWriteTimeoutError,
  autoreviewOverviewQueryKey,
  buildAutoreviewScopeKey,
  getAutoreviewSourceId,
  getTrackedAutoreviewScopeCount,
};

export type AutoReviewErrorContext =
  | "default"
  | "dry_run"
  | "overview"
  | "reset";

interface HookLifecycleToken {
  active: boolean;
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
      const runtime = getOrCreateScopeRuntime(queryClient, scopeKey);
      runtime.activeGets += 1;
      const startAlertsRev = runtime.alertsCommitRev;
      const startConfigRev = runtime.configCommitRev;

      try {
        const fetched = normalizeAutoReviewOverview(
          await client.getOverview({ signal }),
        );
        const cached =
          queryClient.getQueryData<AutoReviewOverviewResponse>(queryKey);

        let mergedAlerts = fetched.circuit_breaker_alerts;
        if (runtime.alertsCommitRev !== startAlertsRev) {
          if (
            runtime.lastAuthoritativeAlerts !== null &&
            runtime.lastAuthoritativeAlerts.rev > startAlertsRev
          ) {
            mergedAlerts = [...runtime.lastAuthoritativeAlerts.alerts];
          } else if (cached) {
            mergedAlerts = cached.circuit_breaker_alerts;
          }
        } else {
          runtime.lastAuthoritativeAlerts = null;
          runtime.overviewAlertsCommitRev += 1;
          if (
            reconcileResetErrorAgainstAlerts(
              runtime,
              fetched.circuit_breaker_alerts,
            )
          ) {
            publishScopeSnapshot(runtime);
          }
        }

        let mergedConfig = fetched.config;
        if (runtime.configCommitRev !== startConfigRev) {
          if (
            runtime.lastAuthoritativeConfig !== null &&
            runtime.lastAuthoritativeConfig.rev > startConfigRev
          ) {
            mergedConfig = runtime.lastAuthoritativeConfig.config;
          } else if (cached) {
            mergedConfig = cached.config;
          }
        } else {
          runtime.lastAuthoritativeConfig = null;
        }

        if (
          mergedAlerts === fetched.circuit_breaker_alerts &&
          mergedConfig === fetched.config
        ) {
          return fetched;
        }
        return {
          ...fetched,
          circuit_breaker_alerts: mergedAlerts,
          config: mergedConfig,
        };
      } finally {
        runtime.activeGets = Math.max(0, runtime.activeGets - 1);
        pruneScopeRuntimeIfIdle(queryClient, scopeKey);
      }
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
  const fallback =
    context === "dry_run"
      ? t(m.errorEvaluateFailed)
      : context === "overview"
        ? t(m.loadFailed)
        : t(m.errorGeneric);

  if (err instanceof AutoReviewWriteTimeoutError) {
    return t(m.errorTimeout);
  }
  if (err instanceof AutoReviewInvalidResponseError) {
    return fallback;
  }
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
      case "DAEMON_PROXY_FAILED":
      case "SERVICE_UNAVAILABLE":
      case "BAD_GATEWAY":
        return fallback;
      default:
        return formatSafeUiError(err, fallback);
    }
  }
  return formatSafeUiError(err, fallback);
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
  readonly alerts?: readonly AutoReviewBreakerAlert[];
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

/**
 * Coordinates single and batch manual outbound breaker resets through a
 * `QueryClient`-scoped shared runtime store, synchronizing observable pending
 * and error state across dual consumers and remounts, serializing conflicting
 * per-scope writes, cancelling stale overview reads, bounding hung writes, and
 * halting queued/batch work synchronously on scope change or unmount.
 */
export function useResetOutboundBreaker({
  alerts,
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
    () => EMPTY_SCOPE_SNAPSHOT,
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

    const enqueuedAlertsRev = runtime.alertsCommitRev;
    const enqueuedOverviewAlertsRev = runtime.overviewAlertsCommitRev;
    runtime.pendingTargets.add(target);
    runtime.activeWrites += 1;
    runtime.resetError = null;
    publishScopeSnapshot(runtime);

    const run = async () => {
      try {
        if (!capturedToken.active) return;
        if (
          !isTargetStillResumableAfterUpdates(
            queryClient,
            runtime,
            capturedQueryKey,
            target,
            enqueuedAlertsRev,
            enqueuedOverviewAlertsRev,
          )
        ) {
          return;
        }
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        if (!capturedToken.active) return;
        if (
          !isTargetStillResumableAfterUpdates(
            queryClient,
            runtime,
            capturedQueryKey,
            target,
            enqueuedAlertsRev,
            enqueuedOverviewAlertsRev,
          )
        ) {
          return;
        }

        const res = await runBoundedWrite(
          (signal) =>
            invokeAutoReviewResetBreaker(capturedClient, target, signal),
          AUTOREVIEW_WRITE_TIMEOUT_MS,
          () => {
            void queryClient.invalidateQueries({
              exact: true,
              queryKey: capturedQueryKey,
            });
          },
        );
        runtime.alertsCommitRev += 1;
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });

        const hasAuthoritativeAlerts = Array.isArray(
          res?.circuit_breaker_alerts,
        );
        const sanitizedAlerts = hasAuthoritativeAlerts
          ? applyAuthoritativeResetAlerts(
              queryClient,
              runtime,
              capturedQueryKey,
              res.circuit_breaker_alerts,
            )
          : undefined;
        const didClear = didResetClearTarget(res, target, sanitizedAlerts);
        if (!hasAuthoritativeAlerts) {
          clearStaleAuthoritativeAndPruneTarget(
            queryClient,
            runtime,
            capturedQueryKey,
            target,
            didClear,
          );
        }

        void queryClient.invalidateQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        runtime.resetError = null;

        if (didClear && capturedToken.active) {
          onSuccessNoticeRef.current?.(
            tRef.current(m.breakerResetNotice, { target }),
          );
        }
      } catch (err: unknown) {
        runtime.resetError = {
          message: formatAutoReviewError(err, tRef.current, "reset"),
          target,
        };
        if (err instanceof AutoReviewWriteTimeoutError) {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: capturedQueryKey,
          });
        }
        if (capturedToken.active) {
          onResetErrorRef.current?.();
        }
      } finally {
        runtime.pendingTargets.delete(target);
        runtime.activeWrites = Math.max(0, runtime.activeWrites - 1);
        publishScopeSnapshot(runtime);
        pruneScopeRuntimeIfIdle(queryClient, capturedScopeKey);
      }
    };

    runtime.breakerWriteQueue = runtime.breakerWriteQueue.then(run, run);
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
      let timedOut = false;
      let activeStepTarget: string | null = null;

      async function runNext(): Promise<void> {
        if (!capturedToken.active) return;
        const target = remainingTargets.shift();
        if (!target) return;
        if (attemptedTargets.has(target)) {
          return runNext();
        }
        attemptedTargets.add(target);
        activeStepTarget = target;

        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        if (!capturedToken.active) return;

        const res = await runBoundedWrite(
          (signal) =>
            invokeAutoReviewResetBreaker(capturedClient, target, signal),
          AUTOREVIEW_WRITE_TIMEOUT_MS,
          () => {
            void queryClient.invalidateQueries({
              exact: true,
              queryKey: capturedQueryKey,
            });
          },
        );
        ranAny = true;
        runtime.alertsCommitRev += 1;
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });

        const hasAuthoritativeAlerts = Array.isArray(
          res?.circuit_breaker_alerts,
        );
        const sanitizedAlerts = hasAuthoritativeAlerts
          ? applyAuthoritativeResetAlerts(
              queryClient,
              runtime,
              capturedQueryKey,
              res.circuit_breaker_alerts,
            )
          : undefined;

        const didClear = didResetClearTarget(res, target, sanitizedAlerts);
        if (!hasAuthoritativeAlerts) {
          clearStaleAuthoritativeAndPruneTarget(
            queryClient,
            runtime,
            capturedQueryKey,
            target,
            didClear,
          );
        }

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
        if (err instanceof AutoReviewWriteTimeoutError) {
          timedOut = true;
        }
        runtime.resetError = {
          message: formatAutoReviewError(err, tRef.current, "reset"),
          target: activeStepTarget,
        };
        if (capturedToken.active) {
          onResetErrorRef.current?.();
        }
      } finally {
        if (ranAny || timedOut) {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: capturedQueryKey,
          });
        }
        runtime.batchPending = false;
        runtime.activeWrites = Math.max(0, runtime.activeWrites - 1);
        publishScopeSnapshot(runtime);
        pruneScopeRuntimeIfIdle(queryClient, capturedScopeKey);
      }
    };

    runtime.breakerWriteQueue = runtime.breakerWriteQueue.then(run, run);
  }

  const visibleResetError =
    snapshot.resetError &&
    (snapshot.resetError.target === null ||
      alerts === undefined ||
      alerts.some((alert) => alert.target === snapshot.resetError?.target))
      ? snapshot.resetError.message
      : null;

  return {
    isResetting: snapshot.isResetting,
    resetAll,
    resetError: visibleResetError,
    resetTarget,
  };
}

export interface UseSaveAutoreviewConfigOptions {
  readonly client: AutoReviewClient | null;
  readonly tenantId: string;
  readonly computerId: string;
  readonly sourceId: string;
}

export interface SaveAutoreviewConfigRequest {
  readonly patch: AutoReviewConfigPatchRequest;
  readonly onError?: (message: string) => void;
  readonly onSuccess?: () => void;
}

export interface SaveAutoreviewConfigState {
  readonly isSaving: boolean;
  readonly saveConfig: (request: SaveAutoreviewConfigRequest) => void;
}

/**
 * Coordinates Auto-review config updates through the `QueryClient`-scoped
 * runtime so dual/remounted console instances share single-flight pending
 * state, cancel/supersede slow overview reads, bound hung PATCHes, and merge
 * only config-owned fields without resurrecting or erasing breaker alerts.
 */
export function useSaveAutoreviewConfig({
  client,
  computerId,
  sourceId,
  tenantId,
}: UseSaveAutoreviewConfigOptions): SaveAutoreviewConfigState {
  const t = useT();
  const queryClient = useQueryClient();
  const scopeKey = buildAutoreviewScopeKey(sourceId, tenantId, computerId);

  const lifecycleTokenRef = useRef<HookLifecycleToken>({ active: true });
  const tRef = useRef(t);

  useLayoutEffect(() => {
    tRef.current = t;
  }, [t]);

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
    () => EMPTY_SCOPE_SNAPSHOT,
  );

  function saveConfig({
    onError,
    onSuccess,
    patch,
  }: SaveAutoreviewConfigRequest) {
    if (!client) return;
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
    if (runtime.configSaving) return;

    const startAlertsRev = runtime.alertsCommitRev;
    runtime.configSaving = true;
    publishScopeSnapshot(runtime);

    const run = async () => {
      try {
        if (!capturedToken.active) return;
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });
        if (!capturedToken.active) return;

        const saved = normalizeAutoReviewOverview(
          await runBoundedWrite(
            (signal) =>
              invokeAutoReviewUpdateConfig(capturedClient, patch, signal),
            AUTOREVIEW_WRITE_TIMEOUT_MS,
            () => {
              void queryClient.invalidateQueries({
                exact: true,
                queryKey: capturedQueryKey,
              });
            },
          ),
        );

        runtime.configCommitRev += 1;
        runtime.lastAuthoritativeConfig = {
          config: saved.config,
          rev: runtime.configCommitRev,
        };
        await queryClient.cancelQueries({
          exact: true,
          queryKey: capturedQueryKey,
        });

        let shouldReconcileAlerts = false;
        queryClient.setQueryData<AutoReviewOverviewResponse>(
          capturedQueryKey,
          (current) => {
            if (current) {
              return {
                ...current,
                config: saved.config,
              };
            }
            if (runtime.alertsCommitRev !== startAlertsRev) {
              shouldReconcileAlerts = true;
              return {
                ...saved,
                circuit_breaker_alerts: runtime.lastAuthoritativeAlerts
                  ? [...runtime.lastAuthoritativeAlerts.alerts]
                  : [],
              };
            }
            return saved;
          },
        );
        if (shouldReconcileAlerts) {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: capturedQueryKey,
          });
        }
        if (capturedToken.active) {
          onSuccess?.();
        }
      } catch (err: unknown) {
        if (err instanceof AutoReviewWriteTimeoutError) {
          void queryClient.invalidateQueries({
            exact: true,
            queryKey: capturedQueryKey,
          });
        }
        if (capturedToken.active) {
          onError?.(formatAutoReviewError(err, tRef.current));
        }
      } finally {
        runtime.configSaving = false;
        publishScopeSnapshot(runtime);
        pruneScopeRuntimeIfIdle(queryClient, capturedScopeKey);
      }
    };

    runtime.configWriteQueue = runtime.configWriteQueue.then(run, run);
  }

  return {
    isSaving: snapshot.configSaving,
    saveConfig,
  };
}
