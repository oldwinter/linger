import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { TeamHubDocument } from "@/features/teamhub/teamhub-types";
import { Navigate, useParams } from "react-router";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translate } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import {
  isWikiCollection,
  wikiCollections,
  wikiPageKey,
  wikiPagePath,
  type WikiCollection,
} from "./wiki-display-state";
import { useWikiGraphNodes } from "./wiki-graph-queries";
import {
  editedLabel,
  entryName,
  initials,
  entityTone,
  pageName,
  useWikiCollectionPages,
  WikiBack,
  WikiEntryLink,
  WikiHomePage,
  wikiRowIcons,
} from "./wiki-home-page";
import { WikiHiddenPagesDisclosure } from "./wiki-hidden-pages";
import { type WikiEntry, wikiPreviewPages } from "./wiki-preview-pages";
import { matchWikiPage, wikiSearchText } from "./wiki-page-search";
import { usePersonalWikiRefresh } from "./wiki-refresh";
import { WikiCollectionCopyList } from "./wiki-collection-copy-list";
import { WikiCollectionIntro } from "./wiki-get-started";
import { wikiDocumentPath, wikiPreviewPath } from "./wiki-routes";
import { WikiWritingWalk } from "./wiki-writing-walk-page";
import { wikiMessages as m } from "./wiki.messages";

const GraphPage = lazy(async () => {
  const { WikiGraphPage } = await import("@/features/memory/wiki-graph-page");
  return { default: WikiGraphPage };
});

export function WikiCollectionPage() {
  const { collection, tenantId = "" } = useParams();
  const t = useT();
  if (!collection) return <WikiHomePage />;
  // Open the Profile tab explicitly even when the Wiki already has published pages.
  if (collection === "profile")
    return (
      <Navigate
        replace
        to={`/t/${encodeURIComponent(tenantId)}/library/wiki?tab=profile`}
      />
    );
  if (collection === "writing") return <WikiWritingWalk key={tenantId} />;
  if (collection === "graph")
    return (
      // Daily may turn out empty and show its intro, so its loading draws nothing.
      <Suspense fallback={null}>
        <GraphPage key={tenantId} />
      </Suspense>
    );
  return (
    <main className="workspace-scrollbar wiki-landing flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-app-canvas">
      {isWikiCollection(collection) ? (
        <WikiCollectionContent
          collection={collection}
          key={`${tenantId}\0${collection}`}
          tenantId={requireRoomRouteParam(tenantId, "Tenant")}
        />
      ) : (
        <div className="workspace-content mx-auto w-full px-4 py-6 md:px-8">
          <WikiBack />
          <p role="alert" className="mt-2 text-sm text-app-danger">
            {t(m.collectionUnavailable)}
          </p>
        </div>
      )}
    </main>
  );
}

const wikiCollectionCounts = {
  adrs: { filtered: m.filteredAdrCount, total: m.adrCount },
  clients: { filtered: m.filteredCompanyCount, total: m.companyCount },
  contacts: { filtered: m.filteredPersonCount, total: m.personCount },
  ideas: { filtered: m.filteredIdeaCount, total: m.ideaCount },
  projects: { filtered: m.filteredProjectCount, total: m.projectCount },
  runbooks: { filtered: m.filteredRunbookCount, total: m.runbookCount },
  topics: { filtered: m.filteredTopicCount, total: m.topicCount },
} as const;

function formatCollectionCount(
  collection: WikiCollection,
  shown: number,
  total: number,
  filtering: boolean,
  t: Translate,
) {
  const counts = wikiCollectionCounts[collection];
  return filtering
    ? t(counts.filtered, { count: total, shown })
    : t(counts.total, { count: total });
}

