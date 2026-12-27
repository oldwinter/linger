import {
  Archive02Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import type { HerdrCoreSearchHit } from "../types";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  formatArchiveTimestamp,
  formatSafeUserError,
  isAbortError,
  splitHighlightedSnippet,
} from "./wave-3a-capabilities";

const SEARCH_DEBOUNCE_MS = 250;
const MIN_SEARCH_QUERY_LEN = 2;

export interface UseCrossSessionSearchOptions {
  readonly client?: HerdrCoreClient;
  readonly enabled: boolean;
  readonly query: string;
  readonly simple: boolean;
}

export interface CrossSessionSearchState {
  readonly hits: readonly HerdrCoreSearchHit[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly activeIndex: number;
  readonly setActiveIndex: (index: number | ((prev: number) => number)) => void;
  readonly clear: () => void;
}

/**
 * Debounced (250ms) cross-session full-text search state with strict
 * `AbortController` + `requestEpochRef` stale-response discarding and
 * instant reset on `computerId` changes.
 */
export function useCrossSessionSearch({
  client,
  enabled,
  query,
  simple,
}: UseCrossSessionSearchOptions): CrossSessionSearchState {
  const t = useT();
  const [hits, setHits] = useState<readonly HerdrCoreSearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const abortRef = useRef<AbortController | null>(null);
  const requestEpochRef = useRef(0);
  const computerId = client?.computerId ?? "";
  const transportMode = client?.transportMode ?? "";

  // Immediately clear stale results & abort in-flight queries on computer switch
  useEffect(() => {
    requestEpochRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setHits([]);
    setLoading(false);
    setError(null);
    setActiveIndex(0);
  }, [computerId, transportMode]);

  useEffect(() => {
    const trimmed = query.trim();
    requestEpochRef.current += 1;
    const epoch = requestEpochRef.current;
    abortRef.current?.abort();
    abortRef.current = null;

    if (
      !enabled ||
      !client ||
      typeof client.searchSessions !== "function" ||
      trimmed.length < MIN_SEARCH_QUERY_LEN
    ) {
      setHits([]);
      setLoading(false);
      setError(null);
      setActiveIndex(0);
      return;
    }

    // Until this query resolves, Enter must not open the preceding query's hit.
    setHits([]);
    setActiveIndex(0);
    setLoading(true);
    setError(null);

    const timer = window.setTimeout(() => {
      if (requestEpochRef.current !== epoch) return;
      const controller = new AbortController();
      abortRef.current = controller;

      void client.searchSessions!({ q: trimmed, limit: 30 }, controller.signal)
        .then((res) => {
          if (requestEpochRef.current !== epoch || controller.signal.aborted) {
            return;
          }
          const nextHits = Array.isArray(res?.hits) ? res.hits : [];
          setHits(nextHits);
          setActiveIndex(0);
        })
        .catch((err: unknown) => {
          if (
            requestEpochRef.current !== epoch ||
            controller.signal.aborted ||
            isAbortError(err)
          ) {
            return;
          }
          setHits([]);
          setError(formatSafeUserError(err, simple, t(ux.searchFullTextError)));
        })
        .finally(() => {
          if (abortRef.current === controller) {
            abortRef.current = null;
            setLoading(false);
          }
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      requestEpochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [client, enabled, query, simple, t]);

  const clear = () => {
    requestEpochRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setHits([]);
    setLoading(false);
    setError(null);
    setActiveIndex(0);
  };

  return {
    hits,
    loading,
    error,
    activeIndex,
    setActiveIndex,
    clear,
  };
}

export interface CrossSessionSearchResultsProps {
  readonly query: string;
  readonly hits: readonly HerdrCoreSearchHit[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly activeIndex: number;
  readonly onHoverIndex: (index: number) => void;
  readonly onOpenHit: (hit: HerdrCoreSearchHit) => void;
}

/**
 * Pure React XSS-safe renderer for cross-session search results.
 * Uses `splitHighlightedSnippet` -> `<span>`/`<mark>` nodes only, NEVER
 * `dangerouslySetInnerHTML`.
 */
export function CrossSessionSearchResults({
  query,
  hits,
  loading,
  error,
  activeIndex,
  onHoverIndex,
  onOpenHit,
}: CrossSessionSearchResultsProps) {
  const t = useT();
  const trimmed = query.trim();

  if (trimmed.length === 0) return null;

  return (
    <div
      aria-label={t(ux.searchFullTextSectionTitle)}
      className="flex flex-col gap-1.5 rounded-xl border border-border bg-muted/30 p-2"
      data-testid="herdr-cross-session-search-results"
      role="region"
    >
      <div className="flex items-center justify-between gap-1.5 px-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        <span>{t(ux.searchFullTextSectionTitle)}</span>
        {loading ? (
          <Spinner size={10} />
        ) : hits.length > 0 ? (
          <span className="tabular-nums">{hits.length}</span>
        ) : null}
      </div>

      {trimmed.length < MIN_SEARCH_QUERY_LEN ? (
        <p className="px-1 py-1 text-[11px] text-muted-foreground">
          {t(ux.searchFullTextMinChars)}
        </p>
      ) : loading && hits.length === 0 ? (
        <div className="flex items-center gap-1.5 px-1 py-2 text-[11px] text-muted-foreground">
          <Spinner size={11} />
          <span>{t(ux.searchFullTextSearching)}</span>
        </div>
      ) : error ? (
        <p
          className="rounded-lg border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] px-2 py-1.5 text-[11px] text-[var(--app-status-danger-text)]"
          role="alert"
        >
          {error}
        </p>
      ) : hits.length === 0 ? (
        <p className="px-1 py-1.5 text-[11px] text-muted-foreground">
          {t(ux.searchFullTextEmpty)}
        </p>
      ) : (
        <ul
          className="m-0 flex max-h-60 list-none flex-col gap-1 overflow-y-auto p-0"
          role="listbox"
        >
          {hits.map((hit, index) => {
            const isActive = index === activeIndex;
            const isArchive =
              Boolean(hit.archive_id) || hit.session_key.startsWith("archive:");
            const title =
              hit.title?.trim() ||
              hit.address?.trim() ||
              hit.archive_id?.trim() ||
              hit.session_key;
            const ts = formatArchiveTimestamp(hit.updated_at);
            const segments = splitHighlightedSnippet(hit.snippet, trimmed);

            return (
              <li
                aria-selected={isActive}
                key={`${hit.session_key}:${hit.message_id ?? index}`}
                role="option"
              >
                <button
                  aria-label={t(ux.searchHitOpenTarget, { target: title })}
                  className={cn(
                    "flex w-full flex-col gap-1 rounded-lg border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isActive
                      ? "border-foreground/40 bg-card text-foreground shadow-outline"
                      : "border-transparent bg-card/60 text-foreground hover:border-border hover:bg-card",
                  )}
                  data-testid={`herdr-search-hit-${index}`}
                  onClick={() => onOpenHit(hit)}
                  onMouseEnter={() => onHoverIndex(index)}
                  type="button"
                >
                  <div className="flex min-w-0 items-center justify-between gap-1.5">
                    <span className="flex min-w-0 items-center gap-1 text-[11px] font-semibold text-foreground">
                      <Icon
                        className="shrink-0 text-muted-foreground"
                        icon={
                          isArchive ? Archive02Icon : ComputerTerminal01Icon
                        }
                        size={11}
                      />
                      <span className="truncate">{title}</span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-[10px]">
                      <span
                        className={cn(
                          "rounded px-1 py-0.5 font-medium",
                          isArchive
                            ? "bg-muted text-muted-foreground"
                            : "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]",
                        )}
                      >
                        {t(
                          isArchive
                            ? ux.searchHitArchiveBadge
                            : ux.searchHitLiveBadge,
                        )}
                      </span>
                      {ts ? (
                        <span className="hidden items-center gap-0.5 text-muted-foreground tabular-nums sm:inline-flex">
                          <Icon icon={Clock01Icon} size={9} />
                          <span>{ts}</span>
                        </span>
                      ) : null}
                    </span>
                  </div>

                  <p className="line-clamp-2 text-[11px] leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                    {segments.map((seg, segIdx) =>
                      seg.match ? (
                        <mark
                          className="rounded bg-[var(--app-status-warning-surface)] px-0.5 font-medium text-foreground"
                          key={segIdx}
                        >
                          {seg.text}
                        </mark>
                      ) : (
                        <span key={segIdx}>{seg.text}</span>
                      ),
                    )}
                  </p>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
