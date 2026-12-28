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

function truncateOpaqueQueryCodePoints(value: string, max: number): string {
  if (!value || max <= 0) return "";
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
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
  readonly awaitingPostClearPrincipal: boolean;
  readonly isMismatched: boolean;
  readonly isSignedOut: boolean;
  readonly resolvedAccountId: string | undefined;
}

const DEFAULT_AUTH_STATUS_SNAPSHOT: PulseAuthStatusSnapshot = {
  authEpoch: 1,
  awaitingPostClearPrincipal: false,
  isMismatched: false,
  isSignedOut: false,
  resolvedAccountId: undefined,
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
  readonly accountId: string;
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
  awaitingPostClearPrincipal: boolean;
  boundSentinelQuery: object | null;
  clearedAuthBarriers: WeakMap<object, number>;
  curationWriteSeqs: Map<string, number>;
  deletedGoalIds: Map<string, Set<string>>;
  goalItemMutationEpochs: Map<string, number>;
  hadUnownedRead: boolean;
  hasAuthenticatedSignal: boolean;
  installingSentinel: boolean;
  lastClient: TeamHubClient | null;
  lastCommittedCuration: Map<
    string,
    { readonly data: PersonalPulseCuration; readonly mutationEpoch: number }
  >;
  lastCommittedCurationWriteSeqs: Map<string, number>;
  lastKnownEffectiveAccountId: string | undefined;
  lastKnownIdentityAccountId: string | undefined;
  lastKnownSessionAccountId: string | undefined;
  lastKnownSessionId: string | undefined;
  lastObservedIdentityQuery: object | null;
  lastObservedIdentityUpdateCount: number;
  lastObservedSessionQuery: object | null;
  lastObservedSessionUpdateCount: number;
  listeners: Set<() => void>;
  liveEffectiveAccountId: string | undefined;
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
      awaitingPostClearPrincipal: false,
      boundSentinelQuery: null,
      clearedAuthBarriers: new WeakMap(),
      curationWriteSeqs: new Map(),
      deletedGoalIds: new Map(),
      goalItemMutationEpochs: new Map(),
      hadUnownedRead: false,
      hasAuthenticatedSignal: false,
      installingSentinel: false,
      lastClient: null,
      lastCommittedCuration: new Map(),
      lastCommittedCurationWriteSeqs: new Map(),
      lastKnownEffectiveAccountId: undefined,
      lastKnownIdentityAccountId: undefined,
      lastKnownSessionAccountId: undefined,
      lastKnownSessionId: undefined,
      lastObservedIdentityQuery: null,
      lastObservedIdentityUpdateCount: 0,
      lastObservedSessionQuery: null,
      lastObservedSessionUpdateCount: 0,
      listeners: new Set(),
      liveEffectiveAccountId: undefined,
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

function recordLiveClearBarrier(
  queryClient: QueryClient,
  coord: PulseClientCoordinator,
) {
  const cache = queryClient.getQueryCache();
  const sessionQuery = cache.find({
    exact: true,
    queryKey: teamHubSessionQueryKey,
  });
  if (sessionQuery) {
    coord.clearedAuthBarriers.set(
      sessionQuery,
      sessionQuery.state.dataUpdateCount,
    );
  }
  const identityQuery = cache.find({
    exact: true,
    queryKey: teamHubIdentityQueryKey,
  });
  if (identityQuery) {
    coord.clearedAuthBarriers.set(
      identityQuery,
      identityQuery.state.dataUpdateCount,
    );
  }
}

function recordObservedClearBarrier(coord: PulseClientCoordinator) {
  if (coord.lastObservedSessionQuery) {
    const prev =
      coord.clearedAuthBarriers.get(coord.lastObservedSessionQuery) ?? -1;
    coord.clearedAuthBarriers.set(
      coord.lastObservedSessionQuery,
      Math.max(prev, coord.lastObservedSessionUpdateCount),
    );
  }
  if (coord.lastObservedIdentityQuery) {
    const prev =
      coord.clearedAuthBarriers.get(coord.lastObservedIdentityQuery) ?? -1;
    coord.clearedAuthBarriers.set(
      coord.lastObservedIdentityQuery,
      Math.max(prev, coord.lastObservedIdentityUpdateCount),
    );
  }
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

function readAuthSnapshot(
  queryClient: QueryClient,
  coord: PulseClientCoordinator,
): AuthSourceSnapshot {
  const cache = queryClient.getQueryCache();
  const sessionQuery = cache.find({
    exact: true,
    queryKey: teamHubSessionQueryKey,
  });
  const identityQuery = cache.find({
    exact: true,
    queryKey: teamHubIdentityQueryKey,
  });

  const sessionBlockedAt = sessionQuery
    ? coord.clearedAuthBarriers.get(sessionQuery)
    : undefined;
  const sessionVisible =
    sessionQuery !== undefined &&
    (sessionBlockedAt === undefined ||
      sessionQuery.state.dataUpdateCount > sessionBlockedAt);

  const identityBlockedAt = identityQuery
    ? coord.clearedAuthBarriers.get(identityQuery)
    : undefined;
  const identityVisible =
    identityQuery !== undefined &&
    (identityBlockedAt === undefined ||
      identityQuery.state.dataUpdateCount > identityBlockedAt);

  if (sessionVisible && sessionQuery) {
    coord.lastObservedSessionQuery = sessionQuery;
    coord.lastObservedSessionUpdateCount = sessionQuery.state.dataUpdateCount;
  }
  if (identityVisible && identityQuery) {
    coord.lastObservedIdentityQuery = identityQuery;
    coord.lastObservedIdentityUpdateCount = identityQuery.state.dataUpdateCount;
  }

  const session = sessionVisible
    ? (sessionQuery.state.data as TeamHubSession | null | undefined)
    : undefined;
  const identity = identityVisible
    ? (identityQuery.state.data as TeamHubCurrentIdentity | null | undefined)
    : undefined;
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
  coord.goalItemMutationEpochs.clear();
  coord.lastCommittedCuration.clear();
  coord.curationWriteSeqs.clear();
  coord.lastCommittedCurationWriteSeqs.clear();
  coord.deletedGoalIds.clear();
  coord.hadUnownedRead = false;
  if (clearKnownAuth) {
    coord.authMismatched = false;
    coord.awaitingPostClearPrincipal = true;
    coord.hasAuthenticatedSignal = false;
    coord.lastKnownEffectiveAccountId = undefined;
    coord.lastKnownIdentityAccountId = undefined;
    coord.lastKnownSessionAccountId = undefined;
    coord.lastKnownSessionId = undefined;
    coord.liveEffectiveAccountId = undefined;
  }
}

function syncCoordinatorSnapshot(
  coord: PulseClientCoordinator,
): PulseAuthStatusSnapshot {
  const resolvedAccountId =
    coord.authMismatched ||
    coord.authSignedOut ||
    coord.awaitingPostClearPrincipal
      ? undefined
      : coord.liveEffectiveAccountId;
  if (
    coord.snapshot.authEpoch !== coord.authEpoch ||
    coord.snapshot.awaitingPostClearPrincipal !==
      coord.awaitingPostClearPrincipal ||
    coord.snapshot.isMismatched !== coord.authMismatched ||
    coord.snapshot.isSignedOut !== coord.authSignedOut ||
    coord.snapshot.resolvedAccountId !== resolvedAccountId
  ) {
    coord.snapshot = {
      authEpoch: coord.authEpoch,
      awaitingPostClearPrincipal: coord.awaitingPostClearPrincipal,
      isMismatched: coord.authMismatched,
      isSignedOut: coord.authSignedOut,
      resolvedAccountId,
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
    readonly forceClearBoundary?: boolean;
    readonly notify: boolean;
    readonly trackRuntimeClient?: boolean;
  },
): PulseAuthStatusSnapshot {
  const coord = getCoordinator(queryClient);
  const prevEpoch = coord.authEpoch;
  const prevAwaiting = coord.awaitingPostClearPrincipal;
  const prevMismatched = coord.authMismatched;
  const prevSignedOut = coord.authSignedOut;
  const prevResolvedAccountId = coord.snapshot.resolvedAccountId;

  if (options.forceClearBoundary) {
    advanceEpoch(coord, true);
  }

  if (coord.seenSignOutGeneration !== globalSignOutGeneration) {
    coord.seenSignOutGeneration = globalSignOutGeneration;
    recordObservedClearBarrier(coord);
    advanceEpoch(coord, true);
  }

  if (coord.sentinelToken !== null) {
    const existingSentinel = queryClient.getQueryCache().find({
      exact: true,
      queryKey: PULSE_SENTINEL_QUERY_KEY,
    });
    if (
      !existingSentinel ||
      existingSentinel !== coord.boundSentinelQuery ||
      existingSentinel.state.data !== coord.sentinelToken
    ) {
      // Only queryClient.clear() or explicit personal-pulse cache removal clears
      // our gcTime: Infinity sentinel (never 300s GC).
      coord.sentinelToken = null;
      coord.boundSentinelQuery = null;
      recordObservedClearBarrier(coord);
      advanceEpoch(coord, true);
    }
  }

  const nextClient = runtime?.client ?? null;
  if (options.trackRuntimeClient && nextClient !== null) {
    if (coord.lastClient !== null && coord.lastClient !== nextClient) {
      recordObservedClearBarrier(coord);
      advanceEpoch(coord, true);
    }
    coord.lastClient = nextClient;
  }

  const snap = readAuthSnapshot(queryClient, coord);
  coord.authSignedOut = snap.signedOut;
  const liveNonEmptyAccount =
    typeof snap.effectiveAccountId === "string" &&
    snap.effectiveAccountId.length > 0
      ? snap.effectiveAccountId
      : undefined;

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
    coord.liveEffectiveAccountId = undefined;
  } else if (snap.mismatched) {
    const mismatchChanged =
      !coord.authMismatched ||
      snap.sessionId !== coord.lastKnownSessionId ||
      snap.sessionAccountId !== coord.lastKnownSessionAccountId ||
      snap.identityAccountId !== coord.lastKnownIdentityAccountId;
    if (mismatchChanged) {
      advanceEpoch(coord, false);
      coord.authMismatched = true;
      coord.awaitingPostClearPrincipal = false;
      coord.hasAuthenticatedSignal = true;
      coord.lastKnownSessionId = snap.sessionId ?? undefined;
      coord.lastKnownSessionAccountId = snap.sessionAccountId ?? undefined;
      coord.lastKnownIdentityAccountId = snap.identityAccountId ?? undefined;
      coord.lastKnownEffectiveAccountId = undefined;
    }
    coord.liveEffectiveAccountId = undefined;
  } else if (coord.authMismatched) {
    // Preserve unresolved session/identity disagreement across eviction/rerender
    // until BOTH sources authoritatively reconcile to the same non-null account.
    const reconciled =
      typeof snap.sessionAccountId === "string" &&
      snap.sessionAccountId.length > 0 &&
      typeof snap.identityAccountId === "string" &&
      snap.identityAccountId.length > 0 &&
      snap.sessionAccountId === snap.identityAccountId;
    if (reconciled) {
      advanceEpoch(coord, false);
      coord.authMismatched = false;
      coord.awaitingPostClearPrincipal = false;
      coord.lastKnownSessionId = snap.sessionId ?? undefined;
      coord.lastKnownSessionAccountId = snap.sessionAccountId;
      coord.lastKnownIdentityAccountId = snap.identityAccountId;
      coord.lastKnownEffectiveAccountId = snap.sessionAccountId;
      coord.liveEffectiveAccountId = snap.sessionAccountId;
      coord.hasAuthenticatedSignal = true;
    } else {
      coord.liveEffectiveAccountId = undefined;
    }
  } else if (coord.awaitingPostClearPrincipal) {
    // After a cache clear or sign-out, wait until an authoritative non-empty
    // principal produced AFTER the clear boundary resolves, then bump authEpoch
    // so any unowned pre-hydration reads can never carry over.
    if (liveNonEmptyAccount !== undefined) {
      advanceEpoch(coord, false);
      coord.awaitingPostClearPrincipal = false;
      coord.authMismatched = false;
      coord.lastKnownSessionId = snap.sessionId ?? undefined;
      coord.lastKnownSessionAccountId = snap.sessionAccountId ?? undefined;
      coord.lastKnownIdentityAccountId = snap.identityAccountId ?? undefined;
      coord.lastKnownEffectiveAccountId = liveNonEmptyAccount;
      coord.liveEffectiveAccountId = liveNonEmptyAccount;
      coord.hasAuthenticatedSignal = true;
    } else {
      coord.liveEffectiveAccountId = undefined;
    }
  } else {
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
    const firstPrincipalAfterUnownedRead =
      coord.hadUnownedRead && liveNonEmptyAccount !== undefined;

    if (
      sessionIdChanged ||
      sessionAccountChanged ||
      identityAccountChanged ||
      effectiveAccountChanged ||
      firstPrincipalAfterUnownedRead
    ) {
      advanceEpoch(coord, false);
      coord.authMismatched = false;
      coord.lastKnownSessionId = snap.sessionId ?? undefined;
      coord.lastKnownSessionAccountId = snap.sessionAccountId ?? undefined;
      coord.lastKnownIdentityAccountId = snap.identityAccountId ?? undefined;
      coord.lastKnownEffectiveAccountId = liveNonEmptyAccount;
      coord.liveEffectiveAccountId = liveNonEmptyAccount;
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
      if (liveNonEmptyAccount !== undefined) {
        coord.lastKnownEffectiveAccountId = liveNonEmptyAccount;
        coord.hasAuthenticatedSignal = true;
      }
      coord.liveEffectiveAccountId = liveNonEmptyAccount;
    }
  }

  const nextSnapshot = syncCoordinatorSnapshot(coord);
  if (
    options.notify &&
    (coord.authEpoch !== prevEpoch ||
      coord.awaitingPostClearPrincipal !== prevAwaiting ||
      coord.authMismatched !== prevMismatched ||
      coord.authSignedOut !== prevSignedOut ||
      nextSnapshot.resolvedAccountId !== prevResolvedAccountId)
  ) {
    notifyListeners(coord);
  }
  return nextSnapshot;
}

function ensureSentinelInstalled(
  queryClient: QueryClient,
  coord: PulseClientCoordinator,
): number {
  const cache = queryClient.getQueryCache();
  const existingQuery = cache.find({
    exact: true,
    queryKey: PULSE_SENTINEL_QUERY_KEY,
  });
  if (
    coord.sentinelToken !== null &&
    existingQuery !== undefined &&
    existingQuery === coord.boundSentinelQuery &&
    existingQuery.state.data === coord.sentinelToken
  ) {
    return coord.sentinelToken;
  }
  coord.installingSentinel = true;
  try {
    queryClient.setQueryDefaults(PULSE_SENTINEL_QUERY_KEY, {
      gcTime: Infinity,
      staleTime: Infinity,
    });
    const token = ++nextSentinelTokenId;
    coord.sentinelToken = token;
    queryClient.setQueryData(PULSE_SENTINEL_QUERY_KEY, token);
    coord.boundSentinelQuery =
      cache.find({
        exact: true,
        queryKey: PULSE_SENTINEL_QUERY_KEY,
      }) ?? null;
    return token;
  } finally {
    coord.installingSentinel = false;
  }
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
  if (
    status.isMismatched ||
    status.isSignedOut ||
    status.awaitingPostClearPrincipal
  ) {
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
  expectedPrincipalScope?: string,
): boolean {
  const status = reconcileAuthStatus(queryClient, runtime, { notify: false });
  if (
    status.isMismatched ||
    status.isSignedOut ||
    status.awaitingPostClearPrincipal
  ) {
    return false;
  }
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
  if (expectedPrincipalScope !== undefined) {
    if (expectedPrincipalScope === "__unowned__") {
      if (status.resolvedAccountId !== undefined) return false;
    } else if (status.resolvedAccountId !== expectedPrincipalScope) {
      return false;
    }
  }
  return true;
}

function tenantScopeKey(authEpoch: number, tenantId: string): string {
  return `${authEpoch}\0${tenantId}`;
}

function goalItemScopeKey(
  authEpoch: number,
  tenantId: string,
  goalId: string,
): string {
  return `${authEpoch}\0${tenantId}\0${goalId}`;
}

function readGoalItemMutationEpoch(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): number {
  return (
    coord.goalItemMutationEpochs.get(
      goalItemScopeKey(authEpoch, tenantId, goalId),
    ) ?? 0
  );
}

function bumpGoalItemMutationEpoch(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): number {
  const key = goalItemScopeKey(authEpoch, tenantId, goalId);
  const next = (coord.goalItemMutationEpochs.get(key) ?? 0) + 1;
  coord.goalItemMutationEpochs.set(key, next);
  return next;
}

function markGoalDeletedInScope(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): void {
  const key = tenantScopeKey(authEpoch, tenantId);
  let set = coord.deletedGoalIds.get(key);
  if (!set) {
    set = new Set();
    coord.deletedGoalIds.set(key, set);
  }
  set.add(goalId);
}

function isGoalDeletedInScope(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
  goalId: string,
): boolean {
  return (
    coord.deletedGoalIds
      .get(tenantScopeKey(authEpoch, tenantId))
      ?.has(goalId) ?? false
  );
}

function nextCurationWriteSeq(
  coord: PulseClientCoordinator,
  authEpoch: number,
  tenantId: string,
): number {
  const key = tenantScopeKey(authEpoch, tenantId);
  const next = (coord.curationWriteSeqs.get(key) ?? 0) + 1;
  coord.curationWriteSeqs.set(key, next);
  return next;
}

function captureAuthOwnership(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  tenantId: string,
  expectedAuthEpoch: number,
): PulseAuthOwnership | null {
  if (!runtime || !tenantId) return null;
  const status = reconcileAuthStatus(queryClient, runtime, { notify: false });
  if (
    status.isMismatched ||
    status.isSignedOut ||
    status.awaitingPostClearPrincipal
  ) {
    return null;
  }
  if (status.authEpoch !== expectedAuthEpoch) return null;
  const coord = getCoordinator(queryClient);
  if (coord.lastClient !== null && coord.lastClient !== runtime.client) {
    return null;
  }
  const snap = readAuthSnapshot(queryClient, coord);
  if (snap.signedOut || snap.mismatched) return null;
  // Strictly require a currently live, agreed-upon non-empty originating
  // principal (NEVER fall back to historical lastKnownEffectiveAccountId).
  const accountId = snap.effectiveAccountId;
  if (typeof accountId !== "string" || accountId.length === 0) {
    return null;
  }
  const sentinelToken = ensureSentinelInstalled(queryClient, coord);
  return {
    accountId,
    authEpoch: status.authEpoch,
    client: runtime.client,
    sentinelToken,
    sessionId: typeof snap.sessionId === "string" ? snap.sessionId : undefined,
    tenantId,
  };
}

function isAuthOwnershipValid(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  ownership: PulseAuthOwnership | null,
): boolean {
  if (!ownership || !runtime || !ownership.accountId) return false;
  if (runtime.client !== ownership.client) return false;
  const status = reconcileAuthStatus(queryClient, runtime, { notify: false });
  if (
    status.isMismatched ||
    status.isSignedOut ||
    status.awaitingPostClearPrincipal
  ) {
    return false;
  }
  if (status.authEpoch !== ownership.authEpoch) return false;
  const coord = getCoordinator(queryClient);
  if (coord.sentinelToken !== ownership.sentinelToken) return false;
  if (coord.lastClient !== null && coord.lastClient !== ownership.client) {
    return false;
  }
  const snap = readAuthSnapshot(queryClient, coord);
  if (snap.signedOut || snap.mismatched) return false;
  // Strictly require a currently live, agreed-upon non-empty principal matching
  // ownership.accountId (NEVER authorize from historical lastKnown* state).
  const liveAccountId = snap.effectiveAccountId;
  if (
    typeof liveAccountId !== "string" ||
    liveAccountId.length === 0 ||
    liveAccountId !== ownership.accountId
  ) {
    return false;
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
  readonly principalScope: string;
  readonly queryClient: QueryClient;
  readonly runtime: TeamHubRuntime;
  readonly signal: AbortSignal;
  readonly tenantId: string;
}): Promise<T> {
  const coord = getCoordinator(options.queryClient);
  const startSentinel = ensureSentinelInstalled(options.queryClient, coord);
  if (options.principalScope === "__unowned__") {
    coord.hadUnownedRead = true;
  }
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
        options.principalScope,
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
        options.principalScope,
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
  principalScope: string,
  change:
    | {
        readonly goalId: string;
        readonly kind: "delete";
        readonly previousStatus?: PersonalGoalStatus;
      }
    | { readonly goal: PersonalGoal; readonly kind: "upsert" },
): void {
  const allEntries = queryClient.getQueriesData<PersonalGoalListResponse>({
    queryKey: ["personal-pulse", "goals", tenantId, authEpoch],
  });
  const entries = allEntries.filter(([queryKey]) => {
    const meta = queryKey[4] as
      | { readonly principalScope?: string }
      | undefined;
    return (meta?.principalScope ?? "__unowned__") === principalScope;
  });
  const targetId = change.kind === "delete" ? change.goalId : change.goal.id;

  // Determine the most authoritative previous status (prefer explicit mutation
  // context; otherwise pick the freshest cached occurrence by non-invalidated +
  // highest dataUpdatedAt rather than Map insertion order).
  let authoritativePreviousStatus: PersonalGoalStatus | undefined =
    change.kind === "delete" ? change.previousStatus : undefined;
  if (authoritativePreviousStatus === undefined) {
    let bestFresh = -1;
    let bestUpdatedAt = -1;
    for (const [queryKey, cached] of entries) {
      if (!cached || !Array.isArray(cached.items)) continue;
      const found = cached.items.find(
        (item) =>
          Boolean(item) && typeof item === "object" && item.id === targetId,
      );
      if (!found) continue;
      const state =
        queryClient.getQueryState<PersonalGoalListResponse>(queryKey);
      const freshRank = state && !state.isInvalidated ? 1 : 0;
      const updatedAt = state?.dataUpdatedAt ?? 0;
      if (
        freshRank > bestFresh ||
        (freshRank === bestFresh && updatedAt >= bestUpdatedAt)
      ) {
        bestFresh = freshRank;
        bestUpdatedAt = updatedAt;
        authoritativePreviousStatus = found.status;
      }
    }
  }

  const nextStatus: PersonalGoalStatus | undefined =
    change.kind === "upsert" ? change.goal.status : undefined;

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
    const entryPrevItem = prevItems.find((item) => item.id === targetId);
    const entryPreviousStatus =
      entryPrevItem?.status ?? authoritativePreviousStatus;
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

    let nextSummary = cached.summary;
    if (cached.summary) {
      const hadPositiveSummary =
        (cached.summary.active ?? 0) > 0 || (cached.summary.achieved ?? 0) > 0;
      if (filterStatus === "all" && hadPositiveSummary) {
        nextSummary = {
          ...cached.summary,
          achieved: nextItems.filter((item) => item.status === "achieved")
            .length,
          active: nextItems.filter((item) => item.status === "active").length,
        };
      } else if (hadPositiveSummary && entryPreviousStatus !== nextStatus) {
        let activeCount = cached.summary.active ?? 0;
        let achievedCount = cached.summary.achieved ?? 0;
        if (entryPreviousStatus === "active") {
          activeCount = Math.max(0, activeCount - 1);
        } else if (entryPreviousStatus === "achieved") {
          achievedCount = Math.max(0, achievedCount - 1);
        }
        if (nextStatus === "active") {
          activeCount += 1;
        } else if (nextStatus === "achieved") {
          achievedCount += 1;
        }
        nextSummary = {
          ...cached.summary,
          achieved: achievedCount,
          active: activeCount,
        };
      }
    }

    queryClient.setQueryData<PersonalGoalListResponse>(queryKey, {
      ...cached,
      items: nextItems,
      summary: nextSummary,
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
    // while Personal Pulse views are mounted, and automatically rebind when an
    // auth query is removed and recreated in the QueryCache.
    let rebinding = false;
    let sessionObserver: QueryObserver<TeamHubSession | null> | null = null;
    let unsubSession: (() => void) | null = null;
    let boundSessionQuery: object | null = null;
    let identityObserver: QueryObserver<TeamHubCurrentIdentity | null> | null =
      null;
    let unsubIdentity: (() => void) | null = null;
    let boundIdentityQuery: object | null = null;

    const detachSessionObserver = () => {
      if (unsubSession) {
        const unsub = unsubSession;
        unsubSession = null;
        unsub();
      }
      if (sessionObserver) {
        sessionObserver.destroy();
        sessionObserver = null;
      }
      boundSessionQuery = null;
    };

    const detachIdentityObserver = () => {
      if (unsubIdentity) {
        const unsub = unsubIdentity;
        unsubIdentity = null;
        unsub();
      }
      if (identityObserver) {
        identityObserver.destroy();
        identityObserver = null;
      }
      boundIdentityQuery = null;
    };

    const bindSessionObserver = () => {
      if (rebinding) return;
      const liveQuery =
        queryClient
          .getQueryCache()
          .find({ exact: true, queryKey: teamHubSessionQueryKey }) ?? null;
      if (
        liveQuery !== null &&
        sessionObserver !== null &&
        boundSessionQuery === liveQuery
      ) {
        return;
      }
      rebinding = true;
      try {
        detachSessionObserver();
        sessionObserver = new QueryObserver<TeamHubSession | null>(
          queryClient,
          { enabled: false, queryKey: teamHubSessionQueryKey },
        );
        unsubSession = sessionObserver.subscribe(() => {
          reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
        });
        boundSessionQuery =
          queryClient
            .getQueryCache()
            .find({ exact: true, queryKey: teamHubSessionQueryKey }) ?? null;
      } finally {
        rebinding = false;
      }
    };

    const bindIdentityObserver = () => {
      if (rebinding) return;
      const liveQuery =
        queryClient
          .getQueryCache()
          .find({ exact: true, queryKey: teamHubIdentityQueryKey }) ?? null;
      if (
        liveQuery !== null &&
        identityObserver !== null &&
        boundIdentityQuery === liveQuery
      ) {
        return;
      }
      rebinding = true;
      try {
        detachIdentityObserver();
        identityObserver = new QueryObserver<TeamHubCurrentIdentity | null>(
          queryClient,
          { enabled: false, queryKey: teamHubIdentityQueryKey },
        );
        unsubIdentity = identityObserver.subscribe(() => {
          reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
        });
        boundIdentityQuery =
          queryClient
            .getQueryCache()
            .find({ exact: true, queryKey: teamHubIdentityQueryKey }) ?? null;
      } finally {
        rebinding = false;
      }
    };

    bindSessionObserver();
    bindIdentityObserver();

    const unsubCache = queryClient.getQueryCache().subscribe((event) => {
      if (rebinding || coord.installingSentinel) return;
      const key = event.query.queryKey;
      if (
        event.type === "removed" &&
        queryKeyMatches(key, PULSE_SENTINEL_QUERY_KEY)
      ) {
        if (event.query !== coord.boundSentinelQuery) {
          return;
        }
        recordLiveClearBarrier(queryClient, coord);
        coord.sentinelToken = null;
        coord.boundSentinelQuery = null;
        reconcileAuthStatus(queryClient, getRuntime(), {
          forceClearBoundary: true,
          notify: true,
        });
        if (coord.mountedUsers > 0) {
          ensureSentinelInstalled(queryClient, coord);
        }
        return;
      }
      if (queryKeyMatches(key, teamHubSessionQueryKey)) {
        if (event.type === "removed") {
          if (event.query === boundSessionQuery) {
            detachSessionObserver();
          }
          reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
          return;
        }
        if (event.type === "added" || event.type === "updated") {
          if (boundSessionQuery !== event.query) {
            bindSessionObserver();
          }
          reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
        }
        return;
      }
      if (queryKeyMatches(key, teamHubIdentityQueryKey)) {
        if (event.type === "removed") {
          if (event.query === boundIdentityQuery) {
            detachIdentityObserver();
          }
          reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
          return;
        }
        if (event.type === "added" || event.type === "updated") {
          if (boundIdentityQuery !== event.query) {
            bindIdentityObserver();
          }
          reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
        }
      }
    });
    const onSignOut = () => {
      recordLiveClearBarrier(queryClient, coord);
      reconcileAuthStatus(queryClient, getRuntime(), { notify: true });
      if (coord.mountedUsers > 0) {
        ensureSentinelInstalled(queryClient, coord);
      }
    };
    activeSignOutNotifiers.add(onSignOut);

    coord.teardownActiveHooks = () => {
      activeSignOutNotifiers.delete(onSignOut);
      unsubCache();
      detachSessionObserver();
      detachIdentityObserver();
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
      input: TInput,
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
      ? captureExtra(ownership, queryClient, input)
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
  principalScope = "__unowned__",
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
      principalScope,
    },
  ] as const;
}

export function personalIdeasQueryKey(
  tenantId: string,
  status: IdeaStatusFilter = "all",
  locale?: string,
  authEpoch = 1,
  principalScope = "__unowned__",
) {
  return [
    "personal-pulse",
    "ideas",
    tenantId,
    authEpoch,
    { ...(locale ? { locale } : {}), principalScope, status },
  ] as const;
}

export function personalGoalsQueryKey(
  tenantId: string,
  status: GoalStatusFilter = "all",
  locale?: string,
  authEpoch = 1,
  principalScope = "__unowned__",
) {
  return [
    "personal-pulse",
    "goals",
    tenantId,
    authEpoch,
    { ...(locale ? { locale } : {}), principalScope, status },
  ] as const;
}

export function personalPulseCurationQueryKey(
  tenantId: string,
  authEpoch = 1,
  principalScope?: string,
) {
  return principalScope
    ? ([
        "personal-pulse",
        "curation",
        tenantId,
        authEpoch,
        principalScope,
      ] as const)
    : (["personal-pulse", "curation", tenantId, authEpoch] as const);
}

export function dreamCurationStatusQueryKey(
  tenantId: string,
  authEpoch = 1,
  principalScope?: string,
) {
  return principalScope
    ? ([
        "personal-pulse",
        "dream-curation-status",
        tenantId,
        authEpoch,
        principalScope,
      ] as const)
    : ([
        "personal-pulse",
        "dream-curation-status",
        tenantId,
        authEpoch,
      ] as const);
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
  const resolvedAccountId = authStatus.resolvedAccountId;
  const principalScope = resolvedAccountId ?? "__unowned__";
  const hasLivePrincipal =
    typeof resolvedAccountId === "string" &&
    resolvedAccountId.length > 0 &&
    !authStatus.isMismatched &&
    !authStatus.isSignedOut &&
    !authStatus.awaitingPostClearPrincipal;
  const { language } = useTranslation();
  const effectiveDay = day ?? dayKey(new Date());
  const expectedDayKey = day ?? "today";
  const pollGeneration = options?.pollGeneration ?? 0;
  const pollScope = `${authEpoch}:${principalScope}:${tenantId}:${effectiveDay}:${language}:${pollGeneration}`;
  const pollTrackerRef = useRef<{ scope: string; startedAt: number | null }>({
    scope: "",
    startedAt: null,
  });
  const [timedOutScope, setTimedOutScope] = useState<string | null>(null);

  const query = useQuery({
    enabled: Boolean(runtime && tenantId) && hasLivePrincipal,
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
        | { readonly day?: string; readonly principalScope?: string }
        | undefined;
      return prevMeta?.day === expectedDayKey &&
        prevMeta?.principalScope === principalScope
        ? previousData
        : undefined;
    },
    queryFn: async ({ signal }) => {
      if (!runtime || !resolvedAccountId) {
        throw new PulseAuthOwnershipError();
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
        principalScope: resolvedAccountId,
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
      principalScope,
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
      if (!isAuthOwnershipValid(queryClient, runtime, ownership)) {
        throw new PulseAuthOwnershipError();
      }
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
              ownership.accountId,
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
      ? truncateOpaqueQueryCodePoints(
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
  const resolvedAccountId = authStatus.resolvedAccountId;
  const hasLivePrincipal =
    typeof resolvedAccountId === "string" &&
    resolvedAccountId.length > 0 &&
    !authStatus.isMismatched &&
    !authStatus.isSignedOut &&
    !authStatus.awaitingPostClearPrincipal;
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      hasLivePrincipal &&
      (options?.enabled ?? true),
    queryFn: async ({ signal }) => {
      if (!runtime || !resolvedAccountId) {
        throw new PulseAuthOwnershipError();
      }
      const coord = getCoordinator(queryClient);
      const startSentinel = ensureSentinelInstalled(queryClient, coord);
      if (
        !isPulseAuthValidForEpoch(
          queryClient,
          runtime,
          authEpoch,
          startSentinel,
          resolvedAccountId,
        )
      ) {
        throw new PulseAuthOwnershipError();
      }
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
          resolvedAccountId,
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
    queryKey: personalPulseCurationQueryKey(
      tenantId,
      authEpoch,
      resolvedAccountId ?? "__unowned__",
    ),
    staleTime: 30_000,
  });
}

export function useUpdatePersonalPulseCuration(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    PersonalPulseCuration,
    UpdatePersonalPulseCurationRequest,
    { readonly writeSeq: number }
  >(
    tenantId,
    async (body, ownership, runtime, extra) => {
      const data = await teamHubData(
        runtime.client.api.PUT(
          "/v0/tenants/{tenantId}/personal-pulse/curation",
          {
            body,
            params: { path: { tenantId } },
          },
        ),
      );
      if (!isAuthOwnershipValid(queryClient, runtime, ownership)) {
        throw new PulseAuthOwnershipError();
      }
      const coord = getCoordinator(queryClient);
      const scopeKey = tenantScopeKey(ownership.authEpoch, tenantId);
      const lastCommittedWriteSeq =
        coord.lastCommittedCurationWriteSeqs.get(scopeKey) ?? 0;
      if (extra.writeSeq < lastCommittedWriteSeq) {
        return data;
      }
      coord.lastCommittedCurationWriteSeqs.set(scopeKey, extra.writeSeq);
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
      if (!isAuthOwnershipValid(queryClient, runtime, ownership)) {
        throw new PulseAuthOwnershipError();
      }
      if (
        extra.writeSeq >=
        (coord.lastCommittedCurationWriteSeqs.get(scopeKey) ?? 0)
      ) {
        queryClient.setQueryData(
          personalPulseCurationQueryKey(
            tenantId,
            ownership.authEpoch,
            ownership.accountId,
          ),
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
      return data;
    },
    {
      captureExtra: (ownership, client) => ({
        writeSeq: nextCurationWriteSeq(
          getCoordinator(client),
          ownership.authEpoch,
          tenantId,
        ),
      }),
    },
  );
}

export function useDreamCurationStatus(
  tenantId: string,
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const authStatus = usePulseAuthStatus();
  const authEpoch = authStatus.authEpoch;
  const resolvedAccountId = authStatus.resolvedAccountId;
  const hasLivePrincipal =
    typeof resolvedAccountId === "string" &&
    resolvedAccountId.length > 0 &&
    !authStatus.isMismatched &&
    !authStatus.isSignedOut &&
    !authStatus.awaitingPostClearPrincipal;
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      hasLivePrincipal &&
      (options?.enabled ?? true),
    placeholderData: undefined,
    queryFn: async ({ signal }) => {
      if (!runtime || !resolvedAccountId) {
        throw new PulseAuthOwnershipError();
      }
      const coord = getCoordinator(queryClient);
      const startSentinel = ensureSentinelInstalled(queryClient, coord);
      if (
        !isPulseAuthValidForEpoch(
          queryClient,
          runtime,
          authEpoch,
          startSentinel,
          resolvedAccountId,
        )
      ) {
        throw new PulseAuthOwnershipError();
      }
      const data = await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-pulse/dream-curation-status",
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
          resolvedAccountId,
        )
      ) {
        throw new PulseAuthOwnershipError();
      }
      return data;
    },
    queryKey: dreamCurationStatusQueryKey(
      tenantId,
      authEpoch,
      resolvedAccountId ?? "__unowned__",
    ),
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
  const resolvedAccountId = authStatus.resolvedAccountId;
  const principalScope = resolvedAccountId ?? "__unowned__";
  const hasLivePrincipal =
    typeof resolvedAccountId === "string" &&
    resolvedAccountId.length > 0 &&
    !authStatus.isMismatched &&
    !authStatus.isSignedOut &&
    !authStatus.awaitingPostClearPrincipal;
  const { language } = useTranslation();
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      hasLivePrincipal &&
      (options?.enabled ?? true),
    placeholderData: (
      previousData: PersonalIdeaListResponse | undefined,
      previousQuery,
    ) => {
      const prevMeta = previousQuery?.queryKey[4] as
        | { readonly principalScope?: string }
        | undefined;
      return previousQuery?.queryKey[2] === tenantId &&
        previousQuery?.queryKey[3] === authEpoch &&
        prevMeta?.principalScope === principalScope
        ? previousData
        : undefined;
    },
    queryFn: async ({ signal }) => {
      if (!runtime || !resolvedAccountId) {
        throw new PulseAuthOwnershipError();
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
        principalScope: resolvedAccountId,
        queryClient,
        runtime,
        signal,
        tenantId,
      });
    },
    queryKey: personalIdeasQueryKey(
      tenantId,
      status,
      language,
      authEpoch,
      principalScope,
    ),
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
            patchCachedGoalLists(
              queryClient,
              tenantId,
              ownership.authEpoch,
              ownership.accountId,
              {
                goal: res.goal,
                kind: "upsert",
              },
            );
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
  const principalScope = authStatus.resolvedAccountId ?? "__unowned__";
  const { language } = useTranslation();
  return useQuery({
    enabled:
      Boolean(runtime && tenantId) &&
      !authStatus.isMismatched &&
      !authStatus.isSignedOut &&
      !authStatus.awaitingPostClearPrincipal &&
      (options?.enabled ?? true),
    placeholderData: (
      previousData: PersonalGoalListResponse | undefined,
      previousQuery,
    ) => {
      const prevMeta = previousQuery?.queryKey[4] as
        | { readonly principalScope?: string }
        | undefined;
      return previousQuery?.queryKey[2] === tenantId &&
        previousQuery?.queryKey[3] === authEpoch &&
        prevMeta?.principalScope === principalScope
        ? previousData
        : undefined;
    },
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
        principalScope,
        queryClient,
        runtime,
        signal,
        tenantId,
      });
    },
    queryKey: personalGoalsQueryKey(
      tenantId,
      status,
      language,
      authEpoch,
      principalScope,
    ),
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
      if (!isAuthOwnershipValid(queryClient, runtime, ownership)) {
        throw new PulseAuthOwnershipError();
      }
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
              ownership.accountId,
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
          patchCachedGoalLists(
            queryClient,
            tenantId,
            ownership.authEpoch,
            ownership.accountId,
            {
              goal: res,
              kind: "upsert",
            },
          );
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
          const coord = getCoordinator(queryClient);
          bumpGoalItemMutationEpoch(
            coord,
            ownership.authEpoch,
            tenantId,
            input.goalId,
          );
          if (
            !isGoalDeletedInScope(
              coord,
              ownership.authEpoch,
              tenantId,
              input.goalId,
            )
          ) {
            patchCachedGoalLists(
              queryClient,
              tenantId,
              ownership.authEpoch,
              ownership.accountId,
              {
                goal: res,
                kind: "upsert",
              },
            );
          }
        },
      },
    );
    return res;
  });
}