function WikiCollectionContent({
  collection,
  tenantId,
}: {
  collection: WikiCollection;
  tenantId: string;
}) {
  const scopeKey = `${tenantId}\0${collection}`;
  const activeScopeRef = useRef(scopeKey);
  const seqRef = useRef(0);
  const collections = useWikiCollectionPages(tenantId);
  const { hasPublishedWiki, preview } = usePersonalWikiRefresh(tenantId);
  const nodes = useWikiGraphNodes(tenantId, hasPublishedWiki);
  const previews = useMemo(() => wikiPreviewPages(preview), [preview]);
  const [query, setQuery] = useState("");
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const all = collections.entries(collection, previews);
  const hiddenPages = collections.hiddenOf(collection).map((page) => {
    const path = wikiPagePath(page);
    const key = wikiPageKey(path);
    const rawState = collections.decisions[key];
    return {
      key,
      path,
      state:
        rawState === "archived" ? ("archived" as const) : ("hidden" as const),
      title: pageName(page),
    };
  });
  const words = wikiCollections[collection];
  const label = t(words.label);
  const description = (entry: WikiEntry) =>
    (entry.preview
      ? entry.preview.description
      : nodes.get(entry.key)?.description) ?? "";
  // Stripped body text is cached by page key so typing never re-strips it.
  const searchBodies = useRef(
    new Map<string, { source: string; text: string }>(),
  );
  useEffect(() => {
    const bodies = searchBodies.current;
    activeScopeRef.current = scopeKey;
    seqRef.current += 1;
    return () => {
      activeScopeRef.current = "";
      seqRef.current += 1;
      bodies.clear();
    };
  }, [scopeKey]);
  const bodyText = (entry: WikiEntry) => {
    const source = entry.preview
      ? entry.preview.markdown
      : (nodes.get(entry.key)?.body ?? "");
    const cached = searchBodies.current.get(entry.key);
    if (cached?.source === source) return cached.text;
    const text = wikiSearchText(source);
    searchBodies.current.set(entry.key, { source, text });
    return text;
  };
  const needle = query.trim();
  const pages = all.flatMap((entry) => {
    if (!needle) return [{ entry, snippet: undefined as string | undefined }];
    const match = matchWikiPage(
      {
        body: bodyText(entry),
        description: description(entry),
        title: entryName(entry),
      },
      needle,
    );
    return match ? [{ entry, snippet: match.snippet }] : [];
  });
  const documentPath = (page: TeamHubDocument) =>
    wikiDocumentPath(tenantId, page.id);
  const copyPages = pages.map(({ entry }) => ({
    path: entry.published
      ? documentPath(entry.published)
      : wikiPreviewPath(tenantId, entry.preview.path),
    title: entryName(entry),
  }));
  // Nothing written yet: there is nothing to search, only what will come.
  const empty =
    !collections.pending &&
    !collections.error &&
    !all.length &&
    !hiddenPages.length;
  return (
    <div className="workspace-content mx-auto w-full px-4 py-6 md:px-8">
      <WikiBack />
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl text-foreground">{label}</h1>
        <WikiCollectionCopyList label={label} pages={copyPages} />
      </div>
      {needle ? (
        <p
          className="mb-4 text-sm text-muted-foreground tabular-nums"
          role="status"
        >
          {formatCollectionCount(collection, pages.length, all.length, true, t)}
        </p>
      ) : null}
      {/* Same search field as the Connectors catalog. */}
      {empty || collections.pending ? null : (
        <label className="mb-6 flex h-9 w-full items-center gap-2 rounded-lg border border-border bg-card px-3 text-muted-foreground transition-colors duration-150 hover:border-border-hover focus-within:border-foreground focus-within:ring-2 focus-within:ring-ring/40">
          <Icon icon={Search01Icon} size={14} />
          <input
            aria-label={t(words.search)}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-app-placeholder"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (event.key !== "Escape" || !query) return;
              event.preventDefault();
              setQuery("");
            }}
            placeholder={t(words.search)}
            role="searchbox"
            type="text"
            value={query}
          />
          {query ? (
            <button
              aria-label={t(m.clearCollectionSearch, { label })}
              className="flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => setQuery("")}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </label>
      )}
      {/* Until the pages load it is unknown whether the list or the intro
          belongs here, so neither is drawn. */}
      {collections.pending ? null : collections.error ? (
        <div className="flex flex-col items-start gap-3" role="alert">
          <p className="text-sm text-app-danger">{t(m.documentsUnavailable)}</p>
          <Button
            onClick={() => {
              if (activeScopeRef.current !== scopeKey) return;
              seqRef.current += 1;
              collections.refetch();
            }}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(commonMessages.retry)}
          </Button>
        </div>
      ) : pages.length ? (
        // One full-width row per page: the name and its description on the
        // left, the date on the right.
        <div className="flex flex-col gap-0.5">
          {pages.map(({ entry, snippet }, index) => (
            <WikiEntryLink
              className="wiki-entity-card wiki-entity-row"
              documentPath={documentPath}
              entry={entry}
              key={entry.key}
              tenantId={tenantId}
            >
              {collection === "contacts" ? (
                <span
                  aria-hidden="true"
                  className={`person-avatar ${entityTone("contacts", index).avatar}`}
                >
                  {initials(entryName(entry))}
                </span>
              ) : collection === "clients" ? (
                <span
                  aria-hidden="true"
                  className={`company-icon ${entityTone("clients", index).ink}`}
                >
                  <Icon icon={wikiRowIcons.clients} size={16} />
                </span>
              ) : null}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">
                  {entryName(entry)}
                </span>
                {(snippet ?? description(entry)) ? (
                  <span className="mt-0.5 block truncate text-sm text-muted-foreground">
                    {snippet ?? description(entry)}
                  </span>
                ) : null}
              </span>
              {entry.published ? (
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {editedLabel(entry.published, locale)}
                </span>
              ) : null}
            </WikiEntryLink>
          ))}
        </div>
      ) : empty &&
        (collection === "projects" ||
          collection === "topics" ||
          collection === "contacts" ||
          collection === "clients") ? (
        <WikiCollectionIntro kind={collection} tenantId={tenantId} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {needle
            ? t(words.noMatch, { query: query.trim() })
            : hiddenPages.length > 0
              ? t(m.allPagesHidden)
              : t(words.noneGenerated)}
        </p>
      )}
      <WikiHiddenPagesDisclosure
        className="mt-6"
        disabled={!collections.displayReady}
        onRestore={collections.restore}
        onRestoreAll={collections.restoreMany}
        pages={hiddenPages}
      />
    </div>
  );
}
