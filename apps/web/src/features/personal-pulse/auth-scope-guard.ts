import type { MutateOptions } from "@tanstack/react-query";

import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

export class PulseAuthOwnershipError extends Error {
  constructor(message = "Session changed") {
    super(message);
    this.name = "PulseAuthOwnershipError";
  }
}

export interface PulseAuthStatusSnapshot {
  readonly authEpoch: number;
  readonly awaitingPostClearPrincipal: boolean;
  readonly isMismatched: boolean;
  readonly isSignedOut: boolean;
  readonly resolvedAccountId: string | undefined;
}

export const DEFAULT_AUTH_STATUS_SNAPSHOT: PulseAuthStatusSnapshot = {
  authEpoch: 1,
  awaitingPostClearPrincipal: false,
  isMismatched: false,
  isSignedOut: false,
  resolvedAccountId: undefined,
};

export interface AuthSourceSnapshot {
  readonly effectiveAccountId: string | null | undefined;
  readonly identityAccountId: string | null | undefined;
  readonly mismatched: boolean;
  readonly sessionAccountId: string | null | undefined;
  readonly sessionId: string | null | undefined;
  readonly signedOut: boolean;
}

export function hasLivePulsePrincipal(
  status: PulseAuthStatusSnapshot,
): boolean {
  return (
    isLivePrincipalScope(status.resolvedAccountId) &&
    !status.isMismatched &&
    !status.isSignedOut &&
    !status.awaitingPostClearPrincipal
  );
}

export interface ObservedAuthQuerySlot {
  ref: WeakRef<object> | null;
  updateCount: number;
}

export function createObservedAuthQuerySlot(): ObservedAuthQuerySlot {
  return { ref: null, updateCount: 0 };
}

export function updateObservedAuthQuery(
  slot: ObservedAuthQuerySlot,
  query: object,
  updateCount: number,
): void {
  if (slot.ref?.deref() !== query) {
    slot.ref = new WeakRef(query);
  }
  slot.updateCount = updateCount;
}

export function clearObservedAuthQueryIfMatches(
  slot: ObservedAuthQuerySlot,
  query: object,
): void {
  if (slot.ref?.deref() === query) {
    slot.ref = null;
    slot.updateCount = 0;
  }
}

export function recordWeakClearBarrier(
  barriers: WeakMap<object, number>,
  slot: ObservedAuthQuerySlot,
): void {
  const observed = slot.ref?.deref();
  if (observed) {
    const prev = barriers.get(observed) ?? -1;
    barriers.set(observed, Math.max(prev, slot.updateCount));
    return;
  }
  slot.ref = null;
  slot.updateCount = 0;
}

export function isLivePrincipalScope(
  principalScope: string | undefined,
): principalScope is string {
  return (
    typeof principalScope === "string" &&
    principalScope.length > 0 &&
    principalScope !== "__unowned__"
  );
}

export function matchesExpectedPrincipal(
  resolvedAccountId: string | undefined,
  expectedPrincipalScope: string | undefined,
): boolean {
  if (expectedPrincipalScope === undefined) return true;
  return (
    isLivePrincipalScope(expectedPrincipalScope) &&
    resolvedAccountId === expectedPrincipalScope
  );
}

export interface OwnedMutationEnvelope<TInput, TExtra, TOwnership> {
  readonly extra: TExtra;
  readonly input: TInput;
  readonly ownership: TOwnership;
}

export function wrapOwnedMutateOptions<TData, TInput, TExtra, TOwnership>(
  isOwnershipValid: (ownership: TOwnership) => boolean,
  callOptions?: MutateOptions<TData, Error, TInput, unknown>,
):
  | MutateOptions<
      TData,
      Error,
      OwnedMutationEnvelope<TInput, TExtra, TOwnership>,
      unknown
    >
  | undefined {
  if (!callOptions) return undefined;
  const isCallbackStillOwned = (
    env: OwnedMutationEnvelope<TInput, TExtra, TOwnership>,
    error?: Error | null,
  ): boolean =>
    !(error instanceof PulseAuthOwnershipError) &&
    isOwnershipValid(env.ownership);
  return {
    onError: callOptions.onError
      ? (error, env, onMutateResult, context) => {
          if (!isCallbackStillOwned(env, error)) return;
          callOptions.onError?.(error, env.input, onMutateResult, context);
        }
      : undefined,
    onSettled: callOptions.onSettled
      ? (data, error, env, onMutateResult, context) => {
          if (!isCallbackStillOwned(env, error)) return;
          callOptions.onSettled?.(
            data,
            error,
            env.input,
            onMutateResult,
            context,
          );
        }
      : undefined,
    onSuccess: callOptions.onSuccess
      ? (data, env, onMutateResult, context) => {
          if (!isCallbackStillOwned(env)) return;
          callOptions.onSuccess?.(data, env.input, onMutateResult, context);
        }
      : undefined,
  };
}

export async function invokeOwnedMutation<TData, TInput, TExtra, TOwnership>(
  envelope: OwnedMutationEnvelope<TInput, TExtra, TOwnership>,
  getRuntime: () => TeamHubRuntime | null,
  isOwnershipValid: (
    liveRuntime: TeamHubRuntime,
    ownership: TOwnership,
  ) => boolean,
  fn: (
    input: TInput,
    ownership: TOwnership,
    runtime: TeamHubRuntime,
    extra: TExtra,
  ) => Promise<TData>,
): Promise<TData> {
  const liveRuntime = getRuntime();
  if (!liveRuntime || !isOwnershipValid(liveRuntime, envelope.ownership)) {
    throw new PulseAuthOwnershipError();
  }
  const assertPostSettlementOwnership = () => {
    const postRuntime = getRuntime();
    if (!postRuntime || !isOwnershipValid(postRuntime, envelope.ownership)) {
      throw new PulseAuthOwnershipError();
    }
  };
  try {
    const result = await fn(
      envelope.input,
      envelope.ownership,
      liveRuntime,
      envelope.extra,
    );
    assertPostSettlementOwnership();
    return result;
  } catch (error) {
    if (error instanceof PulseAuthOwnershipError) {
      throw error;
    }
    assertPostSettlementOwnership();
    throw error;
  }
}

export function tenantScopeKey(authEpoch: number, tenantId: string): string {
  return `${authEpoch}\0${tenantId}`;
}

export function goalItemScopeKey(
  authEpoch: number,
  tenantId: string,
  goalId: string,
): string {
  return `${authEpoch}\0${tenantId}\0${goalId}`;
}

export function readGoalItemEpoch(
  epochs: ReadonlyMap<string, number>,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): number {
  return epochs.get(goalItemScopeKey(authEpoch, tenantId, goalId)) ?? 0;
}

export function bumpGoalItemEpoch(
  epochs: Map<string, number>,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): number {
  const key = goalItemScopeKey(authEpoch, tenantId, goalId);
  const next = (epochs.get(key) ?? 0) + 1;
  epochs.set(key, next);
  return next;
}

export function markGoalDeleted(
  deletedMap: Map<string, Set<string>>,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): void {
  const key = tenantScopeKey(authEpoch, tenantId);
  let set = deletedMap.get(key);
  if (!set) {
    set = new Set();
    deletedMap.set(key, set);
  }
  set.add(goalId);
}

export function isGoalDeleted(
  deletedMap: ReadonlyMap<string, Set<string>>,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): boolean {
  return (
    deletedMap.get(tenantScopeKey(authEpoch, tenantId))?.has(goalId) ?? false
  );
}
