import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

export type ModelRecoveryActionMode = "switch_and_resend" | "switch_only";

export interface FrozenFailureOrigin {
  readonly originIsLocal: boolean;
  readonly originModelId: string | null | undefined;
  readonly originRuntimeType: TeamHubLocalRuntimeType | undefined;
}

export interface FailureTurnUiState {
  readonly dismissed: boolean;
  readonly mode: ModelRecoveryActionMode;
}

const DEFAULT_TURN_UI_STATE: FailureTurnUiState = Object.freeze({
  dismissed: false,
  mode: "switch_and_resend",
});

type StoreListener = () => void;

const frozenOriginByTurnKey = new Map<string, FrozenFailureOrigin>();
const uiStateByTurnKey = new Map<string, FailureTurnUiState>();
const switchInFlightByScopeKey = new Map<string, boolean>();
const listeners = new Set<StoreListener>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeModelRecoveryTurnStore(
  listener: StoreListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function modelRecoveryTurnKey(
  scopeKey: string,
  failureTurnId: string,
): string {
  return `${scopeKey}::${failureTurnId}`;
}

/**
 * Freezes the original failing model identity the first time a given failure
 * turn is observed so subsequent registration mutations or failed retry attempts
 * on the same failure turn never erase local-to-cloud disclosure or re-offer
 * the originally failed model.
 */
export function getOrFreezeFailureOrigin(
  turnKey: string,
  candidateOrigin: FrozenFailureOrigin,
): FrozenFailureOrigin {
  const existing = frozenOriginByTurnKey.get(turnKey);
  if (existing) return existing;
  frozenOriginByTurnKey.set(turnKey, candidateOrigin);
  return candidateOrigin;
}

export function getFrozenFailureOrigin(
  turnKey: string,
): FrozenFailureOrigin | undefined {
  return frozenOriginByTurnKey.get(turnKey);
}

export function getFailureTurnUiState(turnKey: string): FailureTurnUiState {
  return uiStateByTurnKey.get(turnKey) ?? DEFAULT_TURN_UI_STATE;
}

export function setFailureTurnDismissed(
  turnKey: string,
  dismissed: boolean,
): void {
  const current = getFailureTurnUiState(turnKey);
  if (current.dismissed === dismissed) return;
  uiStateByTurnKey.set(turnKey, { ...current, dismissed });
  notify();
}

export function setFailureTurnActionMode(
  turnKey: string,
  mode: ModelRecoveryActionMode,
): void {
  const current = getFailureTurnUiState(turnKey);
  if (current.mode === mode) return;
  uiStateByTurnKey.set(turnKey, { ...current, mode });
  notify();
}

export function isModelSwitchInFlight(scopeKey: string): boolean {
  return switchInFlightByScopeKey.get(scopeKey) === true;
}

export function setModelSwitchInFlight(
  scopeKey: string,
  inFlight: boolean,
): void {
  const current = isModelSwitchInFlight(scopeKey);
  if (current === inFlight) return;
  if (inFlight) {
    switchInFlightByScopeKey.set(scopeKey, true);
  } else {
    switchInFlightByScopeKey.delete(scopeKey);
  }
  notify();
}

/**
 * Clears all in-memory recovery turn states (frozen origins, dismiss markers,
 * per-turn modes, and switch locks). Invoked automatically on logout and
 * account/tenant switches.
 */
export function clearAllModelRecoveryTurnState(): void {
  frozenOriginByTurnKey.clear();
  uiStateByTurnKey.clear();
  switchInFlightByScopeKey.clear();
  notify();
}
