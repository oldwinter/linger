import {
  type MutateOptions,
  type QueryClient,
  QueryObserver,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { registerTeamHubCacheCleaner } from "@/features/rooms/teamhub-cache-cleanup";
import {
  idempotencyHeader,
  teamHubData,
  teamHubDone,
} from "@/features/teamhub/teamhub-api";
import { subscribeTeamHubSignOut } from "@/features/teamhub/teamhub-authentication";
import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { createTeamHubMessageContent } from "@/features/teamhub/teamhub-message-content";
import {
  type TeamHubRuntime,
  useOptionalTeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubCurrentIdentity,
  TeamHubSession,
} from "@/features/teamhub/teamhub-types";
import { getLanguage } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { dayKey } from "@/lib/date-format";

export const ENTITY_ANCHOR_MAX_CODE_POINTS = 120;
export const ENTITY_ANCHORS_MAX = 12;
export const MOMENT_RULE_TEXT_MAX_CODE_POINTS = 200;
export const MOMENT_SUBJECT_TITLE_MAX_CODE_POINTS = 160;
export const MOMENT_TOPIC_SIGNATURE_MAX_CODE_POINTS = 160;

function truncateQueryCodePoints(value: string, max: number): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const chars = Array.from(trimmed);
  return chars.length <= max ? trimmed : chars.slice(0, max).join("").trim();
}

export type PersonalMomentsEdition =
  components["schemas"]["PersonalMomentsEditionResponse"];
export type PersonalMomentItem = components["schemas"]["PersonalMomentItem"];
export type PersonalMomentCategory =
  components["schemas"]["PersonalMomentCategory"];
export type PersonalMomentFeedbackAction =
  components["schemas"]["PersonalMomentFeedbackAction"];
export type PersonalMomentFeedbackResponse =
  components["schemas"]["PersonalMomentFeedbackResponse"];
export type PersonalMomentsEditionSlot =
  components["schemas"]["PersonalMomentsEditionSlot"];
export type PersonalMomentRecommendedAction =
  components["schemas"]["PersonalMomentRecommendedAction"];
export type PersonalPulseGenerationSource =
  components["schemas"]["PersonalPulseGenerationSource"];
export type PersonalIdea = components["schemas"]["PersonalIdea"];
export type PersonalIdeaStatus = components["schemas"]["PersonalIdeaStatus"];
export type PersonalIdeaOriginKind =
  components["schemas"]["PersonalIdeaOriginKind"];
export type PersonalIdeaSuggestionCategory =
  components["schemas"]["PersonalIdeaSuggestionCategory"];
export type PersonalIdeaEvidenceItem =
  components["schemas"]["PersonalIdeaEvidenceItem"];
export type PersonalIdeaListResponse =
  components["schemas"]["PersonalIdeaListResponse"];
export type DistillPersonalIdeasResponse =
  components["schemas"]["DistillPersonalIdeasResponse"];
export type PersonalGoal = components["schemas"]["PersonalGoal"];
export type PersonalGoalStatus = components["schemas"]["PersonalGoalStatus"];
export type PersonalGoalHealth = components["schemas"]["PersonalGoalHealth"];
export type PersonalGoalCadence = components["schemas"]["PersonalGoalCadence"];
export type PersonalGoalCheckpoint =
  components["schemas"]["PersonalGoalCheckpoint"];
export type PersonalGoalCheckpointInput =
  components["schemas"]["PersonalGoalCheckpointInput"];
export type PersonalGoalLinkedWorkItem =
  components["schemas"]["PersonalGoalLinkedWorkItem"];
export type PersonalGoalBoundaries =
  components["schemas"]["PersonalGoalBoundaries"];
export type PersonalGoalListResponse =
  components["schemas"]["PersonalGoalListResponse"];
export type PersonalGoalRecommendation =
  components["schemas"]["PersonalGoalRecommendation"];
export type PersonalGoalNextAction =
  components["schemas"]["PersonalGoalNextAction"];
export type PersonalPulseSynthesisMode =
  components["schemas"]["PersonalPulseSynthesisMode"];
export type PersonalPulseCuration =
  components["schemas"]["PersonalPulseCuration"];
export type UpdatePersonalPulseCurationRequest =
  components["schemas"]["UpdatePersonalPulseCurationRequest"];
export type PersonalPulseDreamCurationStatus =
  components["schemas"]["PersonalPulseDreamCurationStatusResponse"];
export type PromotePersonalIdeaResponse =
  components["schemas"]["PromotePersonalIdeaResponse"];
export type SpawnPersonalGoalWorkItemRequest =
  components["schemas"]["SpawnPersonalGoalWorkItemRequest"];
export type SpawnPersonalGoalWorkItemResponse =
  components["schemas"]["SpawnPersonalGoalWorkItemResponse"];
export type MarkPersonalMomentsSeenResponse =
  components["schemas"]["MarkPersonalMomentsSeenResponse"];

export type MomentsCategoryFilter = "all" | PersonalMomentCategory;
export type IdeaStatusFilter = "all" | PersonalIdeaStatus;
export type GoalStatusFilter = "all" | PersonalGoalStatus;

export const MOMENTS_GENERATING_POLL_INTERVAL_MS = 3_000;
export const MOMENTS_GENERATING_POLL_MAX_MS = 90_000;

type PulseDomain = "curation" | "goals" | "ideas" | "moments";

const PULSE_SENTINEL_QUERY_KEY = [
  "personal-pulse",
  "__client-sentinel__",
] as const;

let nextSentinelTokenId = 0;

export interface PulseAuthStatusSnapshot {
  readonly authEpoch: number;
  readonly isMismatched: boolean;
  readonly isSignedOut: boolean;
}

const DEFAULT_AUTH_STATUS_SNAPSHOT: PulseAuthStatusSnapshot = {
  authEpoch: 1,
  isMismatched: false,
  isSignedOut: false,
};

interface AuthSourceSnapshot {
  readonly effectiveAccountId: string | null | undefined;
  readonly identityAccountId: string | null | undefined;
  readonly mismatched: boolean;
  readonly sessionAccountId: string | null | undefined;
  readonly sessionId: string | null | undefined;
  readonly signedOut: boolean;
}

interface PulseAuthOwnership {
  readonly accountId: string | undefined;
  readonly authEpoch: number;
  readonly client: TeamHubClient;
  readonly sentinelToken: number;
  readonly sessionId: string | undefined;
  readonly tenantId: string;
}

interface PulseRefreshExtra {
  readonly mutationEpoch: number;
  readonly refreshSeq: number;
}

interface PulseClientCoordinator {
  authEpoch: number;
  authMismatched: boolean;
  authSignedOut: boolean;
  hasAuthenticatedSignal: boolean;
  lastClient: TeamHubClient | null;
  lastCommittedCuration: Map<
    string,
    { readonly data: PersonalPulseCuration; readonly mutationEpoch: number }
  >;
  lastKnownEffectiveAccountId: string | undefined;
  lastKnownIdentityAccountId: string | undefined;
  lastKnownSessionAccountId: string | undefined;
  lastKnownSessionId: string | undefined;
  listeners: Set<() => void>;
  mountedUsers: number;
  mutationEpochs: Map<string, number>;
  refreshSeqs: Map<string, number>;
  seenSignOutGeneration: number;
  sentinelToken: number | null;
  snapshot: PulseAuthStatusSnapshot;
  teardownActiveHooks: (() => void) | null;
}

