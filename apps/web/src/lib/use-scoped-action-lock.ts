import { useEffect, useRef } from "react";

export interface ScopedActionLockToken {
  readonly computerId: string;
  readonly key: string;
  readonly seq: number;
  readonly tenantId: string;
}

/**
 * Render-pure synchronous `useRef` write lock scoped by `(tenantId, computerId)`
 * and an optional sub-key (such as `modelId` for per-model actions, or `""` for
 * section-wide actions).
 *
 * - Never reads or mutates `.current` during render (`react-doctor` pure).
 * - Clears active locks and advances a monotonic generation sequence on unmount
 *   and on `[computerId, tenantId]` scope changes (both in `useEffect` and
 *   synchronously inside `tryAcquire` before an effect commits).
 * - Stale `release(seq, key)` calls from an earlier generation are no-ops.
 */
export function useScopedActionLock(
  tenantId: string,
  computerId: string | undefined,
) {
  const inFlightRef = useRef<Record<string, ScopedActionLockToken | undefined>>(
    {},
  );
  const seqRef = useRef(0);
  const scopeRef = useRef(`${tenantId}\0${computerId ?? ""}`);

  useEffect(() => {
    return () => {
      seqRef.current += 1;
      inFlightRef.current = {};
    };
  }, []);

  useEffect(() => {
    const nextScope = `${tenantId}\0${computerId ?? ""}`;
    if (scopeRef.current !== nextScope) {
      scopeRef.current = nextScope;
      seqRef.current += 1;
      inFlightRef.current = {};
    }
  }, [computerId, tenantId]);

  function tryAcquire(
    targetTenantId: string,
    targetComputerId: string | undefined,
    key = "",
  ): ScopedActionLockToken | null {
    if (!targetTenantId) return null;
    const normalizedComputerId = targetComputerId ?? "";
    const targetScope = `${targetTenantId}\0${normalizedComputerId}`;
    if (scopeRef.current !== targetScope) {
      scopeRef.current = targetScope;
      seqRef.current += 1;
      inFlightRef.current = {};
    }
    const slot = `:${key}`;
    if (inFlightRef.current[slot] !== undefined) {
      return null;
    }
    const token: ScopedActionLockToken = {
      computerId: normalizedComputerId,
      key,
      seq: ++seqRef.current,
      tenantId: targetTenantId,
    };
    inFlightRef.current[slot] = token;
    return token;
  }

  function release(seq: number | undefined, key = ""): void {
    if (seq === undefined) return;
    const slot = `:${key}`;
    if (inFlightRef.current[slot]?.seq === seq) {
      delete inFlightRef.current[slot];
    }
  }

  function tryRun(
    targetTenantId: string,
    targetComputerId: string | undefined,
    key: string,
    fn: (token: ScopedActionLockToken) => void,
  ): boolean {
    const token = tryAcquire(targetTenantId, targetComputerId, key);
    if (!token) return false;
    try {
      fn(token);
      return true;
    } catch (error) {
      queueMicrotask(() => release(token.seq, key));
      throw error;
    }
  }

  return {
    release,
    tryAcquire,
    tryRun,
  };
}
