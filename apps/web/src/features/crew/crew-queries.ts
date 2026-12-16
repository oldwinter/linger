import { replaceEqualDeep, type QueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";

import {
  anotherMeQueryKey,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  crewOverviewQueryKey,
  crewQueryRootKey,
} from "./crew-diagnosis-freshness";
import {
  fetchCrewOverviewForQuery,
  mergeFreshCrewOverviewForScope,
} from "./crew-diagnosis-store";
import {
  crewScopeKey,
  type CrewOverview,
  type CrewSuggestion,
} from "./crew-model";
import {
  createTeamHubCrewAdapter,
  type CrewApiAdapter,
} from "./crew-transport";

export { crewOverviewQueryKey, crewQueryRootKey };

export interface CrewScopeToken {
  readonly channel?: string;
  readonly channelSeq?: number;
  readonly scopeKey: string;
  readonly token: number;
}

/**
 * Tracks the active scope, mount lifetime, and per-channel action sequence
 * inside a layout effect (never mutating refs during render) so late-settling
 * async responses are dropped on same-scope superseded actions, account/tenant
 * switches, rapid A->B->A bounces, and component close/unmount.
 */
export function useActiveCrewScope(scopeKey: string) {
  const activeRef = useRef<{
    channelSeq: Record<string, number>;
    mounted: boolean;
    scopeKey: string;
    token: number;
  }>({ channelSeq: {}, mounted: true, scopeKey, token: 0 });

  useLayoutEffect(() => {
    const nextToken = activeRef.current.token + 1;
    activeRef.current = {
      channelSeq: {},
      mounted: true,
      scopeKey,
      token: nextToken,
    };
    return () => {
      activeRef.current = {
        channelSeq: {},
        mounted: false,
        scopeKey: "",
        token: nextToken,
      };
    };
  }, [scopeKey]);

  const captureScope = useCallback((): CrewScopeToken => {
    const current = activeRef.current;
    return { scopeKey: current.scopeKey, token: current.token };
  }, []);

  const startScopedAction = useCallback(
    (channel: string, invalidates: readonly string[] = []): CrewScopeToken => {
      const current = activeRef.current;
      const nextSeq = (current.channelSeq[channel] ?? 0) + 1;
      current.channelSeq[channel] = nextSeq;
      for (const other of invalidates) {
        current.channelSeq[other] = (current.channelSeq[other] ?? 0) + 1;
      }
      return {
        channel,
        channelSeq: nextSeq,
        scopeKey: current.scopeKey,
        token: current.token,
      };
    },
    [],
  );

  const readScopedAction = useCallback((channel: string): CrewScopeToken => {
    const current = activeRef.current;
    return {
      channel,
      channelSeq: current.channelSeq[channel] ?? 0,
      scopeKey: current.scopeKey,
      token: current.token,
    };
  }, []);

  const isScopeCurrent = useCallback(
    (captured: CrewScopeToken | undefined): captured is CrewScopeToken => {
      if (!captured) return false;
      const current = activeRef.current;
      if (
        !current.mounted ||
        current.scopeKey !== captured.scopeKey ||
        current.token !== captured.token
      ) {
        return false;
      }
      if (captured.channel !== undefined) {
        return current.channelSeq[captured.channel] === captured.channelSeq;
      }
      return true;
    },
    [],
  );

  return { captureScope, isScopeCurrent, readScopedAction, startScopedAction };
}

export function useCrewAdapter(
  providedAdapter?: CrewApiAdapter,
): CrewApiAdapter {
  const { client } = useTeamHubRuntime();
  return useMemo(
    () => providedAdapter ?? createTeamHubCrewAdapter(client),
    [client, providedAdapter],
  );
}

function isCrewOverview(value: unknown): value is CrewOverview {
  return (
    typeof value === "object" &&
    value !== null &&
    "crew_state_version" in value &&
    typeof value.crew_state_version === "number" &&
    "recent_suggestions" in value &&
    Array.isArray(value.recent_suggestions)
  );
}

function parseIsoTimestampMs(value: string | undefined): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function hasNewerSuggestionInOverview(
  current: CrewOverview,
  target: CrewSuggestion,
): boolean {
  const targetMs = parseIsoTimestampMs(target.created_at);
  if (
    current.active_suggestion &&
    current.active_suggestion.id !== target.id &&
    parseIsoTimestampMs(current.active_suggestion.created_at) > targetMs
  ) {
    return true;
  }
  return current.recent_suggestions.some(
    (item) =>
      item.id !== target.id && parseIsoTimestampMs(item.created_at) > targetMs,
  );
}

function isPreferencesStrictlyNewer(
  current: CrewOverview["preferences"],
  incoming: CrewOverview["preferences"],
): boolean {
  const currentMs = parseIsoTimestampMs(current?.updated_at);
  const incomingMs = parseIsoTimestampMs(incoming?.updated_at);
  return (
    currentMs !== Number.NEGATIVE_INFINITY &&
    incomingMs !== Number.NEGATIVE_INFINITY &&
    currentMs > incomingMs
  );
}

function mergeRecentSuggestionInOrder(
  recent: readonly CrewSuggestion[],
  suggestion: CrewSuggestion,
  preserveOrderForStaleTarget: boolean,
): CrewSuggestion[] {
  const existingIndex = recent.findIndex((item) => item.id === suggestion.id);
  if (preserveOrderForStaleTarget) {
    if (existingIndex >= 0) {
      return recent.map((item, idx) =>
        idx === existingIndex ? { ...item, ...suggestion } : item,
      );
    }
    const targetMs = parseIsoTimestampMs(suggestion.created_at);
    const insertIndex = recent.findIndex(
      (item) => targetMs > parseIsoTimestampMs(item.created_at),
    );
    if (insertIndex === -1) {
      return [...recent, suggestion];
    }
    return [
      ...recent.slice(0, insertIndex),
      suggestion,
      ...recent.slice(insertIndex),
    ];
  }
  return [suggestion, ...recent.filter((item) => item.id !== suggestion.id)];
}

/**
 * Applies a suggestion action (`snooze` / `dismiss` / `reopen`) response to
 * the cached `CrewOverview` without clobbering a newer `active_suggestion`,
 * overwriting fresher `preferences`, or prepending a stale suggestion ahead of
 * newer `recent_suggestions` entries (P2-4).
 */
export function applySuggestionActionToOverviewCache(
  current: CrewOverview | undefined,
  input: {
    readonly action: "dismiss" | "reopen" | "snooze";
    readonly preferences: CrewOverview["preferences"];
    readonly suggestion: CrewSuggestion;
    readonly targetSuggestionId: string;
  },
): CrewOverview | undefined {
  if (!current) return current;
  const { action, preferences, suggestion, targetSuggestionId } = input;
  const matchesActive = current.active_suggestion?.id === targetSuggestionId;
  const newerInCache = hasNewerSuggestionInOverview(current, suggestion);
  const canAdoptReopened =
    action === "reopen" &&
    !newerInCache &&
    (matchesActive || current.active_suggestion === undefined);
  const isStaleTarget =
    action === "reopen"
      ? !matchesActive && !canAdoptReopened
      : !matchesActive || newerInCache;

  const nextPreferences =
    isStaleTarget ||
    isPreferencesStrictlyNewer(current.preferences, preferences)
      ? current.preferences
      : preferences;

  return {
    ...current,
    active_suggestion: matchesActive
      ? suggestion
      : canAdoptReopened
        ? suggestion
        : current.active_suggestion,
    preferences: nextPreferences,
    recent_suggestions: mergeRecentSuggestionInOrder(
      current.recent_suggestions,
      suggestion,
      isStaleTarget,
    ),
  };
}

export function crewOverviewQueryOptions(
  adapter: CrewApiAdapter,
  tenantId: string,
  accountId: string | undefined,
) {
  const scopeKey = crewScopeKey(accountId, tenantId);
  return {
    queryKey: crewOverviewQueryKey(tenantId, accountId),
    queryFn: ({
      client,
      signal,
    }: {
      readonly client: QueryClient;
      readonly signal: AbortSignal;
    }) =>
      fetchCrewOverviewForQuery({
        accountId,
        adapter,
        queryClient: client,
        signal,
        tenantId,
      }),
    refetchOnWindowFocus: true,
    retry: false,
    staleTime: 20_000,
    structuralSharing: (oldData: unknown, newData: unknown): unknown => {
      const merged =
        isCrewOverview(oldData) && isCrewOverview(newData)
          ? mergeFreshCrewOverviewForScope(scopeKey, oldData, newData)
          : newData;
      return replaceEqualDeep(oldData, merged);
    },
  };
}

export function crewRevisionReviewQueryKey(
  tenantId: string,
  accountId: string | undefined,
  revisionId: string,
) {
  return [
    ...crewQueryRootKey(tenantId, accountId),
    "revisions",
    revisionId,
    "review",
  ] as const;
}

export function crewRevisionReviewQueryOptions(
  adapter: CrewApiAdapter,
  tenantId: string,
  accountId: string | undefined,
  revisionId: string,
) {
  return {
    queryKey: crewRevisionReviewQueryKey(tenantId, accountId, revisionId),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      adapter.getRevisionReview(tenantId, revisionId, signal),
    staleTime: 0,
    retry: false,
  };
}

/**
 * Invalidates crew overview and workspace helper/room caches after apply,
 * undo, feedback, or preference mutations so both Another Me private chat and
 * My Helpers immediately share the authoritative persisted state.
 */
export async function invalidateCrewAndWorkspaceQueries(
  queryClient: QueryClient,
  tenantId: string,
  accountId: string | undefined,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: crewQueryRootKey(tenantId, accountId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantRoomsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: anotherMeQueryKey(tenantId),
    }),
  ]);
}
