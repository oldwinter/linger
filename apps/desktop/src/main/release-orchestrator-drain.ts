export interface NaturalIdleDrainAck {
  readonly activeOperations: number;
  readonly activeModelInvokes: number;
}

export interface ConfirmNaturalIdleDrainHooks {
  readonly naturalIdleMode?: boolean;
  readonly enterUpdateDrainConfirmed?: (
    reason: string,
  ) => Promise<NaturalIdleDrainAck>;
  readonly exitUpdateDrain?: () => void;
  readonly activeOperations: () => number;
}

/**
 * Synchronously fences daemon admission before applying a deferred V2 release
 * in natural-idle mode. Returns `"proceed"` (with `armedFence`), or `"abort"`
 * if work raced in before the daemon acknowledged the drain or waiting ended.
 */
export async function confirmNaturalIdleDrain(
  hooks: ConfirmNaturalIdleDrainHooks,
  isStillWaiting: () => boolean,
  onTransientBusyRetry: () => void,
): Promise<{ readonly proceed: boolean; readonly armedFence: boolean }> {
  if (!hooks.naturalIdleMode || !hooks.enterUpdateDrainConfirmed) {
    return { proceed: true, armedFence: false };
  }
  const ack = await hooks.enterUpdateDrainConfirmed("update_install");
  if (!isStillWaiting()) {
    hooks.exitUpdateDrain?.();
    return { proceed: false, armedFence: false };
  }
  if (
    ack.activeOperations + ack.activeModelInvokes > 0 ||
    hooks.activeOperations() > 0
  ) {
    hooks.exitUpdateDrain?.();
    if (hooks.activeOperations() === 0) onTransientBusyRetry();
    return { proceed: false, armedFence: false };
  }
  return { proceed: true, armedFence: true };
}