class PulseAuthOwnershipError extends Error {
  constructor(message = "Session changed") {
    super(message);
    this.name = "PulseAuthOwnershipError";
  }
}

const coordinators = new WeakMap<QueryClient, PulseClientCoordinator>();
const activeSignOutNotifiers = new Set<() => void>();
let globalSignOutGeneration = 0;

function handleGlobalSignOutBoundary() {
  globalSignOutGeneration += 1;
  for (const notify of [...activeSignOutNotifiers]) {
    notify();
  }
}

subscribeTeamHubSignOut(handleGlobalSignOutBoundary);
registerTeamHubCacheCleaner(handleGlobalSignOutBoundary);

function getCoordinator(queryClient: QueryClient): PulseClientCoordinator {
  let coord = coordinators.get(queryClient);
  if (!coord) {
    coord = {
      authEpoch: 1,
      authMismatched: false,
      authSignedOut: false,
      hasAuthenticatedSignal: false,
      lastClient: null,
      lastCommittedCuration: new Map(),
      lastKnownEffectiveAccountId: undefined,
      lastKnownIdentityAccountId: undefined,
      lastKnownSessionAccountId: undefined,
      lastKnownSessionId: undefined,
      listeners: new Set(),
      mountedUsers: 0,
      mutationEpochs: new Map(),
      refreshSeqs: new Map(),
      seenSignOutGeneration: globalSignOutGeneration,
      sentinelToken: null,
      snapshot: DEFAULT_AUTH_STATUS_SNAPSHOT,
      teardownActiveHooks: null,
    };
    coordinators.set(queryClient, coord);
  }
  return coord;
}

function queryKeyMatches(
  candidate: readonly unknown[],
  target: readonly unknown[],
): boolean {
  if (candidate.length !== target.length) return false;
  for (let i = 0; i < target.length; i += 1) {
    if (candidate[i] !== target[i]) return false;
  }
  return true;
}

function readAuthSnapshot(queryClient: QueryClient): AuthSourceSnapshot {
  const session = queryClient.getQueryData<TeamHubSession | null>(
    teamHubSessionQueryKey,
  );
  const identity = queryClient.getQueryData<TeamHubCurrentIdentity | null>(
    teamHubIdentityQueryKey,
  );
  const sessionId =
    session === null
      ? null
      : session && typeof session === "object" && typeof session.id === "string"
        ? session.id
        : undefined;
  const sessionAccountId =
    session === null
      ? null
      : typeof session?.account_id === "string"
        ? session.account_id
        : typeof session?.identity?.account?.id === "string"
          ? session.identity.account.id
          : undefined;
  const identityAccountId =
    identity === null
      ? null
      : typeof identity?.account?.id === "string"
        ? identity.account.id
        : undefined;
  const signedOut =
    sessionId === null ||
    sessionAccountId === null ||
    identityAccountId === null;
  const mismatched =
    !signedOut &&
    sessionAccountId !== undefined &&
    identityAccountId !== undefined &&
    sessionAccountId !== identityAccountId;
  const effectiveAccountId =
    signedOut || mismatched
      ? null
      : (sessionAccountId ?? identityAccountId ?? undefined);
  return {
    effectiveAccountId,
    identityAccountId,
    mismatched,
    sessionAccountId,
    sessionId,
    signedOut,
  };
}

function advanceEpoch(coord: PulseClientCoordinator, clearKnownAuth: boolean) {
  coord.authEpoch += 1;
  coord.mutationEpochs.clear();
  coord.refreshSeqs.clear();
  coord.lastCommittedCuration.clear();
  coord.sentinelToken = null;
  if (clearKnownAuth) {
    coord.authMismatched = false;
    coord.hasAuthenticatedSignal = false;
    coord.lastKnownEffectiveAccountId = undefined;
    coord.lastKnownIdentityAccountId = undefined;
    coord.lastKnownSessionAccountId = undefined;
    coord.lastKnownSessionId = undefined;
  }
}

function syncCoordinatorSnapshot(
  coord: PulseClientCoordinator,
): PulseAuthStatusSnapshot {
  if (
    coord.snapshot.authEpoch !== coord.authEpoch ||
    coord.snapshot.isMismatched !== coord.authMismatched ||
    coord.snapshot.isSignedOut !== coord.authSignedOut
  ) {
    coord.snapshot = {
      authEpoch: coord.authEpoch,
      isMismatched: coord.authMismatched,
      isSignedOut: coord.authSignedOut,
    };
  }
  return coord.snapshot;
}

function notifyListeners(coord: PulseClientCoordinator) {
  for (const listener of [...coord.listeners]) {
    listener();
  }
}

/**
 * Synchronously reconciles the per-QueryClient authEpoch & auth status without
 * side effects on TanStack Query caches (safe to call from render / getSnapshot).
 *
 * Anti-regression rules:
 * - `undefined` (unloaded or 300s GC eviction) preserves `lastKnown*` on the
 *   SAME `authEpoch`.
 * - Initial `undefined -> s1` hydration records `lastKnown*` on the SAME `authEpoch`.
 * - Explicit `null` sign-out, `queryClient.clear()`, `clearTeamHubQueries()`,
 *   `beginTeamHubSignOut()`, runtime client swaps, independent changes on either
 *   session or identity queries, or session/identity account disagreement
 *   immediately advance `authEpoch` and suspend mismatched/signed-out writes.
 */
