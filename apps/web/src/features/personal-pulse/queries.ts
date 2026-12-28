import {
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

const QUERY_ENTITY_ANCHOR_MAX_CODE_POINTS = 120;
const QUERY_ENTITY_ANCHORS_MAX = 12;
const QUERY_MOMENT_RULE_TEXT_MAX_CODE_POINTS = 280;
const QUERY_MOMENT_SUBJECT_TITLE_MAX_CODE_POINTS = 160;
const QUERY_MOMENT_TOPIC_SIGNATURE_MAX_CODE_POINTS = 128;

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

interface PulseClientCoordinator {
  authEpoch: number;
  hasAuthenticatedSignal: boolean;
  lastClient: TeamHubClient | null;
  lastKnownAccountId: string | undefined;
  lastKnownSessionId: string | undefined;
  listeners: Set<() => void>;
  mountedUsers: number;
  mutationEpochs: Map<string, number>;
  refreshSeqs: Map<string, number>;
  seenSignOutGeneration: number;
  sentinelToken: number | null;
  teardownActiveHooks: (() => void) | null;
}

interface PulseWriteGuard {
  readonly authEpoch: number;
  readonly mutationEpoch: number;
  readonly refreshSeq: number;
  readonly sentinelToken: number;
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
      hasAuthenticatedSignal: false,
      lastClient: null,
      lastKnownAccountId: undefined,
      lastKnownSessionId: undefined,
      listeners: new Set(),
      mountedUsers: 0,
      mutationEpochs: new Map(),
      refreshSeqs: new Map(),
      seenSignOutGeneration: globalSignOutGeneration,
      sentinelToken: null,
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

function readAuthSnapshot(queryClient: QueryClient): {
  readonly accountId: string | null | undefined;
  readonly sessionId: string | null | undefined;
} {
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
  const accountId =
    session === null || identity === null
      ? null
      : typeof session?.account_id === "string"
        ? session.account_id
        : typeof session?.identity?.account?.id === "string"
          ? session.identity.account.id
          : typeof identity?.account?.id === "string"
            ? identity.account.id
            : undefined;
  return { accountId, sessionId };
}

function advanceEpoch(coord: PulseClientCoordinator, clearKnownAuth: boolean) {
  coord.authEpoch += 1;
  coord.mutationEpochs.clear();
  coord.refreshSeqs.clear();
  coord.sentinelToken = null;
  if (clearKnownAuth) {
    coord.hasAuthenticatedSignal = false;
    coord.lastKnownAccountId = undefined;
    coord.lastKnownSessionId = undefined;
  }
}

function notifyListeners(coord: PulseClientCoordinator) {
  for (const listener of [...coord.listeners]) {
    listener();
  }
}

/**
 * Synchronously reconciles the per-QueryClient authEpoch without side effects
 * on TanStack Query caches (safe to call from render / getSnapshot).
 *
 * Anti-regression rules:
 * - `undefined` (unloaded or 300s GC eviction) preserves `lastKnownSessionId`
 *   and `lastKnownAccountId` on the SAME `authEpoch`.
 * - Initial `undefined -> s1` hydration records `lastKnown*` on the SAME `authEpoch`.
 * - Explicit `null` sign-out, `queryClient.clear()`, `clearTeamHubQueries()`,
 *   `beginTeamHubSignOut()`, real session/account ID changes, or runtime client
 *   swaps advance `authEpoch`.
 */
function reconcileAuthEpoch(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  options: {
    readonly notify: boolean;
    readonly trackRuntimeClient?: boolean;
  },
): number {
  const coord = getCoordinator(queryClient);
  const prevEpoch = coord.authEpoch;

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

  const { accountId, sessionId } = readAuthSnapshot(queryClient);

  if (sessionId === null || accountId === null) {
    if (
      coord.hasAuthenticatedSignal ||
      coord.lastKnownSessionId !== undefined ||
      coord.lastKnownAccountId !== undefined
    ) {
      advanceEpoch(coord, true);
    }
  } else {
    const sessionChanged =
      coord.lastKnownSessionId !== undefined &&
      sessionId !== undefined &&
      sessionId !== coord.lastKnownSessionId;
    const accountChanged =
      coord.lastKnownAccountId !== undefined &&
      accountId !== undefined &&
      accountId !== coord.lastKnownAccountId;

    if (sessionChanged || accountChanged) {
      advanceEpoch(coord, false);
      coord.lastKnownSessionId = sessionId;
      coord.lastKnownAccountId = accountId;
      coord.hasAuthenticatedSignal =
        sessionId !== undefined || accountId !== undefined;
    } else {
      if (sessionId !== undefined) {
        coord.lastKnownSessionId = sessionId;
        coord.hasAuthenticatedSignal = true;
      }
      if (accountId !== undefined) {
        coord.lastKnownAccountId = accountId;
        coord.hasAuthenticatedSignal = true;
      }
    }
  }

  if (options.notify && coord.authEpoch !== prevEpoch) {
    notifyListeners(coord);
  }
  return coord.authEpoch;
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

function bumpMutationEpoch(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  tenantId: string,
  domain: PulseDomain,
): { readonly authEpoch: number; readonly sentinelToken: number } {
  const authEpoch = reconcileAuthEpoch(queryClient, runtime, { notify: false });
  const coord = getCoordinator(queryClient);
  const sentinelToken = ensureSentinelInstalled(queryClient, coord);
  const key = domainScopeKey(authEpoch, tenantId, domain);
  coord.mutationEpochs.set(key, (coord.mutationEpochs.get(key) ?? 0) + 1);
  return { authEpoch, sentinelToken };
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

function captureRefreshWriteGuard(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  tenantId: string,
  domain: PulseDomain,
): PulseWriteGuard {
  const authEpoch = reconcileAuthEpoch(queryClient, runtime, { notify: false });
  const coord = getCoordinator(queryClient);
  const sentinelToken = ensureSentinelInstalled(queryClient, coord);
  const mutationEpoch = readMutationEpoch(coord, authEpoch, tenantId, domain);
  const refreshSeq = bumpRefreshSeq(coord, authEpoch, tenantId, domain);
  return { authEpoch, mutationEpoch, refreshSeq, sentinelToken };
}

function isRefreshWriteStillValid(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  tenantId: string,
  domain: PulseDomain,
  guard: PulseWriteGuard,
): boolean {
  const liveEpoch = reconcileAuthEpoch(queryClient, runtime, { notify: false });
  const coord = getCoordinator(queryClient);
  if (
    runtime?.client &&
    coord.lastClient &&
    runtime.client !== coord.lastClient
  ) {
    return false;
  }
  if (liveEpoch !== guard.authEpoch) return false;
  if (coord.sentinelToken !== guard.sentinelToken) return false;
  if (
    readMutationEpoch(coord, liveEpoch, tenantId, domain) !==
    guard.mutationEpoch
  ) {
    return false;
  }
  const currentSeq =
    coord.refreshSeqs.get(domainScopeKey(liveEpoch, tenantId, domain)) ?? 0;
  return currentSeq === guard.refreshSeq;
}

function isMutationAuthStillValid(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
  origin: { readonly authEpoch: number; readonly sentinelToken: number },
): boolean {
  const liveEpoch = reconcileAuthEpoch(queryClient, runtime, { notify: false });
  const coord = getCoordinator(queryClient);
  if (
    runtime?.client &&
    coord.lastClient &&
    runtime.client !== coord.lastClient
  ) {
    return false;
  }
  return (
    liveEpoch === origin.authEpoch &&
    coord.sentinelToken === origin.sentinelToken
  );
}

export function getPulseAuthEpoch(
  queryClient: QueryClient,
  runtime: TeamHubRuntime | null,
): number {
  const liveEpoch = reconcileAuthEpoch(queryClient, runtime, { notify: false });
  const coord = getCoordinator(queryClient);
  if (
    runtime?.client &&
    coord.lastClient &&
    runtime.client !== coord.lastClient
  ) {
    return -1;
  }
  return liveEpoch;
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
      reconcileAuthEpoch(queryClient, getRuntime(), { notify: true });
    });
    const unsubIdentity = identityObserver.subscribe(() => {
      reconcileAuthEpoch(queryClient, getRuntime(), { notify: true });
    });
    const unsubCache = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      if (
        event.type === "removed" &&
        queryKeyMatches(key, PULSE_SENTINEL_QUERY_KEY)
      ) {
        reconcileAuthEpoch(queryClient, getRuntime(), { notify: true });
        ensureSentinelInstalled(queryClient, coord);
        return;
      }
      if (
        (event.type === "updated" || event.type === "added") &&
        (queryKeyMatches(key, teamHubSessionQueryKey) ||
          queryKeyMatches(key, teamHubIdentityQueryKey))
      ) {
        reconcileAuthEpoch(queryClient, getRuntime(), { notify: true });
      }
    });
    const onSignOut = () => {
      reconcileAuthEpoch(queryClient, getRuntime(), { notify: true });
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

export function usePulseAuthEpoch(): number {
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
      reconcileAuthEpoch(queryClient, runtime, {
        notify: false,
        trackRuntimeClient: true,
      }),
    [queryClient, runtime],
  );

  return useSyncExternalStore(subscribe, getSnapshot, () => 1);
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
  const authEpoch = usePulseAuthEpoch();
  const { language } = useTranslation();
  const effectiveDay = day ?? dayKey(new Date());
  const pollGeneration = options?.pollGeneration ?? 0;
  const pollScope = `${authEpoch}:${tenantId}:${effectiveDay}:${language}:${pollGeneration}`;
  const pollTrackerRef = useRef<{ scope: string; startedAt: number | null }>({
    scope: "",
    startedAt: null,
  });
  const [timedOutScope, setTimedOutScope] = useState<string | null>(null);

  const query = useQuery({
    enabled: Boolean(runtime && tenantId),
    placeholderData: (
      previousData: PersonalMomentsEdition | undefined,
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
      const coord = getCoordinator(queryClient);
      ensureSentinelInstalled(queryClient, coord);
      bumpRefreshSeq(coord, authEpoch, tenantId, "moments");
      return await teamHubData(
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
            signal,
          },
        ),
      );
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
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      category?: MomentsCategoryFilter;
      day?: string;
      includeHidden?: boolean;
      locale?: string;
    }): Promise<PersonalMomentsEdition> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const guard = captureRefreshWriteGuard(
        queryClient,
        runtime,
        tenantId,
        "moments",
      );
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "moments", tenantId, guard.authEpoch],
      });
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
          tenantId,
          "moments",
          guard,
        )
      ) {
        queryClient.setQueryData(
          momentsEditionQueryKey(
            tenantId,
            category,
            input.day,
            includeHidden,
            locale,
            guard.authEpoch,
          ),
          edition,
        );
      }
      return edition;
    },
  });
}

