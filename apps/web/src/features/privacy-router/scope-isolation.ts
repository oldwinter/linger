import { formatSafeUiError } from "@/lib/safe-error-detail";

import type { PrivacyClassifierCompareResponse } from "./api";

export function buildPrivacyRouterScopeKey(
  tenantId: string,
  computerId: string,
): string {
  return JSON.stringify([tenantId, computerId]);
}

export interface PrivacyRouterScopeUiState {
  readonly compareError: string | null;
  readonly compareInFlight: boolean;
  readonly compareResult: PrivacyClassifierCompareResponse | null;
  readonly decisionNotice: string | null;
  readonly glossaryInFlight: boolean;
  readonly mutationError: string | null;
  readonly policyInFlight: boolean;
  readonly purgeInFlight: boolean;
  readonly referenceModelInFlight: boolean;
  readonly submittingDecisionCount: number;
}

export const EMPTY_PRIVACY_SCOPE_UI_STATE: PrivacyRouterScopeUiState =
  Object.freeze({
    compareError: null,
    compareInFlight: false,
    compareResult: null,
    decisionNotice: null,
    glossaryInFlight: false,
    mutationError: null,
    policyInFlight: false,
    purgeInFlight: false,
    referenceModelInFlight: false,
    submittingDecisionCount: 0,
  });

export interface PrivacyRouterScopeLocks {
  readonly compare: Set<string>;
  readonly decisionsByScope: Map<string, Set<string>>;
  readonly glossary: Set<string>;
  readonly policy: Set<string>;
  readonly purge: Set<string>;
  readonly referenceModel: Set<string>;
}

export function createPrivacyRouterScopeLocks(): PrivacyRouterScopeLocks {
  return {
    compare: new Set<string>(),
    decisionsByScope: new Map<string, Set<string>>(),
    glossary: new Set<string>(),
    policy: new Set<string>(),
    purge: new Set<string>(),
    referenceModel: new Set<string>(),
  };
}

export function runScopedPrivacyWrite(options: {
  readonly lockSet: Set<string>;
  readonly lockKey: string;
  readonly fallbackMessage: string;
  readonly isStillCurrent: () => boolean;
  readonly onStart?: () => void;
  readonly task: () => Promise<unknown>;
  readonly onSuccess?: () => void;
  readonly onError: (safeMessage: string) => void;
}): boolean {
  if (options.lockSet.has(options.lockKey)) return false;
  options.lockSet.add(options.lockKey);
  options.onStart?.();
  void (async () => {
    try {
      await options.task();
      if (options.isStillCurrent()) {
        options.onSuccess?.();
      }
    } catch (err) {
      if (options.isStillCurrent()) {
        options.onError(formatSafeUiError(err, options.fallbackMessage));
      }
    } finally {
      options.lockSet.delete(options.lockKey);
    }
  })();
  return true;
}

export function isEmptyPrivacyScopeUiState(
  state: PrivacyRouterScopeUiState,
): boolean {
  return (
    state.compareError === null &&
    !state.compareInFlight &&
    state.compareResult === null &&
    state.decisionNotice === null &&
    !state.glossaryInFlight &&
    state.mutationError === null &&
    !state.policyInFlight &&
    !state.purgeInFlight &&
    !state.referenceModelInFlight &&
    state.submittingDecisionCount === 0
  );
}

export function patchScopeUiState(
  currentByScope: Record<string, PrivacyRouterScopeUiState>,
  scopeKey: string,
  updater: (prev: PrivacyRouterScopeUiState) => PrivacyRouterScopeUiState,
): Record<string, PrivacyRouterScopeUiState> {
  const prev = currentByScope[scopeKey] ?? EMPTY_PRIVACY_SCOPE_UI_STATE;
  const next = updater(prev);
  if (next === prev) {
    return currentByScope;
  }
  if (isEmptyPrivacyScopeUiState(next)) {
    if (!(scopeKey in currentByScope)) {
      return currentByScope;
    }
    const { [scopeKey]: _removed, ...rest } = currentByScope;
    return rest;
  }
  return {
    ...currentByScope,
    [scopeKey]: next,
  };
}

export function clearScopeFeedback(
  currentByScope: Record<string, PrivacyRouterScopeUiState>,
  scopeKey: string,
): Record<string, PrivacyRouterScopeUiState> {
  if (!(scopeKey in currentByScope)) {
    return currentByScope;
  }
  return patchScopeUiState(currentByScope, scopeKey, (prev) =>
    prev.mutationError === null && prev.decisionNotice === null
      ? prev
      : {
          ...prev,
          decisionNotice: null,
          mutationError: null,
        },
  );
}