export function useDeletePersonalGoal(tenantId: string) {
  const queryClient = useQueryClient();
  return useAuthOwnedMutation<
    void,
    | string
    | {
        readonly goalId: string;
        readonly previousStatus?: PersonalGoalStatus;
      }
  >(tenantId, async (input, ownership, runtime) => {
    const goalId = typeof input === "string" ? input : input.goalId;
    const previousStatus =
      typeof input === "string" ? undefined : input.previousStatus;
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
          const coord = getCoordinator(queryClient);
          markGoalDeletedInScope(coord, ownership.authEpoch, tenantId, goalId);
          bumpGoalItemMutationEpoch(
            coord,
            ownership.authEpoch,
            tenantId,
            goalId,
          );
          patchCachedGoalLists(
            queryClient,
            tenantId,
            ownership.authEpoch,
            ownership.accountId,
            {
              goalId,
              kind: "delete",
              previousStatus,
            },
          );
        },
      },
    );
  });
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
      readonly goalDeleted?: boolean;
      readonly superseded?: boolean;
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
    },
    { readonly goalItemMutationEpoch: number }
  >(
    tenantId,
    async (input, ownership, runtime, extra) => {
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
      if (!isAuthOwnershipValid(queryClient, runtime, ownership)) {
        throw new PulseAuthOwnershipError();
      }
      const coord = getCoordinator(queryClient);
      const goalDeleted = isGoalDeletedInScope(
        coord,
        ownership.authEpoch,
        tenantId,
        input.goalId,
      );
      const goalSnapshotStale =
        goalDeleted ||
        readGoalItemMutationEpoch(
          coord,
          ownership.authEpoch,
          tenantId,
          input.goalId,
        ) !== extra.goalItemMutationEpoch;
      const committed = await commitDomainMutation(
        queryClient,
        runtime,
        ownership,
        ["goals", "moments"],
        {
          afterCancel: () => {
            if (
              !goalSnapshotStale &&
              response?.goal &&
              !isGoalDeletedInScope(
                coord,
                ownership.authEpoch,
                tenantId,
                input.goalId,
              )
            ) {
              bumpGoalItemMutationEpoch(
                coord,
                ownership.authEpoch,
                tenantId,
                input.goalId,
              );
              patchCachedGoalLists(
                queryClient,
                tenantId,
                ownership.authEpoch,
                ownership.accountId,
                {
                  goal: response.goal,
                  kind: "upsert",
                },
              );
            }
          },
          extraInvalidationKeys: [["teamhub", tenantId, "work-items"]],
        },
      );
      if (!committed) {
        throw new PulseAuthOwnershipError();
      }
      return {
        goal: response.goal,
        goalDeleted,
        superseded: goalDeleted,
        workItem: response.work_item,
      };
    },
    {
      captureExtra: (ownership, client, input) => ({
        goalItemMutationEpoch: readGoalItemMutationEpoch(
          getCoordinator(client),
          ownership.authEpoch,
          tenantId,
          input.goalId,
        ),
      }),
    },
  );
}