export function useMarkMomentsSeen(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<MarkPersonalMomentsSeenResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(
        queryClient,
        runtime,
        tenantId,
        "moments",
      );
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
      });
      const res = await teamHubData(
        runtime.client.api.POST(
          "/v0/tenants/{tenantId}/personal-pulse/moments/seen",
          {
            params: { path: { tenantId } },
          },
        ),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "moments");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
      return res;
    },
  });
}

export function useRecordMomentFeedback(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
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
    }): Promise<PersonalMomentFeedbackResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(
        queryClient,
        runtime,
        tenantId,
        "moments",
      );
      const topicSignature = input.topicSignature
        ? truncateQueryCodePoints(
            input.topicSignature,
            QUERY_MOMENT_TOPIC_SIGNATURE_MAX_CODE_POINTS,
          )
        : "";
      const seenAnchors = new Set<string>();
      const entityAnchors: string[] = [];
      for (const entry of input.entityAnchors ?? []) {
        const truncated = truncateQueryCodePoints(
          entry,
          QUERY_ENTITY_ANCHOR_MAX_CODE_POINTS,
        );
        if (!truncated) continue;
        const lower = truncated.toLowerCase();
        if (seenAnchors.has(lower)) continue;
        seenAnchors.add(lower);
        entityAnchors.push(truncated);
        if (entityAnchors.length >= QUERY_ENTITY_ANCHORS_MAX) break;
      }
      const subjectTitle = input.subjectTitle
        ? truncateQueryCodePoints(
            input.subjectTitle,
            QUERY_MOMENT_SUBJECT_TITLE_MAX_CODE_POINTS,
          ) || undefined
        : undefined;
      const ruleText = input.ruleText
        ? truncateQueryCodePoints(
            input.ruleText,
            QUERY_MOMENT_RULE_TEXT_MAX_CODE_POINTS,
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
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "moments");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: personalPulseCurationQueryKey(tenantId, origin.authEpoch),
        });
        void queryClient.invalidateQueries({
          queryKey: dreamCurationStatusQueryKey(tenantId, origin.authEpoch),
        });
        void queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "proactive-rules"],
        });
        void queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "pocket-notes"],
        });
      }
      return res;
    },
  });
}

