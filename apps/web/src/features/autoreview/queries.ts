import { errorMessage } from "@linger/service-kit";
import {
  type QueryClient,
  queryOptions,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  type AutoReviewClient,
  type AutoReviewOverviewResponse,
  createAutoReviewClient,
  normalizeAutoReviewOverview,
  sanitizeAutoReviewBreakerAlerts,
} from "./api";
import { autoreviewMessages as m } from "./autoreview.messages";

const BATCH_LOCK_KEY = "__batch__";
const inFlightLocksByQueryClient = new WeakMap<
  QueryClient,
  Map<string, Set<string>>
>();

function getQueryClientLockMap(
  queryClient: QueryClient,
): Map<string, Set<string>> {
  let map = inFlightLocksByQueryClient.get(queryClient);
  if (!map) {
    map = new Map<string, Set<string>>();
    inFlightLocksByQueryClient.set(queryClient, map);
  }
  return map;
}

export function autoreviewOverviewQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["autoreview", "overview", tenantId, computerId] as const;
}

export function autoreviewOverviewQueryOptions(
  client: AutoReviewClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryFn: () => client.getOverview(),
    queryKey: autoreviewOverviewQueryKey(tenantId, computerId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 2_000,
  });
}

export function formatAutoReviewError(err: unknown, t: Translate): string {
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
        return t(m.errorEvaluateFailed);
      default:
        return err.message || t(m.errorGeneric);
    }
  }
  return errorMessage(err) || t(m.errorGeneric);
}

export function useAutoreviewClient(
  tenantId: string,
  computerId: string,
  clientOverride?: AutoReviewClient,
): AutoReviewClient | null {
  const teamHubRuntime = useOptionalTeamHubRuntime();
  return useMemo(() => {
    if (clientOverride) return clientOverride;
    if (!teamHubRuntime || !tenantId || !computerId) return null;
    return createAutoReviewClient(teamHubRuntime.client, tenantId, computerId);
  }, [clientOverride, computerId, teamHubRuntime, tenantId]);
}

