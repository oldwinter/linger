import {
  type QueryClient,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubDocument,
  TeamHubWikiPageDisplayState,
  TeamHubWikiPageDisplayStatesResponse,
} from "@/features/teamhub/teamhub-types";
import type { WikiGraphData } from "@/features/memory/wiki-graph-model";
import { translate, type Translate } from "@/i18n/language";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";

import {
  clearAllWikiDisplayState,
  WIKI_DISPLAY_PREFIX,
} from "./wiki-display-storage";
import { wikiMessages as m } from "./wiki.messages";

export { clearAllWikiDisplayState };

/** The wording of each collection, by its route and data key. */
export const wikiCollections = {
  projects: {
    files: m.projectFiles,
    label: m.projects,
    noMatch: m.noProjectsMatch,
    noneGenerated: m.noGeneratedProjects,
    search: m.searchProjects,
  },
  topics: {
    files: m.topicFiles,
    label: m.topics,
    noMatch: m.noTopicsMatch,
    noneGenerated: m.noGeneratedTopics,
    search: m.searchTopics,
  },
  contacts: {
    files: m.peopleFiles,
    label: m.people,
    noMatch: m.noPeopleMatch,
    noneGenerated: m.noGeneratedPeople,
    search: m.searchPeople,
  },
  clients: {
    files: m.companyFiles,
    label: m.companies,
    noMatch: m.noCompaniesMatch,
    noneGenerated: m.noGeneratedCompanies,
    search: m.searchCompanies,
  },
  adrs: {
    files: m.adrFiles,
    label: m.adrs,
    noMatch: m.noAdrsMatch,
    noneGenerated: m.noGeneratedAdrs,
    search: m.searchAdrs,
  },
  runbooks: {
    files: m.runbookFiles,
    label: m.runbooks,
    noMatch: m.noRunbooksMatch,
    noneGenerated: m.noGeneratedRunbooks,
    search: m.searchRunbooks,
  },
  ideas: {
    files: m.ideaFiles,
    label: m.ideas,
    noMatch: m.noIdeasMatch,
    noneGenerated: m.noGeneratedIdeas,
    search: m.searchIdeas,
  },
} as const;
export type WikiCollection = keyof typeof wikiCollections;
export function isWikiCollection(value: string): value is WikiCollection {
  return typeof value === "string" && Object.hasOwn(wikiCollections, value);
}

export function formatWikiCollectionLabel(
  collection: string | null | undefined,
  t: Translate,
): string {
  if (typeof collection !== "string") return t(m.otherPages);
  const trimmed = collection.trim();
  if (!trimmed) return t(m.otherPages);
  const normalized = trimmed.toLowerCase();
  if (isWikiCollection(normalized)) {
    return t(wikiCollections[normalized].label);
  }
  if (normalized === "people") return t(wikiCollections.contacts.label);
  if (normalized === "companies") return t(wikiCollections.clients.label);
  return trimmed;
}
export function wikiPagePath(document: TeamHubDocument) {
  const pageKey = Array.isArray(document?.from)
    ? document.from.find((source) => source?.binding_kind === "wiki_page")
        ?.page_key
    : undefined;
  return (
    (typeof pageKey === "string" ? pageKey : undefined) ??
    (typeof document?.title === "string" ? document.title : "")
  );
}
export function wikiPageKey(path: string) {
  if (typeof path !== "string") return "";
  return path
    .trim()
    .replace(/^\/+/, "")
    .replace(/\.md$/i, "")
    .replace(/\/index$/i, "");
}
export function wikiCollection(
  document: TeamHubDocument,
): WikiCollection | null {
  const first = wikiPagePath(document).replace(/^\/+/, "").split("/")[0];
  return first && isWikiCollection(first) ? first : null;
}

export type WikiPageDisplayState = TeamHubWikiPageDisplayState;
export type WikiDisplayDecision = WikiPageDisplayState | "delete";
export type WikiDisplayDecisions = Record<string, WikiDisplayDecision>;

/** Reports whether a Wiki page is hidden or archived from default views. */
export function isWikiPageHidden(
  decisions: WikiDisplayDecisions,
  path: string,
): boolean {
  const state = decisions[wikiPageKey(path)];
  return state === "hidden" || state === "archived" || state === "delete";
}

export function wikiDisplayStatesQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "personal-wiki", "display-states"] as const;
}

export function wikiDisplayStatesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    enabled: Boolean(tenantId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/personal-wiki/display-states", {
          params: { path: { tenantId } },
        }),
      ),
    queryKey: wikiDisplayStatesQueryKey(tenantId),
    staleTime: 30_000,
  });
}