export function usePersonalPulseCuration(
  tenantId: string,
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const authEpoch = usePulseAuthEpoch();
  return useQuery({
    enabled: Boolean(runtime && tenantId) && (options?.enabled ?? true),
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      return await teamHubData(
        runtime.client.api.GET(
          "/v0/tenants/{tenantId}/personal-pulse/curation",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      );
    },
    queryKey: personalPulseCurationQueryKey(tenantId, authEpoch),
    staleTime: 30_000,
  });
}

export function useUpdatePersonalPulseCuration(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: UpdatePersonalPulseCurationRequest,
    ): Promise<PersonalPulseCuration> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(
        queryClient,
        runtime,
        tenantId,
        "curation",
      );
      const data = await teamHubData(
        runtime.client.api.PUT(
          "/v0/tenants/{tenantId}/personal-pulse/curation",
          {
            body,
            params: { path: { tenantId } },
          },
        ),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "moments");
        queryClient.setQueryData(
          personalPulseCurationQueryKey(tenantId, origin.authEpoch),
          data,
        );
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: dreamCurationStatusQueryKey(tenantId, origin.authEpoch),
        });
      }
      return data;
    },
  });
}

export function useDreamCurationStatus(
  tenantId: string,
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const authEpoch = usePulseAuthEpoch();
  return useQuery({
    enabled: Boolean(runtime && tenantId) && (options?.enabled ?? true),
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
  const authEpoch = usePulseAuthEpoch();
  const { language } = useTranslation();
  return useQuery({
    enabled: Boolean(runtime && tenantId) && (options?.enabled ?? true),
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
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/personal-pulse/ideas", {
          params: {
            path: { tenantId },
            query: {
              locale: language,
              status,
            },
          },
          signal,
        }),
      );
    },
    queryKey: personalIdeasQueryKey(tenantId, status, language, authEpoch),
    staleTime: 15_000,
  });
}

