import type { Query, QueryClient, QueryFilters } from "@tanstack/react-query";
import { TeamHubError } from "./teamhub-error";

const PERMANENT_REFRESH_ERROR_CODES = new Set([
  "FORBIDDEN",
  "ANTIGRAVITY_VAULT_FORBIDDEN",
  "ANTIGRAVITY_VAULT_UNSUPPORTED",
  "ANTIGRAVITY_VAULT_INVALID",
]);

/**
 * Reports whether a failed background refresh returned a permanent TeamHub
 * error (such as 403 Forbidden or unsupported feature) that must stop automatic
 * retry loops instead of retrying indefinitely.
 */
export function isPermanentBackgroundRefreshError(error: unknown): boolean {
  if (!(error instanceof TeamHubError)) return false;
  if (error.retryable) return false;
  if (PERMANENT_REFRESH_ERROR_CODES.has(error.code)) return true;
  return (
    (error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408 &&
      error.status !== 429) ||
    error.status === 501
  );
}

interface Refresh {
  dirty: boolean;
  running: boolean;
  retryMs: number;
  timer?: ReturnType<typeof setTimeout>;
}
const clients = new WeakMap<QueryClient, Map<Query, Refresh>>();

/** Apply the dirty hint locally; network requests must not hold the event queue. */
export async function refreshQueriesInBackground(
  client: QueryClient,
  filters: QueryFilters,
) {
  await client.invalidateQueries({ ...filters, refetchType: "none" });
  let states = clients.get(client);
  if (!states) {
    states = new Map();
    clients.set(client, states);
    const owned = states;
    client.getQueryCache().subscribe((event) => {
      if (
        event.type !== "removed" &&
        !(event.type === "observerRemoved" && !event.query.isActive())
      )
        return;
      const state = owned.get(event.query);
      if (state?.timer) clearTimeout(state.timer);
      owned.delete(event.query);
    });
  }
  for (const query of client.getQueryCache().findAll(filters)) {
    if (!query.isActive()) continue;
    const state = states.get(query) ?? {
      dirty: false,
      running: false,
      retryMs: 1000,
    };
    states.set(query, state);
    state.dirty = true;
    const owned = states;
    const start = () => {
      if (
        owned.get(query) !== state ||
        !query.isActive() ||
        state.running ||
        state.timer ||
        !state.dirty
      )
        return;
      state.dirty = query.state.fetchStatus === "fetching";
      state.running = true;
      // A later hint may arrive while the first request still represents old state.
      query.invalidate();
      void client
        .refetchQueries(
          { queryKey: query.queryKey, exact: true, type: "active" },
          { throwOnError: true, cancelRefetch: false },
        )
        .then(() => {
          state.retryMs = 1000;
        })
        .catch((error: unknown) => {
          if (
            isPermanentBackgroundRefreshError(error) ||
            isPermanentBackgroundRefreshError(query.state.error)
          ) {
            state.dirty = false;
            state.retryMs = 1000;
            return;
          }
          query.invalidate();
          state.dirty = true;
          if (owned.get(query) === state && query.isActive()) {
            state.timer = setTimeout(() => {
              state.timer = undefined;
              start();
            }, state.retryMs);
            state.retryMs = Math.min(state.retryMs * 2, 30_000);
          }
        })
        .finally(() => {
          state.running = false;
          if (state.dirty) {
            query.invalidate();
            start();
          } else if (owned.get(query) === state) owned.delete(query);
        });
    };
    start();
  }
}
