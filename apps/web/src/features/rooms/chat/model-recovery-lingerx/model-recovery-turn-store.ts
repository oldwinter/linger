import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";

export type ModelRecoveryActionMode = "switch_and_resend" | "switch_only";

export interface FrozenFailureOrigin {
  /**
   * False when the local-models catalog had not hydrated yet and the configured
   * Pi selector could still prove to be local (e.g. `ollama/*`, `lmstudio/*`,
   * or unresolved `pi-default`). Once evidence settles, upgrades atomically and
   * never downgrades `originIsLocal: true`.
   */
  readonly originEvidenceFinal?: boolean;
  readonly originIsLocal: boolean;
  readonly originModelId: string | null | undefined;
  readonly originRuntimeType: TeamHubLocalRuntimeType | undefined;
}

export interface FailureTurnUiState {
  readonly dismissed: boolean;
  readonly mode: ModelRecoveryActionMode;
}

interface ActiveModelSwitchLock {
  readonly token: string;
}

interface ResendKeyEntry {
  readonly idempotencyKey: string;
  readonly promptBody: string;
}

const DEFAULT_TURN_UI_STATE: FailureTurnUiState = Object.freeze({
  dismissed: false,
  mode: "switch_and_resend",
});

type StoreListener = () => void;

const frozenOriginByTurnKey = new Map<string, FrozenFailureOrigin>();
const uiStateByTurnKey = new Map<string, FailureTurnUiState>();
const switchLockByScopeKey = new Map<string, ActiveModelSwitchLock>();
const switchEpochByScopeKey = new Map<string, number>();
const resendKeyByTurnKey = new Map<string, ResendKeyEntry>();
const listeners = new Set<StoreListener>();
let nextLockTokenSeq = 1;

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
 *
 * When initial evidence was inconclusive (`originEvidenceFinal === false`, e.g.
 * cold load before the local-models catalog hydrated), allows a one-way upgrade
 * once catalog evidence settles while keeping the original `(runtimeType, modelId)`
 * pinned and never downgrading `originIsLocal: true`.
 */
export function getOrFreezeFailureOrigin(
  turnKey: string,
  candidateOrigin: FrozenFailureOrigin,
): FrozenFailureOrigin {
  const existing = frozenOriginByTurnKey.get(turnKey);
  if (!existing) {
    frozenOriginByTurnKey.set(turnKey, candidateOrigin);
    return candidateOrigin;
  }
  if (existing.originIsLocal) {
    return existing;
  }
  if (
    existing.originEvidenceFinal === false &&
    candidateOrigin.originEvidenceFinal !== false
  ) {
    const upgraded: FrozenFailureOrigin = {
      originEvidenceFinal: true,
      originIsLocal: candidateOrigin.originIsLocal,
      originModelId: existing.originModelId,
      originRuntimeType: existing.originRuntimeType,
    };
    frozenOriginByTurnKey.set(turnKey, upgraded);
    if (upgraded.originIsLocal) {
      notify();
    }
    return upgraded;
  }
  return existing;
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

/**
 * Returns a stable idempotency key for resending the same failed turn prompt so
 * retries and outbox replays deduplicate at-most-once on the server.
 */
export function getOrCreateResendIdempotencyKey(
  turnKey: string,
  promptBody: string,
): string {
  const existing = resendKeyByTurnKey.get(turnKey);
  if (existing && existing.promptBody === promptBody) {
    return existing.idempotencyKey;
  }
  const idempotencyKey = createTeamHubIdempotencyKey();
  resendKeyByTurnKey.set(turnKey, { idempotencyKey, promptBody });
  return idempotencyKey;
}

export function getResendIdempotencyKey(turnKey: string): string | undefined {
  return resendKeyByTurnKey.get(turnKey)?.idempotencyKey;
}

/**
 * Acquires an exclusive owner-token mutex for model-switch PATCH mutations on
 * `scopeKey`. Survives component unmount/remount so a remounted strip or model
 * switcher cannot fire a concurrent second PATCH.
 */
export function tryAcquireModelSwitchLock(scopeKey: string): string | null {
  if (!scopeKey) return null;
  if (switchLockByScopeKey.has(scopeKey)) return null;
  const token = `msl-${nextLockTokenSeq}`;
  nextLockTokenSeq += 1;
  switchLockByScopeKey.set(scopeKey, { token });
  notify();
  return token;
}

/**
 * Releases the model-switch lock ONLY when `token` matches the active holder,
 * preventing a finishing stale attempt from unlocking a newer holder.
 */
export function releaseModelSwitchLock(
  scopeKey: string,
  token: string,
): boolean {
  const current = switchLockByScopeKey.get(scopeKey);
  if (!current || current.token !== token) return false;
  switchLockByScopeKey.delete(scopeKey);
  notify();
  return true;
}

export function isModelSwitchInFlight(scopeKey: string): boolean {
  return switchLockByScopeKey.has(scopeKey);
}

export function bumpModelSwitchEpoch(scopeKey: string): number {
  const next = (switchEpochByScopeKey.get(scopeKey) ?? 0) + 1;
  switchEpochByScopeKey.set(scopeKey, next);
  notify();
  return next;
}

export function getModelSwitchEpoch(scopeKey: string): number {
  return switchEpochByScopeKey.get(scopeKey) ?? 0;
}

/**
 * Clears all in-memory recovery turn states (frozen origins, dismiss markers,
 * per-turn modes, resend idempotency keys, switch epochs, and switch locks).
 * Invoked automatically on logout and account/tenant switches.
 */
export function clearAllModelRecoveryTurnState(): void {
  frozenOriginByTurnKey.clear();
  uiStateByTurnKey.clear();
  switchLockByScopeKey.clear();
  switchEpochByScopeKey.clear();
  resendKeyByTurnKey.clear();
  notify();
}
