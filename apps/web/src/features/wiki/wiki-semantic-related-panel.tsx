import { SparklesIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  isWikiCollection,
  isWikiPageHidden,
  useWikiDisplayState,
  wikiCollections,
} from "./wiki-display-state";
import { useWikiPageHrefs } from "./wiki-page-links";
import {
  formatWikiCollectionSlug,
  normalizeWikiSearchKey,
} from "./wiki-page-search";
import { wikiDocumentPath } from "./wiki-routes";
import { wikiMessages as m } from "./wiki.messages";

const RELATED_PAGES_LIMIT = 5;

export interface WikiSemanticRelatedPanelProps {
  className?: string;
  /** Published TeamHub Document ID of the current Wiki page. */
  documentId?: string;
  /** Explicit link/backlink page keys already displayed by WikiConnectionsPanel. */
  excludePageKeys?: readonly string[];
  /** Normalized Wiki page key of the current page. */
  pageKey: string;
  tenantId: string;
}

/**
 * Surfaces Top-K implicitly related Wiki pages ranked by chunk embedding
 * similarity (with automatic lexical fallback), excluding pages that already
 * have explicit graph links. Renders nothing when unavailable or empty.
 */
export function WikiSemanticRelatedPanel({
  className,
  documentId,
  excludePageKeys = [],
  pageKey,
  tenantId,
}: WikiSemanticRelatedPanelProps) {
  const { client } = useTeamHubRuntime();
  const hrefs = useWikiPageHrefs(tenantId);
  const display = useWikiDisplayState(tenantId);
  const t = useT();

  const normalizedExcludes = useMemo(() => {
    const keys = new Set<string>([normalizeWikiSearchKey(pageKey)]);
    for (const key of excludePageKeys) {
      const normalized = normalizeWikiSearchKey(key);
      if (normalized) keys.add(normalized);
    }
    return [...keys].sort();
  }, [excludePageKeys, pageKey]);

  const excludeParam = useMemo(
    () => normalizedExcludes.slice(0, 120).join(","),
    [normalizedExcludes],
  );

  const related = useQuery({
    enabled: Boolean(documentId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
          {
            params: {
              path: { documentId: documentId!, tenantId },
              query: {
                ...(pageKey ? { page_key: pageKey } : {}),
                ...(excludeParam ? { exclude: excludeParam } : {}),
                limit: RELATED_PAGES_LIMIT,
              },
            },
            signal,
          },
        ),
      ),
    queryKey: [
      "teamhub",
      tenantId,
      "personal-wiki",
      "related",
      documentId ?? "",
      pageKey,
      excludeParam,
    ],
    retry: false,
    staleTime: 60_000,
  });

  const excludedSet = useMemo(
    () => new Set(normalizedExcludes),
    [normalizedExcludes],
  );

  const items = useMemo(() => {
    const rawItems = Array.isArray(related.data?.items)
      ? related.data.items
      : [];
    const seen = new Set<string>();
    const resolved: Array<{
      collectionLabel: string;
      href: string;
      key: string;
      matchMode: "semantic" | "lexical";
      similarityPercent: number;
      summary: string;
      title: string;
    }> = [];
    for (const item of rawItems) {
      if (!item || typeof item !== "object") continue;
      const rawPageKey = typeof item.page_key === "string" ? item.page_key : "";
      const key = normalizeWikiSearchKey(rawPageKey);
      if (!key || excludedSet.has(key) || seen.has(key)) continue;
      if (isWikiPageHidden(display.decisions, key)) continue;
      const documentIdValue =
        typeof item.document_id === "string" ? item.document_id.trim() : "";
      const href =
        hrefs.get(key) ??
        (documentIdValue
          ? wikiDocumentPath(tenantId, documentIdValue)
          : undefined);
      if (!href) continue;
      seen.add(key);
      const collection =
        typeof item.collection === "string"
          ? item.collection.toLowerCase()
          : "";
      const collectionLabel = isWikiCollection(collection)
        ? t(wikiCollections[collection].label)
        : formatWikiCollectionSlug(collection) || t(m.otherPages);
      const matchMode = item.match_mode === "semantic" ? "semantic" : "lexical";
      const similarity =
        typeof item.similarity === "number" && Number.isFinite(item.similarity)
          ? item.similarity
          : 0;
      const summary =
        typeof item.summary === "string" ? item.summary.trim() : "";
      const title =
        (typeof item.title === "string" ? item.title.trim() : "") || rawPageKey;
      resolved.push({
        collectionLabel,
        href,
        key,
        matchMode,
        similarityPercent: Math.max(
          1,
          Math.min(99, Math.round(similarity * 100)),
        ),
        summary,
        title,
      });
    }
    return resolved;
  }, [display.decisions, excludedSet, hrefs, related.data?.items, t, tenantId]);

  if (!documentId || related.isError || !items.length) return null;

  const isSemantic = related.data?.mode === "semantic";

  return (
    <section
      aria-label={t(m.semanticRelatedPages)}
      className={cn("mt-5 border-t border-app-border pt-4", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-app-ink">
          <Icon
            className="shrink-0 text-app-muted"
            icon={SparklesIcon}
            size={14}
          />
          <span>{t(m.semanticRelatedPages)}</span>
        </h3>
        <span
          className="inline-flex items-center rounded-full border border-app-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-app-muted"
          title={t(m.semanticRelatedHint)}
        >
          {t(isSemantic ? m.semanticRelatedBadge : m.lexicalRelatedBadge)}
        </span>
      </div>
      <ul className="mt-2.5 grid gap-2 sm:grid-cols-2">
        {items.map((item) => (
          <li className="min-w-0" key={item.key}>
            <Link
              className="group flex h-full flex-col rounded-[var(--app-card-radius)] border border-app-border/70 bg-card/40 px-3 py-2.5 transition-colors hover:border-app-border-strong hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus"
              to={item.href}
            >
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="min-w-0 truncate text-sm font-medium text-app-ink group-hover:underline">
                  {item.title}
                </span>
                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-medium text-app-muted tabular-nums">
                  {item.matchMode === "semantic"
                    ? t(m.similarityPercent, {
                        percent: item.similarityPercent,
                      })
                    : item.collectionLabel}
                </span>
              </div>
              {item.summary ? (
                <span className="mt-1 line-clamp-2 text-xs leading-relaxed text-app-muted">
                  {item.summary}
                </span>
              ) : null}
              {item.matchMode === "semantic" ? (
                <span className="mt-1.5 text-[11px] text-app-muted/80">
                  {item.collectionLabel}
                </span>
              ) : null}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
