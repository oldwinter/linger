let nextSourceJumpNonce = 0;

export interface SourceJumpNavigationState {
  readonly sourceJumpNonce: number;
}

/**
 * Generates a monotonically increasing navigation state nonce so repeated
 * clicks on the same source link always trigger a fresh scroll/focus/highlight
 * cycle even when pathname and search parameters are unchanged.
 */
export function createSourceJumpState(): SourceJumpNavigationState {
  nextSourceJumpNonce += 1;
  return { sourceJumpNonce: nextSourceJumpNonce };
}

export function readSourceJumpNonce(state: unknown): number | null {
  if (typeof state !== "object" || state === null) return null;
  const nonce = (state as { sourceJumpNonce?: unknown }).sourceJumpNonce;
  return typeof nonce === "number" && Number.isFinite(nonce) && nonce > 0
    ? nonce
    : null;
}

export function focusPulseAttributes(
  focused: boolean,
  focusNonce?: number | null,
): {
  "data-focused-message"?: true;
  "data-focus-nonce"?: string;
  "data-focus-pulse"?: "odd" | "even";
} {
  if (!focused) return {};
  if (!focusNonce) return { "data-focused-message": true };
  return {
    "data-focused-message": true,
    "data-focus-nonce": String(focusNonce),
    "data-focus-pulse": focusNonce % 2 === 1 ? "odd" : "even",
  };
}