function reconcileAuthStatus(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  options: {
    readonly notify: boolean;
    readonly trackRuntimeClient?: boolean;
  },
): PulseAuthStatusSnapshot {
  const coord = getCoordinator(queryClient);
  const prevEpoch = coord.authEpoch;
  const prevMismatched = coord.authMismatched;
  const prevSignedOut = coord.authSignedOut;

  if (coord.seenSignOutGeneration !== globalSignOutGeneration) {
    coord.seenSignOutGeneration = globalSignOutGeneration;
    advanceEpoch(coord, true);
  }

  if (
    coord.sentinelToken !== null &&
    queryClient.getQueryData<number>(PULSE_SENTINEL_QUERY_KEY) !==
      coord.sentinelToken
  ) {
    // Only queryClient.clear() or explicit personal-pulse cache removal clears
    // our gcTime: Infinity sentinel (never 300s GC).
    advanceEpoch(coord, true);
  }

  const nextClient = runtime?.client ?? null;
  if (options.trackRuntimeClient && nextClient !== null) {
    if (coord.lastClient !== null && coord.lastClient !== nextClient) {
      advanceEpoch(coord, true);
    }
    coord.lastClient = nextClient;
  }

  const snap = readAuthSnapshot(queryClient);
  coord.authSignedOut = snap.signedOut;

  if (snap.signedOut) {
    if (
      coord.hasAuthenticatedSignal ||
      coord.authMismatched ||
      coord.lastKnownSessionId !== undefined ||
      coord.lastKnownSessionAccountId !== undefined ||
      coord.lastKnownIdentityAccountId !== undefined ||
      coord.lastKnownEffectiveAccountId !== undefined
    ) {
      advanceEpoch(coord, true);
    }
    coord.authMismatched = false;
  } else if (snap.mismatched) {
    const mismatchChanged =
      !coord.authMismatched ||
      snap.sessionId !== coord.lastKnownSessionId ||
      snap.sessionAccountId !== coord.lastKnownSessionAccountId ||
      snap.identityAccountId !== coord.lastKnownIdentityAccountId;
    if (mismatchChanged) {
      advanceEpoch(coord, false);
      coord.authMismatched = true;
      coord.hasAuthenticatedSignal = true;
      coord.lastKnownSessionId = snap.sessionId ?? undefined;
      coord.lastKnownSessionAccountId = snap.sessionAccountId ?? undefined;
      coord.lastKnownIdentityAccountId = snap.identityAccountId ?? undefined;
      coord.lastKnownEffectiveAccountId = undefined;
    }
  } else {
    const wasMismatched = coord.authMismatched;
    const sessionIdChanged =
      coord.lastKnownSessionId !== undefined &&
      snap.sessionId !== undefined &&
      snap.sessionId !== coord.lastKnownSessionId;
    const sessionAccountChanged =
      coord.lastKnownSessionAccountId !== undefined &&
      snap.sessionAccountId !== undefined &&
      snap.sessionAccountId !== coord.lastKnownSessionAccountId;
    const identityAccountChanged =
      coord.lastKnownIdentityAccountId !== undefined &&
      snap.identityAccountId !== undefined &&
      snap.identityAccountId !== coord.lastKnownIdentityAccountId;
    const effectiveAccountChanged =
      coord.lastKnownEffectiveAccountId !== undefined &&
      snap.effectiveAccountId !== undefined &&
      snap.effectiveAccountId !== coord.lastKnownEffectiveAccountId;

    if (
      wasMismatched ||
      sessionIdChanged ||
      sessionAccountChanged ||
      identityAccountChanged ||
      effectiveAccountChanged
    ) {
      advanceEpoch(coord, false);
      coord.authMismatched = false;
      coord.lastKnownSessionId = snap.sessionId ?? undefined;
      coord.lastKnownSessionAccountId = snap.sessionAccountId ?? undefined;
      coord.lastKnownIdentityAccountId = snap.identityAccountId ?? undefined;
      coord.lastKnownEffectiveAccountId = snap.effectiveAccountId ?? undefined;
      coord.hasAuthenticatedSignal =
        snap.sessionId !== undefined ||
        snap.sessionAccountId !== undefined ||
        snap.identityAccountId !== undefined;
    } else {
      if (snap.sessionId !== undefined) {
        coord.lastKnownSessionId = snap.sessionId ?? undefined;
        coord.hasAuthenticatedSignal = true;
      }
      if (snap.sessionAccountId !== undefined) {
        coord.lastKnownSessionAccountId = snap.sessionAccountId ?? undefined;
        coord.hasAuthenticatedSignal = true;
      }
      if (snap.identityAccountId !== undefined) {
        coord.lastKnownIdentityAccountId = snap.identityAccountId ?? undefined;
        coord.hasAuthenticatedSignal = true;
      }
      if (snap.effectiveAccountId !== undefined) {
        coord.lastKnownEffectiveAccountId =
          snap.effectiveAccountId ?? undefined;
        coord.hasAuthenticatedSignal = true;
      }
    }
  }

  const nextSnapshot = syncCoordinatorSnapshot(coord);
  if (
    options.notify &&
    (coord.authEpoch !== prevEpoch ||
      coord.authMismatched !== prevMismatched ||
      coord.authSignedOut !== prevSignedOut)
  ) {
    notifyListeners(coord);
  }
  return nextSnapshot;
}

function ensureSentinelInstalled(
  queryClient: QueryClient,
  coord: PulseClientCoordinator,
): number {
  if (
    coord.sentinelToken !== null &&
    queryClient.getQueryData<number>(PULSE_SENTINEL_QUERY_KEY) ===
      coord.sentinelToken
  ) {
    return coord.sentinelToken;
  }
  queryClient.setQueryDefaults(PULSE_SENTINEL_QUERY_KEY, {
    gcTime: Infinity,
    staleTime: Infinity,
  });
  const token = ++nextSentinelTokenId;
  coord.sentinelToken = token;
  queryClient.setQueryData(PULSE_SENTINEL_QUERY_KEY, token);
  return token;
}

function domainScopeKey(
  authEpoch: number,
  tenantId: string,
  domain: PulseDomain,
): string {
  return `${authEpoch}\0${tenantId}\0${domain}`;
}

function readMutationEpoch(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
  domain: PulseDomain,
): number {
  return (
    coord.mutationEpochs.get(domainScopeKey(authEpoch, tenantId, domain)) ?? 0
  );
}

function bumpMutationEpochValue(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
  domain: PulseDomain,
): number {
  const key = domainScopeKey(authEpoch, tenantId, domain);
  const next = (coord.mutationEpochs.get(key) ?? 0) + 1;
  coord.mutationEpochs.set(key, next);
  return next;
}

function bumpRefreshSeq(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
  domain: PulseDomain,
): number {
  const key = domainScopeKey(authEpoch, tenantId, domain);
  const next = (coord.refreshSeqs.get(key) ?? 0) + 1;
  coord.refreshSeqs.set(key, next);
  return next;
}

export function getPulseAuthEpoch(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
): number {
  const status = reconcileAuthStatus(queryClient, runtime, { notify: false });
  if (status.isMismatched || status.isSignedOut) {
    return -1;
  }
  const coord = getCoordinator(queryClient);
  if (
    runtime?.client &&
    coord.lastClient &&
    runtime.client !== coord.lastClient
  ) {
    return -1;
  }
  return status.authEpoch;
}

export function isPulseAuthValidForEpoch(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  expectedEpoch: number,
  expectedSentinel?: number,
): boolean {
  const status = reconcileAuthStatus(queryClient, runtime, { notify: false });
  if (status.isMismatched || status.isSignedOut) return false;
  if (status.authEpoch !== expectedEpoch) return false;
  const coord = getCoordinator(queryClient);
  if (
    runtime?.client &&
    coord.lastClient &&
    runtime.client !== coord.lastClient
  ) {
    return false;
  }
  if (
    expectedSentinel !== undefined &&
    coord.sentinelToken !== expectedSentinel
  ) {
    return false;
  }
  return true;
}

function captureAuthOwnership(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  tenantId: string,
  expectedAuthEpoch: number,
): PulseAuthOwnership | null {
  if (!runtime || !tenantId) return null;
  const status = reconcileAuthStatus(queryClient, runtime, { notify: false });
  if (status.isMismatched || status.isSignedOut) return null;
  if (status.authEpoch !== expectedAuthEpoch) return null;
  const coord = getCoordinator(queryClient);
  if (coord.lastClient !== null && coord.lastClient !== runtime.client) {
    return null;
  }
  const snap = readAuthSnapshot(queryClient);
  if (snap.signedOut || snap.mismatched) return null;
  const sentinelToken = ensureSentinelInstalled(queryClient, coord);
  return {
    accountId: snap.effectiveAccountId ?? coord.lastKnownEffectiveAccountId,
    authEpoch: status.authEpoch,
    client: runtime.client,
    sentinelToken,
    sessionId: snap.sessionId ?? coord.lastKnownSessionId,
    tenantId,
  };
}

