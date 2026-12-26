import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { WikiServerSearchHit } from "./wiki-page-search";

/** Debounce interval before invoking backend hybrid semantic Wiki search. */
export const WIKI_HYBRID_SEARCH_DEBOUNCE_MS = 200;

/** Minimum trimmed query length before issuing a backend semantic request. */
export const WIKI_HYBRID_SEARCH_MIN_QUERY_LENGTH = 2;

export interface WikiHybridSearchState {
  hits: readonly WikiServerSearchHit[];
  loading: boolean;
  mode: "hybrid" | "lexical" | "local";
  reranked: boolean;
}

/**
 * Debounced server-side hybrid semantic Wiki search. Always degrades silently
 * to local-only mode on network or service errors so instant client filtering
 * remains uninterrupted.
 */
export function useWikiHybridSearch({
  collection,
  enabled = true,
  limit = 24,
  query,
  tenantId,
}: {
  collection?: string;
  enabled?: boolean;
  limit?: number;
  query: string;
  tenantId: string;
}): WikiHybridSearchState {
  const { client } = useTeamHubRuntime();
  const trimmed = query.trim();
  const [debounced, setDebounced] = useState("");

  useEffect(() => {
    if (!enabled || trimmed.length < WIKI_HYBRID_SEARCH_MIN_QUERY_LENGTH) {
      return;
    }
    const timer = window.setTimeout(() => {
      setDebounced(trimmed);
    }, WIKI_HYBRID_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [enabled, trimmed]);

  const activeQuery =
    enabled &&
    trimmed.length >= WIKI_HYBRID_SEARCH_MIN_QUERY_LENGTH &&
    debounced === trimmed
      ? debounced
      : "";
  const queryResult = useQuery({
    enabled: Boolean(activeQuery),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/personal-wiki/search", {
          params: {
            path: { tenantId },
            query: {
              q: activeQuery,
              ...(collection ? { collection } : {}),
              limit,
            },
          },
          signal,
        }),
      ),
    queryKey: [
      "teamhub",
      tenantId,
      "personal-wiki",
      "search",
      activeQuery,
      collection ?? "",
      limit,
    ],
    retry: false,
    staleTime: 30_000,
  });

  if (!enabled || trimmed.length < WIKI_HYBRID_SEARCH_MIN_QUERY_LENGTH) {
    return { hits: [], loading: false, mode: "local", reranked: false };
  }

  const waitingForDebounce = activeQuery !== trimmed;
  const loading = waitingForDebounce || queryResult.isFetching;
  if (queryResult.isError || !queryResult.data || waitingForDebounce) {
    return {
      hits: [],
      loading,
      mode: "local",
      reranked: false,
    };
  }

  return {
    hits: Array.isArray(queryResult.data.items) ? queryResult.data.items : [],
    loading: queryResult.isFetching,
    mode: queryResult.data.mode,
    reranked: Boolean(queryResult.data.reranked),
  };
}