const WIKI_LINT_DISMISSED_STORAGE_KEY = `${WIKI_DISPLAY_PREFIX}lint-dismissed`;
const MAX_STORED_DISMISSED_WIKI_LINT_IDS = 500;

/** Reads persisted dismissed Nightly Wiki Lint warning IDs from browser storage. */
export function readDismissedWikiLintIds(): Set<string> {
  try {
    const raw = window.localStorage.getItem(WIKI_LINT_DISMISSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((entry): entry is string => typeof entry === "string"),
    );
  } catch {
    return new Set();
  }
}

/** Persists dismissed Nightly Wiki Lint warning IDs (removing the key when empty). */
export function writeDismissedWikiLintIds(ids: ReadonlySet<string>): void {
  try {
    const bounded = [...ids].slice(-MAX_STORED_DISMISSED_WIKI_LINT_IDS);
    if (bounded.length === 0) {
      window.localStorage.removeItem(WIKI_LINT_DISMISSED_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(
      WIKI_LINT_DISMISSED_STORAGE_KEY,
      JSON.stringify(bounded),
    );
  } catch {
    /* Ignore unavailable or full browser storage. */
  }
}

function readLegacyLocalDecisions(
  storageKey: string,
): Record<string, WikiPageDisplayState> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const migrated: Record<string, WikiPageDisplayState> = {};
    for (const [pageKey, choice] of Object.entries(value)) {
      const normalized = wikiPageKey(pageKey);
      if (!normalized) continue;
      if (choice === "keep") migrated[normalized] = "keep";
      else if (choice === "delete" || choice === "hidden")
        migrated[normalized] = "hidden";
      else if (choice === "archived") migrated[normalized] = "archived";
    }
    return migrated;
  } catch {
    return {};
  }
}

function removeLegacyLocalDecisions(storageKey: string) {
  try {
    window.localStorage.removeItem(storageKey);
  } catch {
    /* Ignore unavailable storage. */
  }
}

function decisionsFromResponse(
  data: TeamHubWikiPageDisplayStatesResponse | undefined,
): WikiDisplayDecisions {
  if (!Array.isArray(data?.states) || !data.states.length) return {};
  return Object.fromEntries(
    data.states
      .filter((entry) => entry && typeof entry.page_key === "string")
      .map((entry) => [wikiPageKey(entry.page_key), entry.state]),
  );
}

function applyOptimisticUpdates(
  current: TeamHubWikiPageDisplayStatesResponse | undefined,
  updates: ReadonlyArray<{
    page_key: string;
    state?: WikiPageDisplayState;
  }>,
): TeamHubWikiPageDisplayStatesResponse {
  const byKey = new Map(
    (Array.isArray(current?.states) ? current.states : [])
      .filter((entry) => entry && typeof entry.page_key === "string")
      .map((entry) => [wikiPageKey(entry.page_key), entry]),
  );
  const now = new Date().toISOString();
  for (const update of updates) {
    const key = wikiPageKey(update.page_key);
    if (!key) continue;
    if (update.state === undefined) {
      byKey.delete(key);
    } else {
      byKey.set(key, {
        page_key: key,
        state: update.state,
        updated_at: now,
      });
    }
  }
  return {
    states: [...byKey.values()].sort((left, right) =>
      left.page_key < right.page_key
        ? -1
        : left.page_key > right.page_key
          ? 1
          : 0,
    ),
  };
}

const inFlightByClient = new WeakMap<QueryClient, Map<string, number>>();
const inFlightKeysByClient = new WeakMap<
  QueryClient,
  Map<string, { decide: Map<string, number>; restore: Map<string, number> }>
>();
let globalWriteTokenSeq = 0;

function getClientInFlightKeys(queryClient: QueryClient, tenantId: string) {
  let byTenant = inFlightKeysByClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map();
    inFlightKeysByClient.set(queryClient, byTenant);
  }
  let entry = byTenant.get(tenantId);
  if (!entry) {
    entry = { decide: new Map(), restore: new Map() };
    byTenant.set(tenantId, entry);
  }
  return entry;
}

function adjustInFlight(
  queryClient: QueryClient,
  tenantId: string,
  delta: 1 | -1,
): number {
  let byTenant = inFlightByClient.get(queryClient);
  if (!byTenant) {
    byTenant = new Map();
    inFlightByClient.set(queryClient, byTenant);
  }
  const next = Math.max(0, (byTenant.get(tenantId) ?? 0) + delta);
  if (next === 0) byTenant.delete(tenantId);
  else byTenant.set(tenantId, next);
  return next;
}