function isAuthOwnershipValid(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  ownership: PulseAuthOwnership | null,
): boolean {
  if (!ownership || !runtime) return false;
  if (runtime.client !== ownership.client) return false;
  const status = reconcileAuthStatus(queryClient, runtime, { notify: false });
  if (status.isMismatched || status.isSignedOut) return false;
  if (status.authEpoch !== ownership.authEpoch) return false;
  const coord = getCoordinator(queryClient);
  if (coord.sentinelToken !== ownership.sentinelToken) return false;
  if (coord.lastClient !== null && coord.lastClient !== ownership.client) {
    return false;
  }
  const snap = readAuthSnapshot(queryClient);
  if (snap.signedOut || snap.mismatched) return false;
  if (ownership.accountId !== undefined) {
    if (
      snap.effectiveAccountId !== undefined &&
      snap.effectiveAccountId !== ownership.accountId
    ) {
      return false;
    }
    if (
      coord.lastKnownEffectiveAccountId !== undefined &&
      coord.lastKnownEffectiveAccountId !== ownership.accountId
    ) {
      return false;
    }
  }
  if (ownership.sessionId !== undefined) {
    if (
      snap.sessionId !== undefined &&
      snap.sessionId !== ownership.sessionId
    ) {
      return false;
    }
    if (
      coord.lastKnownSessionId !== undefined &&
      coord.lastKnownSessionId !== ownership.sessionId
    ) {
      return false;
    }
  }
  return true;
}

function isRefreshWriteStillValid(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  domain: PulseDomain,
  ownership: PulseAuthOwnership,
  extra: PulseRefreshExtra,
): boolean {
  if (!isAuthOwnershipValid(queryClient, runtime, ownership)) return false;
  const coord = getCoordinator(queryClient);
  if (
    readMutationEpoch(
      coord,
      ownership.authEpoch,
      ownership.tenantId,
      domain,
    ) !== extra.mutationEpoch
  ) {
    return false;
  }
  const currentSeq =
    coord.refreshSeqs.get(
      domainScopeKey(ownership.authEpoch, ownership.tenantId, domain),
    ) ?? 0;
  return currentSeq === extra.refreshSeq;
}

async function runEpochOrderedRead<T>(options: {
  readonly authEpoch: number;
  readonly domain: PulseDomain;
  readonly fetchData: (signal: AbortSignal) => Promise<T>;
  readonly queryClient: QueryClient;
  readonly runtime: TeamHubRuntime;
  readonly signal: AbortSignal;
  readonly tenantId: string;
}): Promise<T> {
  const coord = getCoordinator(options.queryClient);
  const startSentinel = ensureSentinelInstalled(options.queryClient, coord);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (options.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (
      !isPulseAuthValidForEpoch(
        options.queryClient,
        options.runtime,
        options.authEpoch,
        startSentinel,
      )
    ) {
      throw new PulseAuthOwnershipError();
    }
    const startMutationEpoch = readMutationEpoch(
      coord,
      options.authEpoch,
      options.tenantId,
      options.domain,
    );
    if (options.domain === "moments" || options.domain === "goals") {
      bumpRefreshSeq(
        coord,
        options.authEpoch,
        options.tenantId,
        options.domain,
      );
    }
    const data = await options.fetchData(options.signal);
    if (options.signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (
      !isPulseAuthValidForEpoch(
        options.queryClient,
        options.runtime,
        options.authEpoch,
        startSentinel,
      )
    ) {
      throw new PulseAuthOwnershipError();
    }
    const endMutationEpoch = readMutationEpoch(
      coord,
      options.authEpoch,
      options.tenantId,
      options.domain,
    );
    if (endMutationEpoch === startMutationEpoch) {
      return data;
    }
  }
  throw new DOMException("Superseded read", "AbortError");
}

async function commitDomainMutation(
  queryClient: QueryClient,
  runtime: TeamHubRuntime,
  ownership: PulseAuthOwnership,
  domains: readonly PulseDomain[],
  options?: {
    readonly afterCancel?: () => void;
    readonly extraInvalidationKeys?: readonly (readonly unknown[])[];
  },
): Promise<boolean> {
  if (!isAuthOwnershipValid(queryClient, runtime, ownership)) return false;
  const coord = getCoordinator(queryClient);
  for (const domain of domains) {
    bumpMutationEpochValue(
      coord,
      ownership.authEpoch,
      ownership.tenantId,
      domain,
    );
  }
  await Promise.all(
    domains.map((domain) =>
      queryClient.cancelQueries({
        queryKey: [
          "personal-pulse",
          domain,
          ownership.tenantId,
          ownership.authEpoch,
        ],
      }),
    ),
  );
  if (!isAuthOwnershipValid(queryClient, runtime, ownership)) return false;
  options?.afterCancel?.();
  for (const domain of domains) {
    void queryClient.invalidateQueries({
      queryKey: [
        "personal-pulse",
        domain,
        ownership.tenantId,
        ownership.authEpoch,
      ],
    });
  }
  for (const extraKey of options?.extraInvalidationKeys ?? []) {
    void queryClient.invalidateQueries({ queryKey: extraKey });
  }
  return true;
}

function patchCachedGoalLists(
  queryClient: QueryClient,
  tenantId: string,
  authEpoch: number,
  change:
    | { readonly kind: "delete"; readonly goalId: string }
    | { readonly goal: PersonalGoal; readonly kind: "upsert" },
): void {
  const entries = queryClient.getQueriesData<PersonalGoalListResponse>({
    queryKey: ["personal-pulse", "goals", tenantId, authEpoch],
  });
  for (const [queryKey, cached] of entries) {
    if (!cached || !Array.isArray(cached.items)) continue;
    const meta = queryKey[4] as
      | { readonly status?: GoalStatusFilter }
      | undefined;
    const filterStatus: GoalStatusFilter = meta?.status ?? "all";
    const prevItems = cached.items.filter(
      (item): item is PersonalGoal =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof item.id === "string",
    );
    let nextItems: PersonalGoal[];
    if (change.kind === "delete") {
      nextItems = prevItems.filter((item) => item.id !== change.goalId);
    } else {
      const target = change.goal;
      const matchesBucket =
        filterStatus === "all" || filterStatus === target.status;
      const existingIdx = prevItems.findIndex((item) => item.id === target.id);
      if (matchesBucket) {
        if (existingIdx >= 0) {
          nextItems = prevItems.map((item, idx) =>
            idx === existingIdx ? target : item,
          );
        } else {
          nextItems = [target, ...prevItems];
        }
      } else {
        nextItems = prevItems.filter((item) => item.id !== target.id);
      }
    }
    queryClient.setQueryData<PersonalGoalListResponse>(queryKey, {
      ...cached,
      items: nextItems,
    });
  }
}

function retainPulseClientHooks(
  queryClient: QueryClient,
  getRuntime: () => TeamHubRuntime | null,
): () => void {
  const coord = getCoordinator(queryClient);
  coord.mountedUsers += 1;
  ensureSentinelInstalled(queryClient, coord);

  if (coord.mountedUsers === 1) {
    // Passive observers keep session & identity queries pinned against 300s GC
    // while Personal Pulse views are mounted.
    const sessionObserver = new QueryObserver<TeamHubSession | null>(
      queryClient,
      { enabled: false, queryKey: teamHubSessionQueryKey },
    );
    const identityObserver = new QueryObserver<TeamHubCurrentIdentity | null>(
      queryClient,
      { enabled: false, queryKey: teamHubIdentityQueryKey },
    );
    const unsubSession = sessionObserver.subscribe(() => {
      reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
    });
    const unsubIdentity = identityObserver.subscribe(() => {
      reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
    });
    const unsubCache = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      if (
        event.type === "removed" &&
        queryKeyMatches(key, PULSE_SENTINEL_QUERY_KEY)
      ) {
        reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
        ensureSentinelInstalled(queryClient, coord);
        return;
      }
      if (
        (event.type === "updated" || event.type === "added") &&
        (queryKeyMatches(key, teamHubSessionQueryKey) ||
          queryKeyMatches(key, teamHubIdentityQueryKey))
      ) {
        reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
      }
    });
    const onSignOut = () => {
      reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
    };
    activeSignOutNotifiers.add(onSignOut);

    coord.teardownActiveHooks = () => {
      activeSignOutNotifiers.delete(onSignOut);
      unsubCache();
      unsubSession();
      unsubIdentity();
    };
  }

  return () => {
    coord.mountedUsers = Math.max(0, coord.mountedUsers - 1);
    if (coord.mountedUsers === 0 && coord.teardownActiveHooks) {
      const teardown = coord.teardownActiveHooks;
      coord.teardownActiveHooks = null;
      teardown();
    }
  };
}