export function useAutoreviewOverview(
  client: AutoReviewClient | null,
  tenantId: string,
  computerId: string,
) {
  const query = useQuery(
    client && tenantId && computerId
      ? autoreviewOverviewQueryOptions(client, tenantId, computerId)
      : {
          queryFn: skipToken,
          queryKey: autoreviewOverviewQueryKey(tenantId, computerId),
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
  readonly onResetError?: () => void;
  readonly onSuccessNotice?: (message: string) => void;
}

export interface ResetOutboundBreakerState {
  readonly isResetting: boolean;
  readonly resetError: string | null;
  readonly resetAll: (targets: readonly string[]) => void;
  readonly resetTarget: (target: string) => void;
}

interface ScopedResetError {
  readonly scope: string;
  readonly message: string;
}

/**
 * Coordinates single and batch manual outbound breaker resets scoped to a
 * `(tenantId, computerId)` pair, preventing synchronous double-click duplicate
 * POSTs and isolating stale responses or errors across computer switches and
 * unmounts.
 */
export function useResetOutboundBreaker({
  client,
  computerId,
  onResetError,
  onSuccessNotice,
  tenantId,
}: UseResetOutboundBreakerOptions): ResetOutboundBreakerState {
  const t = useT();
  const queryClient = useQueryClient();
  const scopeKey = `${tenantId}:${computerId}`;

  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  const [resetErrorState, setResetErrorState] =
    useState<ScopedResetError | null>(null);
  const [pendingCountByScope, setPendingCountByScope] = useState<
    Readonly<Record<string, number>>
  >({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);

  function adjustPending(targetScope: string, delta: number) {
    if (!mountedRef.current) return;
    setPendingCountByScope((prev) => {
      const current = prev[targetScope] ?? 0;
      const nextCount = Math.max(0, current + delta);
      if (nextCount === current) return prev;
      if (nextCount === 0) {
        const next = { ...prev };
        delete next[targetScope];
        return next;
      }
      return { ...prev, [targetScope]: nextCount };
    });
  }

  function applyResetResponse(
    capturedQueryKey: ReturnType<typeof autoreviewOverviewQueryKey>,
    circuitBreakerAlerts: unknown,
  ) {
    if (!Array.isArray(circuitBreakerAlerts)) return;
    const nextAlerts = sanitizeAutoReviewBreakerAlerts(circuitBreakerAlerts);
    queryClient.setQueryData<AutoReviewOverviewResponse>(
      capturedQueryKey,
      (current) =>
        current ? { ...current, circuit_breaker_alerts: nextAlerts } : current,
    );
  }

  function getOrCreateScopeLocks(targetScope: string): Set<string> {
    const lockMap = getQueryClientLockMap(queryClient);
    let locks = lockMap.get(targetScope);
    if (!locks) {
      locks = new Set<string>();
      lockMap.set(targetScope, locks);
    }
    return locks;
  }

  function releaseScopeLock(targetScope: string, key: string) {
    const lockMap = getQueryClientLockMap(queryClient);
    const locks = lockMap.get(targetScope);
    if (!locks) return;
    locks.delete(key);
    if (locks.size === 0) {
      lockMap.delete(targetScope);
    }
  }

  function resetTarget(rawTarget: string) {
    const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
    if (!client || !tenantId || !computerId || !target) return;

    const capturedClient = client;
    const capturedTenantId = tenantId;
    const capturedComputerId = computerId;
    const capturedScope = scopeKey;
    const capturedQueryKey = autoreviewOverviewQueryKey(
      capturedTenantId,
      capturedComputerId,
    );

    const locks = getOrCreateScopeLocks(capturedScope);
    if (locks.has(target) || locks.has(BATCH_LOCK_KEY)) return;
    locks.add(target);

    setResetErrorState((prev) => (prev?.scope === capturedScope ? null : prev));
    adjustPending(capturedScope, 1);

    void (async () => {
      try {
        const res = await capturedClient.resetBreaker(target);
        applyResetResponse(capturedQueryKey, res?.circuit_breaker_alerts);
        void queryClient.invalidateQueries({ queryKey: capturedQueryKey });
        if (mountedRef.current && activeScopeRef.current === capturedScope) {
          setResetErrorState((prev) =>
            prev?.scope === capturedScope ? null : prev,
          );
          onSuccessNotice?.(t(m.breakerResetNotice, { target }));
        }
      } catch (err: unknown) {
        if (mountedRef.current && activeScopeRef.current === capturedScope) {
          onResetError?.();
          setResetErrorState({
            message: formatAutoReviewError(err, t),
            scope: capturedScope,
          });
        }
      } finally {
        releaseScopeLock(capturedScope, target);
        adjustPending(capturedScope, -1);
      }
    })();
  }

  function resetAll(rawTargets: readonly string[]) {
    if (!client || !tenantId || !computerId) return;
    const seen = new Set<string>();
    const targets: string[] = [];
    for (const item of rawTargets) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      targets.push(trimmed);
    }
    if (targets.length === 0) return;

    const capturedClient = client;
    const capturedTenantId = tenantId;
    const capturedComputerId = computerId;
    const capturedScope = scopeKey;
    const capturedQueryKey = autoreviewOverviewQueryKey(
      capturedTenantId,
      capturedComputerId,
    );

    const locks = getOrCreateScopeLocks(capturedScope);
    if (locks.size > 0) return;
    locks.add(BATCH_LOCK_KEY);

    setResetErrorState((prev) => (prev?.scope === capturedScope ? null : prev));
    adjustPending(capturedScope, 1);

    let clearedAny = false;
    let lastClearedTarget = "";

    async function runSequential(index: number): Promise<void> {
      if (
        index >= targets.length ||
        !mountedRef.current ||
        activeScopeRef.current !== capturedScope
      ) {
        return;
      }
      const target = targets[index]!;
      const res = await capturedClient.resetBreaker(target);
      clearedAny = true;
      lastClearedTarget = target;
      applyResetResponse(capturedQueryKey, res?.circuit_breaker_alerts);
      return runSequential(index + 1);
    }

    void (async () => {
      try {
        await runSequential(0);
        if (
          clearedAny &&
          mountedRef.current &&
          activeScopeRef.current === capturedScope
        ) {
          setResetErrorState((prev) =>
            prev?.scope === capturedScope ? null : prev,
          );
          onSuccessNotice?.(
            t(m.breakerResetNotice, { target: lastClearedTarget || "*" }),
          );
        }
      } catch (err: unknown) {
        if (mountedRef.current && activeScopeRef.current === capturedScope) {
          onResetError?.();
          setResetErrorState({
            message: formatAutoReviewError(err, t),
            scope: capturedScope,
          });
        }
      } finally {
        if (clearedAny) {
          void queryClient.invalidateQueries({ queryKey: capturedQueryKey });
        }
        releaseScopeLock(capturedScope, BATCH_LOCK_KEY);
        adjustPending(capturedScope, -1);
      }
    })();
  }

  return {
    isResetting: (pendingCountByScope[scopeKey] ?? 0) > 0,
    resetAll,
    resetError:
      resetErrorState?.scope === scopeKey ? resetErrorState.message : null,
    resetTarget,
  };
}
