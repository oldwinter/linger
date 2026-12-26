import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  APPROVAL_COOLDOWN_MS,
  getRoomApprovalCooldownUntil,
  subscribeApprovalUxScope,
} from "./approval-ux-store";

export interface ApprovalCooldownState {
  readonly cooldownActive: boolean;
  readonly remainingMs: number;
}

/**
 * Enforces a 500ms anti-misclick cooldown lock on Approve actions whenever an
 * approval card newly mounts OR immediately after a preceding approval card in
 * the same room (`${tenantId}:${roomId}`) settles.
 *
 * Functional safety invariant: `prefers-reduced-motion: reduce` suppresses
 * visual transitions via CSS utilities, while strictly preserving the full
 * 500ms safety lock duration.
 */
export function useApprovalCooldown({
  active,
  decisionKey,
  scopeKey,
}: {
  readonly active: boolean;
  readonly decisionKey: string;
  readonly scopeKey: string;
}): ApprovalCooldownState {
  const subscribe = useCallback(
    (listener: () => void) => subscribeApprovalUxScope(scopeKey, listener),
    [scopeKey],
  );
  const getSnapshot = useCallback(
    () => getRoomApprovalCooldownUntil(scopeKey),
    [scopeKey],
  );
  const roomCooldownUntil = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );

  const identityKey = active ? `${scopeKey}\0${decisionKey}` : "";
  const [clockState, setClockState] = useState<{
    readonly key: string;
    readonly mountUntil: number;
    readonly now: number;
  }>(() => {
    const start = Date.now();
    return {
      key: identityKey,
      mountUntil: active ? start + APPROVAL_COOLDOWN_MS : 0,
      now: start,
    };
  });

  // Reset the mount deadline synchronously when the card identity changes.
  let effectiveNow = clockState.now;
  let effectiveMountUntil = clockState.mountUntil;
  if (clockState.key !== identityKey) {
    const start = Date.now();
    effectiveNow = start;
    effectiveMountUntil = active ? start + APPROVAL_COOLDOWN_MS : 0;
    setClockState({
      key: identityKey,
      mountUntil: effectiveMountUntil,
      now: start,
    });
  }

  const deadline = active
    ? Math.max(effectiveMountUntil, roomCooldownUntil)
    : 0;
  const remainingMs =
    active && deadline > effectiveNow ? deadline - effectiveNow : 0;
  const cooldownActive = remainingMs > 0;
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    if (!active || deadline <= 0) {
      return () => {
        mountedRef.current = false;
      };
    }

    let timerId: number | null = null;
    const scheduleUnlockCheck = () => {
      const remaining = deadline - Date.now();
      const delayMs = remaining > 0 ? Math.max(1, Math.ceil(remaining)) : 0;
      timerId = window.setTimeout(() => {
        timerId = null;
        if (!mountedRef.current) return;
        const current = Date.now();
        // Reschedule if the browser timer woke early before deadline.
        if (current < deadline) {
          scheduleUnlockCheck();
          return;
        }
        setClockState((prev) =>
          prev.now >= current ? prev : { ...prev, now: current },
        );
      }, delayMs);
    };

    scheduleUnlockCheck();

    return () => {
      mountedRef.current = false;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };
  }, [active, deadline]);

  return {
    cooldownActive,
    remainingMs,
  };
}