export function useCreatePersonalIdea(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: components["schemas"]["CreatePersonalIdeaRequest"],
    ): Promise<PersonalIdea> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
      const res = await teamHubData(
        runtime.client.api.POST("/v0/tenants/{tenantId}/personal-pulse/ideas", {
          body,
          params: { path: { tenantId } },
        }),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "ideas", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
      return res;
    },
  });
}

export function useDistillPersonalIdeas(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input?: {
      forceRefresh?: boolean;
      locale?: string;
    }): Promise<DistillPersonalIdeasResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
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
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "ideas", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
      return res;
    },
  });
}

export function useUpdatePersonalIdea(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      ideaId: string;
      body: components["schemas"]["UpdatePersonalIdeaRequest"];
    }): Promise<PersonalIdea> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
      const res = await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
          {
            body: input.body,
            params: { path: { ideaId: input.ideaId, tenantId } },
          },
        ),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "ideas", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
      return res;
    },
  });
}

export function useDeletePersonalIdea(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ideaId: string) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "ideas", tenantId, origin.authEpoch],
      });
      await teamHubDone(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/personal-pulse/ideas/{ideaId}",
          {
            params: { path: { ideaId, tenantId } },
          },
        ),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "ideas", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
    },
  });
}

export function usePromoteIdeaToGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      ideaId: string;
      body?: components["schemas"]["PromotePersonalIdeaRequest"];
    }): Promise<PromotePersonalIdeaResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
      bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
      });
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
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
        bumpMutationEpoch(queryClient, runtime, tenantId, "ideas");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "ideas", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
      return res;
    },
  });
}