const RUNTIME_ERROR_NAME_RE =
  /^(?:Type|Reference|Syntax|Range|URI|Eval|Aggregate)Error$/;

function sanitizeDisplayStateError(error: unknown): Error | null {
  if (!error) return null;
  const fallback = translate(m.updatePaused);
  if (error instanceof Error && RUNTIME_ERROR_NAME_RE.test(error.name)) {
    return new Error(fallback);
  }
  const message = error instanceof Error ? error.message.trim() : "";
  if (!message || hasUnsafeErrorDetail(message)) {
    return new Error(fallback);
  }
  return error instanceof Error ? error : new Error(message);
}

interface DisplayStateWriteInput {
  readonly kind?: "decide" | "restore";
  readonly tenantId?: string;
  readonly token?: number;
  readonly updates: ReadonlyArray<{
    page_key: string;
    state?: WikiPageDisplayState;
  }>;
}

export function useWikiDisplayState(
  tenantId: string,
  options?: { readonly singleFlight?: boolean },
) {
  const singleFlight = Boolean(options?.singleFlight);
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identity.data?.account?.id;
  const legacyKey = accountId
    ? `${WIKI_DISPLAY_PREFIX}${tenantId}:${accountId}`
    : undefined;
  const statesQuery = useQuery(wikiDisplayStatesQueryOptions(client, tenantId));

  const activeWriteTokenRef = useRef<number | null>(null);
  useEffect(() => {
    activeWriteTokenRef.current = null;
    return () => {
      activeWriteTokenRef.current = null;
    };
  }, [tenantId]);

  const releaseWriteLock = (variables: DisplayStateWriteInput) => {
    if (variables.token === undefined) return;
    if (activeWriteTokenRef.current === variables.token) {
      activeWriteTokenRef.current = null;
    }
    const clientKeys = getClientInFlightKeys(
      queryClient,
      variables.tenantId ?? tenantId,
    );
    const targetMap =
      variables.kind === "restore" ? clientKeys.restore : clientKeys.decide;
    for (const update of variables.updates) {
      if (targetMap.get(update.page_key) === variables.token) {
        targetMap.delete(update.page_key);
      }
    }
  };

  const mutation = useMutation({
    mutationFn: async ({ updates }: DisplayStateWriteInput) => {
      const response = await teamHubData(
        client.api.PUT("/v0/tenants/{tenantId}/personal-wiki/display-states", {
          body: { updates: [...updates] },
          params: { path: { tenantId } },
        }),
      );
      if (
        !response ||
        typeof response !== "object" ||
        Array.isArray(response) ||
        !Array.isArray(response.states)
      ) {
        throw new Error(translate(m.updatePaused));
      }
      return response;
    },
    onMutate: ({ updates }) => {
      adjustInFlight(queryClient, tenantId, 1);
      const queryKey = wikiDisplayStatesQueryKey(tenantId);
      const previous =
        queryClient.getQueryData<TeamHubWikiPageDisplayStatesResponse>(
          queryKey,
        );
      queryClient.setQueryData(
        queryKey,
        applyOptimisticUpdates(previous, updates),
      );
      void queryClient.cancelQueries({ queryKey });
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (
        adjustInFlight(queryClient, tenantId, -1) === 0 &&
        context?.previous !== undefined
      ) {
        queryClient.setQueryData(
          wikiDisplayStatesQueryKey(tenantId),
          context.previous,
        );
      }
    },
    onSuccess: (response) => {
      if (adjustInFlight(queryClient, tenantId, -1) === 0) {
        queryClient.setQueryData(wikiDisplayStatesQueryKey(tenantId), response);
      }
    },
    onSettled: (_data, _error, variables) => {
      releaseWriteLock(variables);
    },
  });

  // One-time migration from legacy browser localStorage to TeamHub persistence.
  const migratedKeys = useRef(new Set<string>());
  const { mutate } = mutation;
  useEffect(() => {
    if (!legacyKey || !statesQuery.isSuccess) return;
    if (migratedKeys.current.has(legacyKey)) return;
    migratedKeys.current.add(legacyKey);
    const legacy = readLegacyLocalDecisions(legacyKey);
    const existing = decisionsFromResponse(statesQuery.data);
    const pending = Object.entries(legacy)
      .filter(([key]) => !Object.hasOwn(existing, key))
      .map(([page_key, state]) => ({ page_key, state }));
    if (pending.length === 0) {
      removeLegacyLocalDecisions(legacyKey);
      return;
    }
    // oxlint-disable-next-line react-doctor/no-pass-data-to-parent, react-doctor/no-pass-live-state-to-parent -- One-time legacy localStorage migration runs through a TanStack mutation, not a parent callback.
    mutate(
      { updates: pending.slice(0, 200) },
      {
        onSuccess: () => removeLegacyLocalDecisions(legacyKey),
      },
    );
  }, [legacyKey, mutate, statesQuery.data, statesQuery.isSuccess]);

  const decisions = useMemo<WikiDisplayDecisions>(() => {
    if (statesQuery.data) return decisionsFromResponse(statesQuery.data);
    return legacyKey ? readLegacyLocalDecisions(legacyKey) : {};
  }, [legacyKey, statesQuery.data]);

  const sanitizedMutationError = useMemo(
    () => sanitizeDisplayStateError(mutation.error),
    [mutation.error],
  );
  const sanitizedError = useMemo(
    () =>
      sanitizedMutationError ?? sanitizeDisplayStateError(statesQuery.error),
    [sanitizedMutationError, statesQuery.error],
  );

  const readCurrentDecisions = (): WikiDisplayDecisions => {
    const cached =
      queryClient.getQueryData<TeamHubWikiPageDisplayStatesResponse>(
        wikiDisplayStatesQueryKey(tenantId),
      );
    if (cached) return decisionsFromResponse(cached);
    return legacyKey ? readLegacyLocalDecisions(legacyKey) : {};
  };

  function submitDisplayUpdates(
    kind: "decide" | "restore",
    updates: DisplayStateWriteInput["updates"],
  ) {
    if (
      singleFlight &&
      (activeWriteTokenRef.current !== null || mutation.isPending)
    ) {
      return;
    }
    const clientKeys = getClientInFlightKeys(queryClient, tenantId);
    const targetMap =
      kind === "restore" ? clientKeys.restore : clientKeys.decide;
    const eligible = updates.filter((u) => !targetMap.has(u.page_key));
    if (eligible.length === 0) return;
    const token = ++globalWriteTokenSeq;
    if (singleFlight) {
      activeWriteTokenRef.current = token;
    }
    for (const update of eligible) {
      targetMap.set(update.page_key, token);
    }
    const payload: DisplayStateWriteInput = {
      kind,
      tenantId,
      token,
      updates: eligible,
    };
    try {
      mutation.mutate(payload);
    } catch (error) {
      releaseWriteLock(payload);
      throw error;
    }
  }

  return {
    decisions,
    error: sanitizedError,
    mutationError: sanitizedMutationError,
    pending: mutation.isPending,
    ready: Boolean(accountId),
    resetError() {
      mutation.reset();
    },
    decide(path: string, choice: WikiDisplayDecision) {
      if (!accountId) return;
      const targetKey = wikiPageKey(path);
      if (!targetKey) return;
      const normalized: WikiPageDisplayState =
        choice === "delete" ? "hidden" : choice;
      if (readCurrentDecisions()[targetKey] === normalized) return;
      submitDisplayUpdates("decide", [
        { page_key: targetKey, state: normalized },
      ]);
    },
    restore(path: string) {
      if (!accountId) return;
      const targetKey = wikiPageKey(path);
      if (!targetKey || !isWikiPageHidden(readCurrentDecisions(), targetKey))
        return;
      submitDisplayUpdates("restore", [{ page_key: targetKey }]);
    },
    restoreMany(paths: readonly string[]) {
      if (!accountId || paths.length === 0) return;
      const current = readCurrentDecisions();
      const targets = [...new Set(paths.map(wikiPageKey))].filter(
        (targetKey) => targetKey && isWikiPageHidden(current, targetKey),
      );
      if (targets.length === 0) return;
      submitDisplayUpdates(
        "restore",
        targets.map((page_key) => ({ page_key })),
      );
    },
  };
}

export function filterWikiGraph(
  graph: WikiGraphData,
  decisions: WikiDisplayDecisions,
): WikiGraphData {
  const visible = (id: string) => !isWikiPageHidden(decisions, id);
  const rawNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const rawEdges = Array.isArray(graph?.edges) ? graph.edges : [];
  const nodes = rawNodes
    .filter((node) => node && typeof node.id === "string" && visible(node.id))
    .map((node) => ({
      ...node,
      links: Array.isArray(node.links)
        ? node.links.filter((link) => typeof link === "string" && visible(link))
        : [],
      backlinks: Array.isArray(node.backlinks)
        ? node.backlinks.filter(
            (link) => typeof link === "string" && visible(link),
          )
        : [],
    }));
  const ids = new Set(nodes.map((node) => node.id));
  return {
    ...graph,
    nodes,
    edges: rawEdges.filter(
      (edge) => edge && ids.has(edge.source) && ids.has(edge.target),
    ),
  };
}