export function usePulseAuthStatus(): PulseAuthStatusSnapshot {
  const queryClient = useQueryClient();
  const runtime = useOptionalTeamHubRuntime();
  const runtimeRef = useRef(runtime);

  useEffect(() => {
    runtimeRef.current = runtime;
  }, [runtime]);

  useEffect(
    () => retainPulseClientHooks(queryClient, () => runtimeRef.current),
    [queryClient],
  );

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const coord = getCoordinator(queryClient);
      coord.listeners.add(onStoreChange);
      return () => {
        coord.listeners.delete(onStoreChange);
      };
    },
    [queryClient],
  );

  const getSnapshot = useCallback(
    () =>
      reconcileAuthStatus(queryClient, runtime, {
        notify: false,
        trackRuntimeClient: true,
      }),
    [queryClient, runtime],
  );

  return useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => DEFAULT_AUTH_STATUS_SNAPSHOT,
  );
}

export function usePulseAuthEpoch(): number {
  return usePulseAuthStatus().authEpoch;
}

interface OwnedMutationEnvelope<TInput, TExtra> {
  readonly extra: TExtra;
  readonly input: TInput;
  readonly ownership: PulseAuthOwnership;
}

type OwnedMutateArgs<TData, TInput> = undefined extends TInput
  ? [input?: TInput, options?: MutateOptions<TData, Error, TInput, unknown>]
  : [input: TInput, options?: MutateOptions<TData, Error, TInput, unknown>];

function wrapOwnedMutateOptions<TData, TInput, TExtra>(
  callOptions?: MutateOptions<TData, Error, TInput, unknown>,
):
  | MutateOptions<TData, Error, OwnedMutationEnvelope<TInput, TExtra>, unknown>
  | undefined {
  if (!callOptions) return undefined;
  return {
    onError: callOptions.onError
      ? (error, env, onMutateResult, context) =>
          callOptions.onError?.(error, env.input, onMutateResult, context)
      : undefined,
    onSettled: callOptions.onSettled
      ? (data, error, env, onMutateResult, context) =>
          callOptions.onSettled?.(
            data,
            error,
            env.input,
            onMutateResult,
            context,
          )
      : undefined,
    onSuccess: callOptions.onSuccess
      ? (data, env, onMutateResult, context) =>
          callOptions.onSuccess?.(data, env.input, onMutateResult, context)
      : undefined,
  };
}

function useAuthOwnedMutation<TData, TInput = void, TExtra = undefined>(
  tenantId: string,
  fn: (
    input: TInput,
    ownership: PulseAuthOwnership,
    runtime: TeamHubRuntime,
    extra: TExtra,
  ) => Promise<TData>,
  options?: {
    readonly captureExtra?: (
      ownership: PulseAuthOwnership,
      queryClient: QueryClient,
    ) => TExtra;
  },
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const authStatus = usePulseAuthStatus();
  const runtimeRef = useRef(runtime);

  useEffect(() => {
    runtimeRef.current = runtime;
  }, [runtime]);

  const baseMutation = useMutation<
    TData,
    Error,
    OwnedMutationEnvelope<TInput, TExtra>
  >({
    mutationFn: async (envelope) => {
      const liveRuntime = runtimeRef.current;
      if (
        !liveRuntime ||
        !isAuthOwnershipValid(queryClient, liveRuntime, envelope.ownership)
      ) {
        throw new PulseAuthOwnershipError();
      }
      return await fn(
        envelope.input,
        envelope.ownership,
        liveRuntime,
        envelope.extra,
      );
    },
  });

  const { mutate: baseMutate, mutateAsync: baseMutateAsync } = baseMutation;
  const captureExtra = options?.captureExtra;

  function buildEnvelope(
    input: TInput,
  ): OwnedMutationEnvelope<TInput, TExtra> | null {
    const ownership = captureAuthOwnership(
      queryClient,
      runtime,
      tenantId,
      authStatus.authEpoch,
    );
    if (!ownership) return null;
    const extra = captureExtra
      ? captureExtra(ownership, queryClient)
      : (undefined as TExtra);
    return { extra, input, ownership };
  }

  const mutate = (...args: OwnedMutateArgs<TData, TInput>): void => {
    const input = args[0] as TInput;
    const callOptions = args[1];
    const envelope = buildEnvelope(input);
    if (!envelope) {
      return;
    }
    baseMutate(envelope, wrapOwnedMutateOptions(callOptions));
  };

  const mutateAsync = (
    ...args: OwnedMutateArgs<TData, TInput>
  ): Promise<TData> => {
    const input = args[0] as TInput;
    const callOptions = args[1];
    const envelope = buildEnvelope(input);
    if (!envelope) {
      return Promise.reject(new PulseAuthOwnershipError());
    }
    return baseMutateAsync(envelope, wrapOwnedMutateOptions(callOptions));
  };

  return {
    ...baseMutation,
    mutate,
    mutateAsync,
    variables: baseMutation.variables?.input,
  };
}

export function momentsEditionQueryKey(
  tenantId: string,
  category: MomentsCategoryFilter = "all",
  day?: string,
  includeHidden = false,
  locale?: string,
  authEpoch = 1,
) {
  return [
    "personal-pulse",
    "moments",
    tenantId,
    authEpoch,
    {
      category,
      day: day ?? "today",
      includeHidden,
      ...(locale ? { locale } : {}),
    },
  ] as const;
}

export function personalIdeasQueryKey(
  tenantId: string,
  status: IdeaStatusFilter = "all",
  locale?: string,
  authEpoch = 1,
) {
  return [
    "personal-pulse",
    "ideas",
    tenantId,
    authEpoch,
    { status, ...(locale ? { locale } : {}) },
  ] as const;
}

export function personalGoalsQueryKey(
  tenantId: string,
  status: GoalStatusFilter = "all",
  locale?: string,
  authEpoch = 1,
) {
  return [
    "personal-pulse",
    "goals",
    tenantId,
    authEpoch,
    { status, ...(locale ? { locale } : {}) },
  ] as const;
}

export function personalPulseCurationQueryKey(tenantId: string, authEpoch = 1) {
  return ["personal-pulse", "curation", tenantId, authEpoch] as const;
}

export function dreamCurationStatusQueryKey(tenantId: string, authEpoch = 1) {
  return [
    "personal-pulse",
    "dream-curation-status",
    tenantId,
    authEpoch,
  ] as const;
}

function localTimezoneOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export function useMomentsEdition(
  tenantId: string,
  category: MomentsCategoryFilter = "all",
  day?: string,
  includeHidden = false,
  options?: { readonly pollGeneration?: number },
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const authStatus = usePulseAuthStatus();
  const authEpoch = authStatus.authEpoch;
  const { language } = useTranslation();
  const effectiveDay = day ?? dayKey(new Date());
  const expectedDayKey = day ?? "today";
  const pollGeneration = options?.pollGeneration ?? 0;
  const pollScope = `${authEpoch}:${tenantId}:${effectiveDay}:${language}:${pollGeneration}`;
  const pollTrackerRef = useRef<{ scope: string; startedAt: number | null }>({
    scope: "",
    startedAt: null,
  });
  const [timedOutScope, setTimedOutScope] = useState<string | null>(null);

  const query = useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      !authStatus.isMismatched &&
      !authStatus.isSignedOut,
    placeholderData: (
      previousData: PersonalMomentsEdition | undefined,
      previousQuery,
    ) => {
      if (
        previousQuery?.queryKey[2] !== tenantId ||
        previousQuery?.queryKey[3] !== authEpoch
      ) {
        return undefined;
      }
      const prevMeta = previousQuery.queryKey[4] as
        | { readonly day?: string }
        | undefined;
      return prevMeta?.day === expectedDayKey ? previousData : undefined;
    },
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await runEpochOrderedRead({
        authEpoch,
        domain: "moments",
        fetchData: async (abortSignal) =>
          await teamHubData(
            runtime.client.api.GET(
              "/v0/tenants/{tenantId}/personal-pulse/moments",
              {
                params: {
                  path: { tenantId },
                  query: {
                    category,
                    day: effectiveDay,
                    include_hidden: includeHidden || undefined,
                    locale: language,
                    refresh: false,
                    tz_offset_minutes: localTimezoneOffsetMinutes(),
                  },
                },
                signal: abortSignal,
              },
            ),
          ),
        queryClient,
        runtime,
        signal,
        tenantId,
      });
    },
    queryKey: momentsEditionQueryKey(
      tenantId,
      category,
      day,
      includeHidden,
      language,
      authEpoch,
    ),
    refetchInterval: (currentQuery) => {
      if (pollTrackerRef.current.scope !== pollScope) {
        pollTrackerRef.current = { scope: pollScope, startedAt: null };
      }
      if (currentQuery.state.data?.generating !== true) {
        pollTrackerRef.current.startedAt = null;
        return false;
      }
      const now = Date.now();
      if (pollTrackerRef.current.startedAt === null) {
        pollTrackerRef.current.startedAt = now;
      }
      if (
        now - pollTrackerRef.current.startedAt >=
        MOMENTS_GENERATING_POLL_MAX_MS
      ) {
        setTimedOutScope((prev) => (prev === pollScope ? prev : pollScope));
        return false;
      }
      return MOMENTS_GENERATING_POLL_INTERVAL_MS;
    },
    refetchIntervalInBackground: false,
    staleTime: 20_000,
  });

  const pollingTimedOut =
    query.data?.generating === true && timedOutScope === pollScope;

  return {
    ...query,
    pollingTimedOut,
  };
}

export function useRefreshMomentsEdition(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalMomentsEdition,
    {
      category?: MomentsCategoryFilter;
      day?: string;
      includeHidden?: boolean;
      locale?: string;
    },
    PulseRefreshExtra
  >(
    tenantId,
    async (input, ownership, runtime, extra) => {
      const category = input.category ?? "all";
      const effectiveDay = input.day ?? dayKey(new Date());
      const includeHidden = Boolean(input.includeHidden);
      const locale = input.locale ?? getLanguage();
      const edition = await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-pulse/moments",
          {
            params: {
              path: { tenantId },
              query: {
                category,
                day: effectiveDay,
                include_hidden: includeHidden || undefined,
                locale,
                refresh: true,
                tz_offset_minutes: localTimezoneOffsetMinutes(),
              },
            },
          },
        ),
      );
      if (
        isRefreshWriteStillValid(
          queryClient,
          runtime,
          "moments",
          ownership,
          extra,
        )
      ) {
        await queryClient.cancelQueries({
          queryKey: [
            "personal-pulse",
            "moments",
            tenantId,
            ownership.authEpoch,
          ],
        });
        if (
          isRefreshWriteStillValid(
            queryClient,
            runtime,
            "moments",
            ownership,
            extra,
          )
        ) {
          queryClient.setQueryData(
            momentsEditionQueryKey(
              tenantId,
              category,
              input.day,
              includeHidden,
              locale,
              ownership.authEpoch,
            ),
            edition,
          );
        }
      }
      return edition;
    },
    {
      captureExtra: (ownership, client) => {
        const coord = getCoordinator(client);
        return {
          mutationEpoch: readMutationEpoch(
            coord,
            ownership.authEpoch,
            tenantId,
            "moments",
          ),
          refreshSeq: bumpRefreshSeq(
            coord,
            ownership.authEpoch,
            tenantId,
            "moments",
          ),
        };
      },
    },
  );
}

export function useMarkMomentsSeen(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<MarkPersonalMomentsSeenResponse, void>(
    tenantId,
    async (_input, ownership, runtime) => {
      const res = await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/moments/seen",
          {
            params: { path: { tenantId } },
          },
        ),
      );
      await commitDomainMutation(queryClient, runtime, ownership, ["moments"]);
      return res;
    },
  );
}

export function useRecordMomentFeedback(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalMomentFeedbackResponse,
    {
      momentKey: string;
      action: PersonalMomentFeedbackAction;
      subjectTitle?: string;
      momentKind?: string;
      note?: string;
      promoteToRule?: boolean;
      ruleText?: string;
      snoozeHours?: number;
      topicSignature?: string;
      entityAnchors?: readonly string[];
    }
  >(tenantId, async (input, ownership, runtime) => {
    const topicSignature = input.topicSignature
      ? truncateQueryCodePoints(
          input.topicSignature,
          MOMENT_TOPIC_SIGNATURE_MAX_CODE_POINTS,
        )
      : "";
    const seenAnchors = new Set<string>();
    const entityAnchors: string[] = [];
    for (const entry of input.entityAnchors ?? []) {
      const truncated = truncateQueryCodePoints(
        entry,
        ENTITY_ANCHOR_MAX_CODE_POINTS,
      );
      if (!truncated) continue;
      const lower = truncated.toLowerCase();
      if (seenAnchors.has(lower)) continue;
      seenAnchors.add(lower);
      entityAnchors.push(truncated);
      if (entityAnchors.length >= ENTITY_ANCHORS_MAX) break;
    }
    const subjectTitle = input.subjectTitle
      ? truncateQueryCodePoints(
          input.subjectTitle,
          MOMENT_SUBJECT_TITLE_MAX_CODE_POINTS,
        ) || undefined
      : undefined;
    const ruleText = input.ruleText
      ? truncateQueryCodePoints(
          input.ruleText,
          MOMENT_RULE_TEXT_MAX_CODE_POINTS,
        ) || undefined
      : undefined;
    const res = await teamHubData(
      runtime.client.api.POST(
        "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
        {
          body: {
            action: input.action,
            ...(entityAnchors.length > 0
              ? { entity_anchors: entityAnchors }
              : {}),
            locale: getLanguage(),
            moment_key: input.momentKey,
            moment_kind: input.momentKind,
            note: input.note,
            promote_to_rule: Boolean(input.promoteToRule),
            rule_text: ruleText,
            snooze_hours: input.snoozeHours,
            subject_title: subjectTitle,
            ...(topicSignature ? { topic_signature: topicSignature } : {}),
          },
          params: { path: { tenantId } },
        },
      ),
    );
    await commitDomainMutation(
      queryClient,
      runtime,
      ownership,
      ["moments", "curation"],
      {
        extraInvalidationKeys: [
          dreamCurationStatusQueryKey(tenantId, ownership.authEpoch),
          ["teamhub", tenantId, "proactive-rules"],
          ["teamhub", tenantId, "pocket-notes"],
        ],
      },
    );
    return res;
  });
}