export function usePersonalGoals(
  tenantId: string,
  status: GoalStatusFilter = "all",
  options?: { readonly enabled?: boolean },
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const authEpoch = usePulseAuthEpoch();
  const { language } = useTranslation();
  return useQuery({
    enabled: Boolean(runtime && tenantId) && (options?.enabled ?? true),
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
      const coord = getCoordinator(queryClient);
      ensureSentinelInstalled(queryClient, coord);
      bumpRefreshSeq(coord, authEpoch, tenantId, "goals");
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/personal-pulse/goals", {
          params: {
            path: { tenantId },
            query: {
              locale: language,
              status,
            },
          },
          signal,
        }),
      );
    },
    queryKey: personalGoalsQueryKey(tenantId, status, language, authEpoch),
    staleTime: 15_000,
  });
}

export function useRefreshPersonalGoals(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input?: {
      status?: GoalStatusFilter;
      locale?: string;
    }): Promise<PersonalGoalListResponse> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const guard = captureRefreshWriteGuard(
        queryClient,
        runtime,
        tenantId,
        "goals",
      );
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "goals", tenantId, guard.authEpoch],
      });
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
        isRefreshWriteStillValid(queryClient, runtime, tenantId, "goals", guard)
      ) {
        queryClient.setQueryData(
          personalGoalsQueryKey(tenantId, status, locale, guard.authEpoch),
          response,
        );
      }
      return response;
    },
  });
}

export function useCreatePersonalGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (
      body: components["schemas"]["CreatePersonalGoalRequest"],
    ): Promise<PersonalGoal> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
      });
      const res = await teamHubData(
        runtime.client.api.POST("/v0/tenants/{tenantId}/personal-pulse/goals", {
          body,
          params: { path: { tenantId } },
        }),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
      return res;
    },
  });
}

export function useUpdatePersonalGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      goalId: string;
      body: components["schemas"]["UpdatePersonalGoalRequest"];
    }): Promise<PersonalGoal> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
      });
      const res = await teamHubData(
        runtime.client.api.PATCH(
          "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
          {
            body: input.body,
            params: { path: { goalId: input.goalId, tenantId } },
          },
        ),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
      return res;
    },
  });
}

export function useDeletePersonalGoal(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (goalId: string) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
      });
      await teamHubDone(
        runtime.client.api.DELETE(
          "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
          {
            params: { path: { goalId, tenantId } },
          },
        ),
      );
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
      }
    },
  });
}

/**
 * Posts a structured prompt directly into the signed-in Human's Another Me room.
 * Used both for "Have assistant do it" on Ideas/Moments and coaching on Goals.
 */
export function useSendToAnotherMe(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (text: string): Promise<{ roomId: string }> => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const originEpoch = reconcileAuthEpoch(queryClient, runtime, {
        notify: false,
      });
      const coord = getCoordinator(queryClient);
      const originSentinel = ensureSentinelInstalled(queryClient, coord);
      const anotherMe = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/another-me", {
          params: { path: { tenantId } },
        }),
      );
      if (
        !isMutationAuthStillValid(queryClient, runtime, {
          authEpoch: originEpoch,
          sentinelToken: originSentinel,
        })
      ) {
        throw new Error("Session changed");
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
      return { roomId: anotherMe.room_id };
    },
  });
}

/**
 * Atomically creates a TeamHub Work Item bound to a Goal (and optionally a
 * checkpoint) via work_items.goal_id, assigns Another Me when available, and
 * embeds active Goal guardrails in one server transaction.
 */
export function useSpawnGoalWorkItem(tenantId: string) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      goalId: string;
      goalTitle?: string;
      title: string;
      description?: string;
      checkpointId?: string;
      priority?: SpawnPersonalGoalWorkItemRequest["priority"];
      assignAnotherMe?: boolean;
    }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime unavailable");
      }
      const origin = bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
      await queryClient.cancelQueries({
        queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
      });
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
      if (isMutationAuthStillValid(queryClient, runtime, origin)) {
        bumpMutationEpoch(queryClient, runtime, tenantId, "goals");
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "goals", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["personal-pulse", "moments", tenantId, origin.authEpoch],
        });
        void queryClient.invalidateQueries({
          queryKey: ["teamhub", tenantId, "work-items"],
        });
      }
      return { goal: response.goal, workItem: response.work_item };
    },
  });
}
