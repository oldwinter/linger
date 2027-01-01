import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubWebSearchBackend,
  TeamHubWebSearchKeyBackend,
  TeamHubWebSearchSearchBackend,
} from "@/features/teamhub/teamhub-types";
import { sanitizeCompanionPublicUrl } from "@/lib/garden-payload-guards";

/** Every web search query; a saved key or default refreshes all of them. */
export const webSearchQueryKey = ["teamhub", "web-search"] as const;

/** Prefix covering every tenant-scoped web search backends cache entry. */
export const webSearchBackendsQueryKeyPrefix = [
  ...webSearchQueryKey,
  "backends",
  "quota",
] as const;

export const WEB_SEARCH_DEFAULT_TENANT_KEY = "__default__";

export function normalizeWebSearchTenantKey(tenantId?: string): string {
  return tenantId && tenantId.trim().length > 0
    ? tenantId.trim()
    : WEB_SEARCH_DEFAULT_TENANT_KEY;
}

export function webSearchBackendsQueryKey(tenantId?: string) {
  return [
    ...webSearchBackendsQueryKeyPrefix,
    normalizeWebSearchTenantKey(tenantId),
  ] as const;
}

/**
 * Extracts the tenant cache segment from a `webSearchBackendsQueryKey` tuple,
 * returning `undefined` for unrelated query keys without brittle index lookups.
 */
export function tenantKeyFromWebSearchBackendsQueryKey(
  queryKey: readonly unknown[],
): string | undefined {
  if (
    queryKey.length !== webSearchBackendsQueryKeyPrefix.length + 1 ||
    !webSearchBackendsQueryKeyPrefix.every(
      (part, index) => queryKey[index] === part,
    )
  ) {
    return undefined;
  }
  const tenantPart = queryKey[webSearchBackendsQueryKeyPrefix.length];
  return typeof tenantPart === "string" ? tenantPart : undefined;
}

/**
 * The backend list with each provider's live quota, for Connectors and Settings.
 * Scoped by `tenantId` so multi-tenant local search preferences never leak across
 * workspaces while preserving the shared `webSearchQueryKey` invalidation prefix.
 */
export function webSearchBackendsQueryOptions(
  client: TeamHubClient,
  tenantId?: string,
) {
  const normalizedTenantId =
    tenantId && tenantId.trim().length > 0 ? tenantId.trim() : undefined;
  return queryOptions({
    queryKey: webSearchBackendsQueryKey(normalizedTenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/web-search/backends", {
          ...(normalizedTenantId
            ? { params: { query: { tenant_id: normalizedTenantId } } }
            : {}),
          signal,
        }),
      ),
    retry: false,
    staleTime: 30_000,
  });
}

/**
 * The same list without quota, which TeamHub answers without calling any
 * provider. The search key card shows only this static text.
 */
export function webSearchBackendInfoQueryOptions(client: TeamHubClient) {
  return queryOptions({
    queryKey: [...webSearchQueryKey, "backends", "info"],
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/web-search/backends", {
          params: { query: { include_quota: false } },
        }),
      ),
    retry: false,
    staleTime: 5 * 60_000,
  });
}

const activeKeyBackends = new Set<string>([
  "brave",
  "exa",
  "firecrawl",
  "tavily",
]);

const names: Record<string, string> = {
  brave: "Brave Search",
  duckduckgo: "DuckDuckGo",
  exa: "Exa",
  firecrawl: "Firecrawl",
  tavily: "Tavily",
  you: "You.com",
};

/**
 * A key backend's display name, for text written before the backend list
 * is read (a card's settled line, its notice). Rows use the list's `name`.
 * Retired backend IDs remain mapped so historical cards still render cleanly.
 */
export function webSearchBackendName(id: TeamHubWebSearchKeyBackend): string {
  return names[id] ?? id;
}

export interface DetectedWebSearchBackend {
  backend: TeamHubWebSearchKeyBackend;
  /** True only for explicit vendor prefixes; false for weak formats such as bare UUIDs. */
  definite: boolean;
}

/**
 * Detects a web search provider from a recognizable API key prefix or format.
 * Explicit vendor prefixes (`tvly-`, `fc-`, `BSA`, `exa-`) are marked
 * `definite: true`; bare UUIDs are only a weak hint (`definite: false`) and
 * must not be treated as proof of a different provider.
 */
export function detectWebSearchBackendFromKey(
  rawKey: string,
): DetectedWebSearchBackend | undefined {
  const key = rawKey.trim();
  if (!key) return undefined;
  if (/^tvly-/i.test(key)) return { backend: "tavily", definite: true };
  if (/^fc-/i.test(key)) return { backend: "firecrawl", definite: true };
  if (/^BSA[A-Za-z0-9_-]{4,}/.test(key)) {
    return { backend: "brave", definite: true };
  }
  if (/^exa-/i.test(key)) return { backend: "exa", definite: true };
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)
  ) {
    return { backend: "exa", definite: false };
  }
  return undefined;
}

/** Whether the backend is an active provider that takes a saved API key. */
export function isWebSearchKeyBackend<T extends { id: string }>(
  backend: T,
): backend is T & { id: TeamHubWebSearchKeyBackend } {
  return (
    backend != null &&
    typeof backend === "object" &&
    typeof backend.id === "string" &&
    activeKeyBackends.has(backend.id)
  );
}

/**
 * Strictly sanitizes a provider's `key_url` before rendering it in an anchor
 * `href` or parsing its hostname. Accepts only credential-free explicit
 * `https://` URLs with no control characters or backslashes, returning the
 * canonicalized URL string or `null` when invalid or omitted.
 */
export function sanitizeWebSearchKeyUrl(rawUrl: unknown): string | null {
  return sanitizeCompanionPublicUrl(rawUrl);
}

/**
 * The key page as a short label: host and path without `www.`. Returns `""`
 * without throwing when `keyURL` is omitted, invalid, or rejected.
 */
export function webSearchKeySite(keyURL: unknown): string {
  const safeUrl = sanitizeWebSearchKeyUrl(keyURL);
  if (!safeUrl) return "";
  try {
    const url = new URL(safeUrl);
    const path = url.pathname.replace(/\/$/, "");
    return `${url.host.replace(/^www\./, "")}${path}`;
  } catch {
    return "";
  }
}

/** A backend that searches, the ones Connectors shows. */
export type ShownWebSearchBackend = TeamHubWebSearchBackend & {
  id: TeamHubWebSearchSearchBackend;
};

/**
 * The backends Connectors shows: the active keyed search providers. Direct
 * only opens pages, and retired backends (You.com, DuckDuckGo) stay hidden.
 */
export function shownWebSearchBackends(
  backends: readonly TeamHubWebSearchBackend[],
) {
  if (!Array.isArray(backends)) return [];
  return backends.filter(
    (backend): backend is ShownWebSearchBackend =>
      backend != null &&
      typeof backend === "object" &&
      typeof backend.id === "string" &&
      activeKeyBackends.has(backend.id),
  );
}

/**
 * The backends Connected only keeps: only backends with a saved API key
 * (including rejected keys so the user can replace them).
 */
export function connectedWebSearchBackends(
  backends: readonly TeamHubWebSearchBackend[],
) {
  return shownWebSearchBackends(backends).filter(
    (backend) => backend.key_state !== "none",
  );
}