export function usePersonalPulseCuration(
  tenantId: string,
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const authStatus = usePulseAuthStatus();
  const authEpoch = authStatus.authEpoch;
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      !authStatus.isMismatched &&
      !authStatus.isSignedOut &&
      (options?.enabled ?? true),
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const coord = getCoordinator(queryClient);
      const startSentinel = ensureSentinelInstalled(queryClient, coord);
      const startMutationEpoch = readMutationEpoch(
        coord,
        authEpoch,
        tenantId,
        "curation",
      );
      const data = await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-pulse/curation",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      );
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (
        !isPulseAuthValidForEpoch(
          queryClient,
          runtime,
          authEpoch,
          startSentinel,
        )
      ) {
        throw new PulseAuthOwnershipError();
      }
      const endMutationEpoch = readMutationEpoch(
        coord,
        authEpoch,
        tenantId,
        "curation",
      );
      if (endMutationEpoch !== startMutationEpoch) {
        const committed = coord.lastCommittedCuration.get(
          domainScopeKey(authEpoch, tenantId, "curation"),
        );
        if (committed) {
          return committed.data;
        }
        throw new DOMException("Superseded read", "AbortError");
      }
      return data;
    },
    queryKey: personalPulseCurationQueryKey(tenantId, authEpoch),
    staleTime: 30_000,
  });
}

export function useUpdatePersonalPulseCuration(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalPulseCuration,
    UpdatePersonalPulseCurationRequest
  >(tenantId, async (body, ownership, runtime) => {
    const data = await teamHubData(
      runtime.client.api.PUT("/v0/tenants/{tenantId}/personal-pulse/curation", {
        body,
        params: { path: { tenantId } },
      }),
    );
    if (isAuthOwnershipValid(queryClient, runtime, ownership)) {
      const coord = getCoordinator(queryClient);
      const curationEpoch = bumpMutationEpochValue(
        coord,
        ownership.authEpoch,
        tenantId,
        "curation",
      );
      coord.lastCommittedCuration.set(
        domainScopeKey(ownership.authEpoch, tenantId, "curation"),
        { data, mutationEpoch: curationEpoch },
      );
      await queryClient.cancelQueries({
        queryKey: personalPulseCurationQueryKey(tenantId, ownership.authEpoch),
      });
      if (isAuthOwnershipValid(queryClient, runtime, ownership)) {
        queryClient.setQueryData(
          personalPulseCurationQueryKey(tenantId, ownership.authEpoch),
          data,
        );
        await commitDomainMutation(
          queryClient,
          runtime,
          ownership,
          ["moments"],
          {
            extraInvalidationKeys: [
              dreamCurationStatusQueryKey(tenantId, ownership.authEpoch),
            ],
          },
        );
      }
    }
    return data;
  });
}

export function useDreamCurationStatus(
  tenantId: string,
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const authStatus = usePulseAuthStatus();
  const authEpoch = authStatus.authEpoch;
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      !authStatus.isMismatched &&
      !authStatus.isSignedOut &&
      (options?.enabled ?? true),
    placeholderData: undefined,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      );
    },
    queryKey: dreamCurationStatusQueryKey(tenantId, authEpoch),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 60_000,
  });
}

export function usePersonalIdeas(
  tenantId: string,
  status: IdeaStatusFilter = "all",
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const authStatus = usePulseAuthStatus();
  const authEpoch = authStatus.authEpoch;
  const { language } = useTranslation();
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      !authStatus.isMismatched &&
      !authStatus.isSignedOut &&
      (options?.enabled ?? true),
    placeholderData: (
      previousData: PersonalIdeaListResponse | undefined,
      previousQuery,
    ) =>
      previousQuery?.queryKey[2] === tenantId &&
      previousQuery?.queryKey[3] === authEpoch
        ? previousData
        : undefined,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await runEpochOrderedRead({
        authEpoch,
        domain: "ideas",
        fetchData: async (abortSignal) =>
          await teamHubData(
            runtime.client.api.GET(
              "/v0/tenants/{tenantId}/personal-pulse/ideas",
              {
                params: {
                  path: { tenantId },
                  query: {
                    locale: language,
                    status,
                  },
                },
                signal: abortSignal,
              },
            ),
          ),
        queryClient,
        runtime,
        signal,
        tenantId,
      });
    },
    queryKey: personalIdeasQueryKey(tenantId, status, language, authEpoch),
    staleTime: 15_000,
  });
}

export function useCreatePersonalIdea(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalIdea,
    components["schemas"]["CreatePersonalIdeaRequest"]
  >(tenantId, async (body, ownership, runtime) => {
    const res = await teamHubData(
      runtime.client.api.POST("/v0/tenants/{tenantId}/personal-pulse/ideas", {
        body,
        params: { path: { tenantId } },
      }),
    );
    await commitDomainMutation(queryClient, runtime, ownership, [
      "ideas",
      "moments",
    ]);
    return res;
  });
}

export function useDistillPersonalIdeas(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    DistillPersonalIdeasResponse,
    { forceRefresh?: boolean; locale?: string } | undefined
  >(tenantId, async (input, ownership, runtime) => {
    const res = await teamHubData(
      runtime.client.api.POST(
        "/v0/tenants/{tenantId}/personal-pulse/ideas/distill",
        {
          body: {
            force_refresh: Boolean(input?.forceRefresh),
            locale: input?.locale ?? getLanguage(),
          },
          params: { path: { tenantId } },
        },
      ),
    );
    await commitDomainMutation(queryClient, runtime, ownership, [
      "ideas",
      "moments",
    ]);
    return res;
  });
}

export function useUpdatePersonalIdea(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalIdea,
    {
      ideaId: string;
      body: components["schemas"]["UpdatePersonalIdeaRequest"];
    }
  >(tenantId, async (input, ownership, runtime) => {
    const res = await teamHubData(
      runtime.client.api.PATCH(
        "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
        {
          body: input.body,
          params: { path: { ideaId: input.ideaId, tenantId } },
        },
      ),
    );
    await commitDomainMutation(queryClient, runtime, ownership, [
      "ideas",
      "moments",
    ]);
    return res;
  });
}

export function useDeletePersonalIdea(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<void, string>(
    tenantId,
    async (ideaId, ownership, runtime) => {
      await teamHubDone(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
          {
            params: { path: { ideaId, tenantId } },
          },
        ),
      );
      await commitDomainMutation(queryClient, runtime, ownership, [
        "ideas",
        "moments",
      ]);
    },
  );
}

export function usePromoteIdeaToGoal(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PromotePersonalIdeaResponse,
    {
      ideaId: string;
      body?: components["schemas"]["PromotePersonalIdeaRequest"];
    }
  >(tenantId, async (input, ownership, runtime) => {
    const res = await teamHubData(
      runtime.client.api.POST(
        "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}/promote",
        {
          body: {
            ...input.body,
            locale: input.body?.locale ?? getLanguage(),
          },
          params: { path: { ideaId: input.ideaId, tenantId } },
        },
      ),
    );
    await commitDomainMutation(
      queryClient,
      runtime,
      ownership,
      ["ideas", "goals", "moments"],
      {
        afterCancel: () => {
          if (res?.goal) {
            patchCachedGoalLists(queryClient, tenantId, ownership.authEpoch, {
              goal: res.goal,
              kind: "upsert",
            });
          }
        },
      },
    );
    return res;
  });
}

export function usePersonalGoals(
  tenantId: string,
  status: GoalStatusFilter = "all",
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const authStatus = usePulseAuthStatus();
  const authEpoch = authStatus.authEpoch;
  const { language } = useTranslation();
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      !authStatus.isMismatched &&
      !authStatus.isSignedOut &&
      (options?.enabled ?? true),
    placeholderData: (
      previousData: PersonalGoalListResponse | undefined,
      previousQuery,
    ) =>
      previousQuery?.queryKey[2] === tenantId &&
      previousQuery?.queryKey[3] === authEpoch
        ? previousData
        : undefined,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await runEpochOrderedRead({
        authEpoch,
        domain: "goals",
        fetchData: async (abortSignal) =>
          await teamHubData(
            runtime.client.api.GET(
              "/v0/tenants/{tenantId}/personal-pulse/goals",
              {
                params: {
                  path: { tenantId },
                  query: {
                    locale: language,
                    status,
                  },
                },
                signal: abortSignal,
              },
            ),
          ),
        queryClient,
        runtime,
        signal,
        tenantId,
      });
    },
    queryKey: personalGoalsQueryKey(tenantId, status, language, authEpoch),
    staleTime: 15_000,
  });
}

export function useRefreshPersonalGoals(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalGoalListResponse,
    { status?: GoalStatusFilter; locale?: string } | undefined,
    PulseRefreshExtra
  >(
    tenantId,
    async (input, ownership, runtime, extra) => {
      const status = input?.status ?? "all";
      const locale = input?.locale ?? getLanguage();
      const response = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/personal-pulse/goals", {
          params: {
            path: { tenantId },
            query: {
              locale,
              refresh: true,
              status,
            },
          },
        }),
      );
      if (
        isRefreshWriteStillValid(
          queryClient,
          runtime,
          "goals",
          ownership,
          extra,
        )
      ) {
        await queryClient.cancelQueries({
          queryKey: ["personal-pulse", "goals", tenantId, ownership.authEpoch],
        });
        if (
          isRefreshWriteStillValid(
            queryClient,
            runtime,
            "goals",
            ownership,
            extra,
          )
        ) {
          queryClient.setQueryData(
            personalGoalsQueryKey(
              tenantId,
              status,
              locale,
              ownership.authEpoch,
            ),
            response,
          );
        }
      }
      return response;
    },
    {
      captureExtra: (ownership, client) => {
        const coord = getCoordinator(client);
        return {
          mutationEpoch: readMutationEpoch(
            coord,
            ownership.authEpoch,
            tenantId,
            "goals",
          ),
          refreshSeq: bumpRefreshSeq(
            coord,
            ownership.authEpoch,
            tenantId,
            "goals",
          ),
        };
      },
    },
  );
}

export function useCreatePersonalGoal(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalGoal,
    components["schemas"]["CreatePersonalGoalRequest"]
  >(tenantId, async (body, ownership, runtime) => {
    const res = await teamHubData(
      runtime.client.api.POST("/v0/tenants/{tenantId}/personal-pulse/goals", {
        body,
        params: { path: { tenantId } },
      }),
    );
    await commitDomainMutation(
      queryClient,
      runtime,
      ownership,
      ["goals", "moments"],
      {
        afterCancel: () => {
          patchCachedGoalLists(queryClient, tenantId, ownership.authEpoch, {
            goal: res,
            kind: "upsert",
          });
        },
      },
    );
    return res;
  });
}

export function useUpdatePersonalGoal(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalGoal,
    {
      goalId: string;
      body: components["schemas"]["UpdatePersonalGoalRequest"];
    }
  >(tenantId, async (input, ownership, runtime) => {
    const res = await teamHubData(
      runtime.client.api.PATCH(
        "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
        {
          body: input.body,
          params: { path: { goalId: input.goalId, tenantId } },
        },
      ),
    );
    await commitDomainMutation(
      queryClient,
      runtime,
      ownership,
      ["goals", "moments"],
      {
        afterCancel: () => {
          patchCachedGoalLists(queryClient, tenantId, ownership.authEpoch, {
            goal: res,
            kind: "upsert",
          });
        },
      },
    );
    return res;
  });
}

export function useDeletePersonalGoal(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<void, string>(
    tenantId,
    async (goalId, ownership, runtime) => {
      await teamHubDone(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
          {
            params: { path: { goalId, tenantId } },
          },
        ),
      );
      await commitDomainMutation(
        queryClient,
        runtime,
        ownership,
        ["goals", "moments"],
        {
          afterCancel: () => {
            patchCachedGoalLists(queryClient, tenantId, ownership.authEpoch, {
              goalId,
              kind: "delete",
            });
          },
        },
      );
    },
  );
}

/**
 * Posts a structured prompt directly into the signed-in Human's Another Me room.
 * Used both for "Have assistant do it" on Ideas/Moments and coaching on Goals.
 */
export function useSendToAnotherMe(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<{ roomId: string }, string>(
    tenantId,
    async (text, ownership, runtime) => {
      const anotherMe = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
          params: { path: { tenantId } },
        }),
      );
      if (!isAuthOwnershipValid(queryClient, runtime, ownership)) {
        throw new PulseAuthOwnershipError();
      }
      if (!anotherMe.room_id) {
        throw new Error("Another Me room unavailable");
      }
      const content = createTeamHubMessageContent({
        files: [],
        mentions: [],
        text,
      });
      await teamHubData(
        runtime.client.api.POST("/v0/rooms/{roomId}/messages", {
          body: content,
          params: {
            header: idempotencyHeader(createTeamHubIdempotencyKey()),
            path: { roomId: anotherMe.room_id },
          },
        }),
      );
      if (!isAuthOwnershipValid(queryClient, runtime, ownership)) {
        throw new PulseAuthOwnershipError();
      }
      return { roomId: anotherMe.room_id };
    },
  );
}

/**
 * Atomically creates a TeamHub Work Item bound to a Goal (and optionally a
 * checkpoint) via work_items.goal_id, assigns Another Me when available, and
 * embeds active Goal guardrails in one server transaction.
 */
export function useSpawnGoalWorkItem(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    {
      readonly goal: SpawnPersonalGoalWorkItemResponse["goal"];
      readonly workItem: SpawnPersonalGoalWorkItemResponse["work_item"];
    },
    {
      goalId: string;
      goalTitle?: string;
      title: string;
      description?: string;
      checkpointId?: string;
      priority?: SpawnPersonalGoalWorkItemRequest["priority"];
      assignAnotherMe?: boolean;
    }
  >(tenantId, async (input, ownership, runtime) => {
    const response = await teamHubData(
      runtime.client.api.POST(
        "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}/spawn-work-item",
        {
          body: {
            assign_another_me: input.assignAnotherMe ?? true,
            checkpoint_id: input.checkpointId,
            description: input.description,
            locale: getLanguage(),
            priority: input.priority ?? "medium",
            title: input.title,
          },
          params: { path: { goalId: input.goalId, tenantId } },
        },
      ),
    );
    await commitDomainMutation(
      queryClient,
      runtime,
      ownership,
      ["goals", "moments"],
      {
        afterCancel: () => {
          if (response?.goal) {
            patchCachedGoalLists(queryClient, tenantId, ownership.authEpoch, {
              goal: response.goal,
              kind: "upsert",
            });
          }
        },
        extraInvalidationKeys: [["teamhub", tenantId, "work-items"]],
      },
    );
    return { goal: response.goal, workItem: response.work_item };
  });
}
