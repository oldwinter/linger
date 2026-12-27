import "@/app/library-surface.css";
import {
  ArrowLeft02Icon,
  ArrowRight01Icon,
  ArrowRight02Icon,
  BookOpen01Icon,
  Building05Icon,
  BulbIcon,
  Cancel01Icon,
  ChartRelationshipIcon,
  CodeSquareIcon,
  Compass01Icon,
  RefreshIcon,
  Search01Icon,
  Shield01Icon,
  ShuffleIcon,
  Tag01Icon,
  Task01Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { Button } from "@/components/ui/button";
import { DesktopBarTitle } from "@/app/desktop-frame";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { useTabIndicator } from "@/components/ui/tab-indicator";
import { useExperimentalFeature } from "@/features/labs/use-labs";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import type {
  TeamHubDocument,
  TeamHubMemoryEntry,
} from "@/features/teamhub/teamhub-types";
import { documentFileName } from "@/features/library/document-display-name";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT, useTranslation } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { useWikiDocuments } from "./knowledge-sidebar-trees";
import { DreamCurationCard } from "./clarity-lingerx/dream-curation-card";
import { extractSafeUnicodeInitials } from "./clarity-lingerx/dream-curation-model";
import { useWikiGraphNodes } from "./wiki-graph-queries";
import { RecentWikiPagesStrip } from "./recent-wiki-pages-strip";
import { WikiOvernightWait } from "./wiki-overnight-wait";
import { formatReportDay, parseDailyReport } from "./wiki-daily-card";
import type { MemoryRecall } from "@/features/memory/on-this-day";
import { OnThisDayRecall, recallForToday } from "./on-this-day-recall";
import { useWikiLiveFocus } from "./wiki-live-focus";
import { WikiLiveWriting } from "./wiki-live-writing";
import { WikiCardHeader, WikiOverviewIntro } from "./wiki-get-started";
import {
  wikiEntries,
  type WikiEntry,
  wikiPreviewPages,
  type WikiPreviewPage,
} from "./wiki-preview-pages";
import {
  formatWikiCollectionSlug,
  matchWikiPage,
  mergeWikiSearchResults,
  normalizeWikiSearchKey,
  wikiSearchText,
  type WikiLocalSearchItem,
} from "./wiki-page-search";
import { useWikiHybridSearch } from "./use-wiki-hybrid-search";
import { useWikiPageHrefs } from "./wiki-page-links";
import {
  usePendingWikiProposalsCount,
  WikiProposalsPanel,
} from "./wiki-proposals-panel";
import { WikiProfileEditButton } from "./wiki-profile-edit-button";
import {
  WikiRefreshButton,
  resolveWikiRefreshOutcomeMessage,
} from "./wiki-refresh-button";
import {
  usePersonalWikiRefresh,
  useRequestWikiRefresh,
  type WikiRefreshStatus,
} from "./wiki-refresh";
import {
  WikiRefreshBanner,
  WikiRefreshDiagnosticsBar,
  WikiRefreshFailureNotice,
} from "./wiki-refresh-status";
import { useAnotherMeActorId } from "./wiki-working-card";
import { wikiDocumentPath, wikiPreviewPath } from "./wiki-routes";
import {
  nextWikiSurprise,
  readWikiSurpriseSeen,
  writeWikiSurpriseSeen,
} from "./wiki-surprise";
import {
  isWikiCollection,
  isWikiPageHidden,
  useWikiDisplayState,
  wikiCollection,
  wikiCollections,
  wikiPagePath,
  type WikiCollection,
} from "./wiki-display-state";
import {
  reportDate,
  usePeriodReport,
  usePeriodReports,
} from "@/features/memory/wiki-period-reports";
import { formatMeetingWeekday } from "@/features/memory/meetings-calendar";
import { wikiLivingMessages as livingM } from "./wiki-living.messages";
import { wikiMessages as m } from "./wiki.messages";
import "./wiki-home-page.css";

/** Library's icon palette, as whole class names so Tailwind emits them. A
 * list takes it in order so neighbours differ, and each collection starts at
 * its own place so side-by-side lists do not repeat; a page keeps its color on
 * the home and on its collection's page. */
const entityTones = [
  { avatar: "bg-bluebell-500/15 text-bluebell-700", ink: "text-bluebell-700" },
  { avatar: "bg-grass-500/15 text-grass-700", ink: "text-grass-700" },
  { avatar: "bg-lavender-500/15 text-lavender-700", ink: "text-lavender-700" },
  { avatar: "bg-acorn-500/15 text-acorn-700", ink: "text-acorn-700" },
  {
    avatar: "bg-bubblegum-500/15 text-bubblegum-700",
    ink: "text-bubblegum-700",
  },
  { avatar: "bg-lake-500/15 text-lake-700", ink: "text-lake-700" },
  { avatar: "bg-sun-500/15 text-sun-700", ink: "text-sun-700" },
  { avatar: "bg-butter-500/15 text-butter-700", ink: "text-butter-700" },
];
const toneOffset: Record<WikiCollection, number> = {
  projects: 0,
  contacts: 1,
  adrs: 2,
  topics: 3,
  runbooks: 4,
  ideas: 5,
  clients: 6,
};

/** The tone of a collection's row at `index`: `avatar` for a tinted tile,
 * `ink` for an icon's stroke. */
export function entityTone(kind: WikiCollection, index: number) {
  return entityTones[(toneOffset[kind] + index) % entityTones.length]!;
}

/** Row icons in a collection's list. */
export const wikiRowIcons = {
  adrs: Compass01Icon,
  clients: Building05Icon,
  ideas: BulbIcon,
  projects: Task01Icon,
  runbooks: BookOpen01Icon,
  topics: Tag01Icon,
} satisfies Partial<Record<WikiCollection, IconSvgElement>>;

export function pageName(page: TeamHubDocument) {
  return documentFileName(page).replace(/\.md$/i, "");
}

export function initials(name: string) {
  return extractSafeUnicodeInitials(name);
}

/** When the page last changed, as a short date. */
export function editedLabel(page: TeamHubDocument, locale = formatLocale()) {
  const date = new Date(page.updated_at);
  return Number.isNaN(date.valueOf())
    ? ""
    : new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
      }).format(date);
}

export function useWikiCollectionPages(tenantId: string) {
  const documents = useWikiDocuments(tenantId);
  const display = useWikiDisplayState(tenantId);
  const allWikiPages = (
    documents.data?.pages.flatMap((page) =>
      Array.isArray(page?.items) ? page.items : [],
    ) ?? []
  ).filter(
    (page) =>
      Array.isArray(page?.from) &&
      page.from.some((source) => source?.binding_kind === "wiki_page") &&
      !/\/index\.md$/i.test(wikiPagePath(page)),
  );
  const pages = allWikiPages.filter(
    (page) => !isWikiPageHidden(display.decisions, wikiPagePath(page)),
  );
  const hiddenPages = allWikiPages.filter((page) =>
    isWikiPageHidden(display.decisions, wikiPagePath(page)),
  );
  const of = (collection: WikiCollection) =>
    pages.filter((page) => wikiCollection(page) === collection);
  const hiddenOf = (collection: WikiCollection) =>
    hiddenPages.filter((page) => wikiCollection(page) === collection);
  return {
    decisions: display.decisions,
    displayReady: display.ready,
    pending: documents.isPending,
    error: Boolean(documents.error),
    hiddenOf,
    of,
    pages,
    refetch: () => void documents.refetch(),
    restore: display.restore,
    restoreMany: display.restoreMany,
    /** The collection's cards with the running refresh's pages in place. */
    entries: (collection: WikiCollection, previews: WikiPreviewPage[]) =>
      wikiEntries(
        of(collection),
        previews.filter(
          (page) => !isWikiPageHidden(display.decisions, page.key),
        ),
        collection,
      ),
  };
}

const homeTabs = [
  { id: "wiki", label: m.title },
  { id: "profile", label: m.profileTab },
] as const;
type WikiHomeTab = (typeof homeTabs)[number]["id"];

const ProfilePage = lazy(async () => {
  const { WikiProfilePage } = await import("./wiki-profile-page");
  return { default: WikiProfilePage };
});

const LazyWikiGardenExportDialog = lazy(async () => {
  const { WikiGardenExportDialog } =
    await import("./wiki-garden-export-dialog");
  return { default: WikiGardenExportDialog };
});

const LazyWikiDevSourcesDialog = lazy(async () => {
  const { WikiDevSourcesDialog } = await import("./wiki-dev-sources-dialog");
  return { default: WikiDevSourcesDialog };
});

/**
 * Wiki opens directly on generated pages once a Wiki exists (or while one is
 * being written), and opens on Profile beforehand so new readers can configure
 * their sources without landing on an empty directory.
 */
export function WikiHomePage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams, setSearchParams] = useSearchParams();
  const refresh = usePersonalWikiRefresh(tenantId);
  const collections = useWikiCollectionPages(tenantId);
  const isSimpleMode = useInterfaceMode()?.simple ?? false;
  const pendingProposalsCount = usePendingWikiProposalsCount(tenantId);
  const headerPreviews = useMemo(
    () => wikiPreviewPages(refresh.preview),
    [refresh.preview],
  );
  const showEngineeringWikiTools =
    !isSimpleMode ||
    collections.entries("adrs", headerPreviews).length > 0 ||
    collections.entries("runbooks", headerPreviews).length > 0;
  const explicitTab = searchParams.get("tab");
  const hasWikiContent =
    refresh.refreshing ||
    collections.pages.length > 0 ||
    pendingProposalsCount > 0 ||
    (refresh.diagnostics?.collections.total ?? 0) > 0 ||
    (collections.pending && refresh.hasPublishedWiki);
  const tab: WikiHomeTab =
    explicitTab === "wiki"
      ? "wiki"
      : explicitTab === "profile"
        ? "profile"
        : hasWikiContent
          ? "wiki"
          : "profile";
  const { tabRef, indicator } = useTabIndicator(tab);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabsId = useId();
  const t = useT();

  function handleHomeTabKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight") {
      nextIndex = (index + 1) % homeTabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (index - 1 + homeTabs.length) % homeTabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = homeTabs.length - 1;
    }
    if (nextIndex === undefined) return;
    event.preventDefault();
    const target = homeTabs[nextIndex];
    if (!target) return;
    tabButtonRefs.current[nextIndex]?.focus();
    setSearchParams({ tab: target.id });
  }

  return (
    <main className="workspace-content-viewport workspace-scrollbar wiki-landing min-w-0 flex-1 overflow-y-auto bg-app-canvas [scrollbar-gutter:stable]">
      {/* Same column, heading and tabs as the Library page. */}
      <div className="workspace-file-browser">
        <DesktopBarTitle>
          <h1 className="mb-5 text-2xl text-foreground">{t(m.title)}</h1>
        </DesktopBarTitle>
        <WikiOvernightWait
          refreshing={refresh.refreshing}
          tenantId={tenantId}
        />
        {/* Profile and Wiki tabs head the page in the Library column. */}
        <header className="wiki-home-header flex flex-wrap items-center gap-3">
          <div
            aria-label={t(m.views)}
            className="workspace-file-tabs relative -ml-3 flex max-w-full gap-1 overflow-x-auto"
            role="tablist"
          >
            {homeTabs.map((candidate, index) => {
              const selected = candidate.id === tab;
              const bindIndicator = tabRef(candidate.id);
              return (
                <button
                  aria-controls={`${tabsId}-${candidate.id}-panel`}
                  aria-selected={selected}
                  className="workspace-view-tab inline-flex h-8 shrink-0 items-center rounded-md px-3 text-lg font-semibold text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  id={`${tabsId}-${candidate.id}-tab`}
                  key={candidate.id}
                  onClick={() => setSearchParams({ tab: candidate.id })}
                  onKeyDown={(event) => handleHomeTabKeyDown(event, index)}
                  ref={(node) => {
                    tabButtonRefs.current[index] = node;
                    bindIndicator(node);
                  }}
                  role="tab"
                  tabIndex={selected ? 0 : -1}
                  type="button"
                >
                  <span>{t(candidate.label)}</span>
                  {candidate.id === "wiki" && pendingProposalsCount > 0 ? (
                    <span className="ml-1.5 inline-flex min-w-5 items-center justify-center rounded-full border border-app-border bg-app-surface-soft px-1.5 py-0.5 text-xs font-medium leading-none text-app-ink tabular-nums">
                      {pendingProposalsCount}
                    </span>
                  ) : null}
                </button>
              );
            })}
            {indicator}
          </div>
          {tab === "wiki" ? (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <WikiRefreshFailureNotice {...refresh} tenantId={tenantId} />
              <WikiRefreshButton
                refreshing={refresh.refreshing}
                tenantId={tenantId}
              />
              <WikiGraphQuickLink tenantId={tenantId} />
              {showEngineeringWikiTools ? (
                <WikiDevSourcesButton tenantId={tenantId} />
              ) : null}
              <WikiPublicGardenButton tenantId={tenantId} />
              <WikiSurpriseButton tenantId={tenantId} />
            </div>
          ) : (
            <WikiProfileEditButton tenantId={tenantId} />
          )}
        </header>
        {tab === "wiki" ? (
          <div
            aria-labelledby={`${tabsId}-wiki-tab`}
            id={`${tabsId}-wiki-panel`}
            role="tabpanel"
          >
            <WikiOverview refresh={refresh} tenantId={tenantId} />
          </div>
        ) : (
          <div
            aria-labelledby={`${tabsId}-profile-tab`}
            className="landing-profile-tab"
            id={`${tabsId}-profile-panel`}
            role="tabpanel"
          >
            <Suspense
              fallback={
                <p role="status" className="text-sm text-app-muted">
                  {t(m.loadingProfile)}
                </p>
              }
            >
              <ProfilePage />
            </Suspense>
          </div>
        )}
      </div>
    </main>
  );
}

/** Prominent quick-access pill opening the Personal Knowledge Graph when Wiki pages exist. */
function WikiGraphQuickLink({ tenantId }: { tenantId: string }) {
  const t = useT();
  const collection = useWikiCollectionPages(tenantId);
  if (collection.pages.length === 0) return null;
  return (
    <Link
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title={t(m.knowledgeGraphHint)}
      to={`/t/${encodeURIComponent(tenantId)}/library/wiki/graph`}
    >
      <Icon
        className="shrink-0 text-muted-foreground"
        icon={ChartRelationshipIcon}
        size={14}
      />
      <span>{t(m.knowledgeGraph)}</span>
    </Link>
  );
}

/** Lazy-loaded trigger for Personal Wiki developer source whitelist configuration. */
function WikiDevSourcesButton({ tenantId }: { tenantId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        onClick={() => setOpen(true)}
        size="compact"
        title={t(m.devSourcesActionHint)}
        tone="ghost"
      >
        <Icon icon={CodeSquareIcon} className="shrink-0" size={14} />
        {t(m.devSourcesAction)}
      </Button>
      {open ? (
        <Suspense fallback={null}>
          <LazyWikiDevSourcesDialog
            onClose={() => setOpen(false)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/** Lazy-loaded trigger for Public Garden allowlist and immutable snapshot management. */
function WikiPublicGardenButton({ tenantId }: { tenantId: string }) {
  const t = useT();
  const collection = useWikiCollectionPages(tenantId);
  const [open, setOpen] = useState(false);
  if (collection.pages.length === 0) return null;
  return (
    <>
      <Button
        onClick={() => setOpen(true)}
        size="compact"
        title={t(livingM.gardenHomeActionHint)}
        tone="ghost"
      >
        <Icon icon={Shield01Icon} className="shrink-0" size={14} />
        {t(livingM.gardenHomeAction)}
      </Button>
      {open ? (
        <Suspense fallback={null}>
          <LazyWikiGardenExportDialog
            initialSection="allowlist"
            onClose={() => setOpen(false)}
            tenantId={tenantId}
          />
        </Suspense>
      ) : null}
    </>
  );
}

/** Opens one of the person's Wiki pages at random, or nothing without pages. */
function WikiSurpriseButton({ tenantId }: { tenantId: string }) {
  const navigate = useNavigate();
  const t = useT();
  const collection = useWikiCollectionPages(tenantId);
  const pages = collection.pages;
  if (pages.length === 0) return null;
  return (
    <Button
      onClick={() => {
        const pick = nextWikiSurprise(
          pages,
          readWikiSurpriseSeen(tenantId),
          Math.random,
        );
        if (!pick) return;
        writeWikiSurpriseSeen(tenantId, pick.seenIds);
        void navigate(wikiDocumentPath(tenantId, pick.page.id));
      }}
      size="compact"
      title={t(m.surpriseMeHint)}
      tone="ghost"
    >
      <Icon icon={ShuffleIcon} className="shrink-0" size={14} />
      {t(m.surpriseMe)}
    </Button>
  );
}

const validRefreshPageKeyPattern = /^[a-z0-9][a-z0-9._/-]*\.md$/;

function publishedRefreshPageKey(entry: WikiEntry): string | null {
  if (!entry.published) return null;
  const pageKey = Array.isArray(entry.published.from)
    ? entry.published.from.find(
        (source) => source?.binding_kind === "wiki_page",
      )?.page_key
    : undefined;
  if (!pageKey || pageKey === "index.md" || pageKey.endsWith("/index.md")) {
    return null;
  }
  return validRefreshPageKeyPattern.test(pageKey) ? pageKey : null;
}

/** The generated Wiki: Daily reports and the page collections. While a
 * refresh runs, the pages it has written appear in their collections. */
function WikiOverview({
  refresh,
  tenantId,
}: {
  refresh: WikiRefreshStatus;
  tenantId: string;
}) {
  const { preview, refreshing } = refresh;
  const isSimpleMode = useInterfaceMode()?.simple ?? false;
  const navigate = useNavigate();
  const collections = useWikiCollectionPages(tenantId);
  const display = useWikiDisplayState(tenantId);
  const pageHrefs = useWikiPageHrefs(tenantId);
  const nodes = useWikiGraphNodes(tenantId, refresh.hasPublishedWiki);
  const reports = usePeriodReports(tenantId, "daily");
  const previews = useMemo(() => wikiPreviewPages(preview), [preview]);
  const featured = useWikiLiveFocus(previews);
  const anotherMe = useAnotherMeActorId(tenantId);
  const pageRefresh = useRequestWikiRefresh(tenantId);
  const [prevTenantId, setPrevTenantId] = useState(tenantId);
  const [refreshingPageTitle, setRefreshingPageTitle] = useState<string | null>(
    null,
  );
  const [query, setQuery] = useState("");
  const [activeResultIndex, setActiveResultIndex] = useState(-1);
  const searchResultsId = useId();
  const searchBodies = useRef(
    new Map<string, { source: string; text: string }>(),
  );
  if (prevTenantId !== tenantId) {
    setPrevTenantId(tenantId);
    setQuery("");
    setActiveResultIndex(-1);
    setRefreshingPageTitle(null);
  }
  useEffect(() => {
    searchBodies.current.clear();
  }, [tenantId]);
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const base = `/t/${encodeURIComponent(tenantId)}/library/wiki`;
  const documentPath = (page: TeamHubDocument) =>
    `/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(page.id)}`;
  const daily = [...(reports.data ?? [])]
    .filter(reportDate)
    .sort((a, b) => (reportDate(b) ?? "").localeCompare(reportDate(a) ?? ""));
  const { recall } = recallForToday(daily);
  const dailyEntries = recall
    ? daily.filter((entry) => reportDate(entry) !== recall.day)
    : daily;
  const projects = collections.entries("projects", previews);
  const topics = collections.entries("topics", previews);
  const adrs = collections.entries("adrs", previews);
  const runbooks = collections.entries("runbooks", previews);
  const ideas = collections.entries("ideas", previews);
  const people = collections.entries("contacts", previews);
  const companies = collections.entries("clients", previews);
  const description = (entry: WikiEntry) =>
    entry.preview
      ? entry.preview.description
      : nodes.get(entry.key)?.description;
  const subtitle = (entry: WikiEntry) =>
    description(entry) ||
    (entry.published ? editedLabel(entry.published, locale) : "");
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
  const hybridSearch = useWikiHybridSearch({
    enabled: Boolean(needle) && !collections.error,
    query: needle,
    tenantId,
  });
  const localSearchItems: WikiLocalSearchItem[] = needle
    ? (
        [
          { collection: "projects", entries: projects },
          { collection: "topics", entries: topics },
          { collection: "adrs", entries: adrs },
          { collection: "runbooks", entries: runbooks },
          { collection: "ideas", entries: ideas },
          { collection: "contacts", entries: people },
          { collection: "clients", entries: companies },
        ] as const
      ).flatMap((group) =>
        group.entries.flatMap((entry) => {
          const match = matchWikiPage(
            {
              body: bodyText(entry),
              description: description(entry) ?? "",
              title: entryName(entry),
            },
            needle,
          );
          if (!match) return [];
          return [
            {
              collection: group.collection,
              href: entry.published
                ? documentPath(entry.published)
                : wikiPreviewPath(tenantId, entry.preview.path),
              key: entry.key,
              snippet: match.snippet ?? subtitle(entry),
              title: entryName(entry),
            },
          ];
        }),
      )
    : [];
  const mergedSearch = needle
    ? mergeWikiSearchResults({
        isHidden: (normalizedKey) =>
          isWikiPageHidden(display.decisions, normalizedKey),
        labelForCollection: (collection) =>
          isWikiCollection(collection)
            ? t(wikiCollections[collection].label)
            : formatWikiCollectionSlug(collection) || t(m.otherPages),
        localItems: localSearchItems,
        resolveServerHref: (hit) => {
          const key = normalizeWikiSearchKey(hit.page_key);
          return (
            pageHrefs.get(key) ??
            (hit.document_id
              ? wikiDocumentPath(tenantId, hit.document_id)
              : undefined)
          );
        },
        serverHits: hybridSearch.hits,
      })
    : { flatItems: [], groups: [], totalMatches: 0 };
  const searchGroups = mergedSearch.groups;
  const flatSearchItems = mergedSearch.flatItems;
  const totalMatches = mergedSearch.totalMatches;
  const resultIndexByKey = new Map(
    flatSearchItems.map((item, index) => [item.key, index]),
  );
  const clampedActiveIndex =
    activeResultIndex >= 0 && activeResultIndex < flatSearchItems.length
      ? activeResultIndex
      : -1;

  const searchModeBadge = hybridSearch.loading
    ? { isHybrid: false, label: t(m.searchingSemantics) }
    : hybridSearch.mode === "hybrid"
      ? {
          isHybrid: true,
          label: t(
            hybridSearch.reranked
              ? m.searchModeHybridReranked
              : m.searchModeHybrid,
          ),
        }
      : hybridSearch.mode === "lexical"
        ? { isHybrid: false, label: t(m.searchModeLexical) }
        : { isHybrid: false, label: t(m.searchModeLocal) };
  const card = { description, documentPath, tenantId };
  const status = (empty: Message<string>) =>
    collections.error ? (
      <p role="alert" className="wiki-card-note">
        {t(m.pagesUnavailable)}
      </p>
    ) : refreshing ? null : (
      <p className="wiki-card-note">{t(empty)}</p>
    );

  const requestPageRefresh = (entry: WikiEntry) => {
    const pageKey = publishedRefreshPageKey(entry);
    if (!pageKey) return;
    setRefreshingPageTitle(entryName(entry));
    pageRefresh.mutate({ pageKeys: [pageKey] });
  };
  const pageRefreshFeedback = pageRefresh.error
    ? pageRefresh.error.message || t(m.refreshCouldNotStart)
    : pageRefresh.isPending || refreshing
      ? null
      : pageRefresh.data && refreshingPageTitle
        ? t(m.refreshPageOutcome, {
            outcome: t(
              resolveWikiRefreshOutcomeMessage(pageRefresh.data.outcome, true),
            ),
            title: refreshingPageTitle,
          })
        : null;
  // Nothing written and nothing being written: show what will appear here.
  const nothingYet =
    !refreshing &&
    !collections.error &&
    reports.isSuccess &&
    daily.length === 0 &&
    [projects, topics, adrs, runbooks, ideas, people, companies].every(
      (items) => !items.length,
    );
  const overviewPending =
    collections.pending !== false || reports.isPending || refresh.statusPending;

  return (
    <>
      <div className="landing-notices">
        <WikiRefreshBanner {...refresh} agentActorId={anotherMe} />
        <WikiRefreshDiagnosticsBar
          diagnostics={refresh.diagnostics}
          failed={refresh.failed}
          failureReason={refresh.failureReason}
          refreshing={refreshing}
          tenantId={tenantId}
        />
        <WikiProposalsPanel pageHrefs={pageHrefs} tenantId={tenantId} />
        {pageRefreshFeedback ? (
          <p
            className="mb-4 text-xs text-app-muted"
            role={pageRefresh.error ? "alert" : "status"}
          >
            {pageRefreshFeedback}
          </p>
        ) : null}
        {refreshing && previews.length > 0 ? (
          <p className="mb-6">
            <Link
              className="text-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              to={`${base}/writing`}
            >
              {t(m.readPagesWrittenSoFar, { count: previews.length })}
            </Link>
          </p>
        ) : null}
        {refreshing && featured ? (
          <WikiLiveWriting
            count={previews.length}
            page={featured}
            tenantId={tenantId}
          />
        ) : null}
      </div>
      <RecentWikiPagesStrip tenantId={tenantId} />
      {overviewPending ? null : <DreamCurationCard tenantId={tenantId} />}
      {overviewPending || nothingYet ? null : (
        <label className="mb-5 flex h-9 w-full items-center gap-2 rounded-lg border border-app-border bg-app-surface px-3 text-app-muted transition-colors hover:border-app-border-strong focus-within:border-app-ink focus-within:ring-2 focus-within:ring-app-focus/40">
          <Icon icon={Search01Icon} size={14} />
          <input
            aria-activedescendant={
              clampedActiveIndex >= 0
                ? `${searchResultsId}-item-${clampedActiveIndex}`
                : undefined
            }
            aria-label={t(m.searchWikiPages)}
            className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-app-placeholder"
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveResultIndex(-1);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
                setActiveResultIndex(-1);
                return;
              }
              if (!needle || flatSearchItems.length === 0) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveResultIndex((current) =>
                  current < flatSearchItems.length - 1 ? current + 1 : 0,
                );
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveResultIndex((current) =>
                  current > 0 ? current - 1 : flatSearchItems.length - 1,
                );
                return;
              }
              if (event.key === "Enter" && clampedActiveIndex >= 0) {
                const target = flatSearchItems[clampedActiveIndex];
                if (target) {
                  event.preventDefault();
                  void navigate(target.href);
                }
              }
            }}
            placeholder={t(m.searchWikiPlaceholder)}
            role="searchbox"
            type="text"
            value={query}
          />
          {query ? (
            <button
              aria-label={t(m.clearSearch)}
              className="flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => {
                setQuery("");
                setActiveResultIndex(-1);
              }}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          ) : null}
        </label>
      )}
      {needle ? (
        <section
          aria-label={t(m.searchResults)}
          className="flex flex-col gap-6 pt-1"
        >
          {totalMatches === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-app-border bg-card py-12 text-center">
              <p className="text-sm text-app-muted">
                {t(m.noPagesMatch, { query: needle })}
              </p>
              <span
                className="inline-flex items-center gap-1 rounded-md border border-app-border bg-muted/60 px-2 py-0.5 text-xs text-app-muted"
                role="status"
              >
                <span>{searchModeBadge.label}</span>
              </span>
              <Button
                onClick={() => {
                  setQuery("");
                  setActiveResultIndex(-1);
                }}
                size="compact"
                tone="secondary"
              >
                {t(m.clearSearch)}
              </Button>
            </div>
          ) : (
            <>
              <div
                className="flex flex-wrap items-center justify-between gap-2 text-sm text-app-muted"
                role="status"
              >
                <span>
                  {t(m.searchMatchesAcross, {
                    matches: t(m.searchMatchCount, { count: totalMatches }),
                    collections: t(m.searchCollectionCount, {
                      count: searchGroups.length,
                    }),
                  })}
                </span>
                <span
                  className={
                    searchModeBadge.isHybrid
                      ? "inline-flex items-center gap-1 rounded-md border border-app-border bg-accent/60 px-2 py-0.5 text-xs font-medium text-app-ink"
                      : "inline-flex items-center gap-1 rounded-md border border-app-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-app-muted"
                  }
                  data-wiki-search-mode={hybridSearch.mode}
                >
                  <span>{searchModeBadge.label}</span>
                </span>
              </div>
              {searchGroups.map((group) => (
                <section aria-label={group.label} key={group.collection}>
                  <h2 className="landing-section-title mb-3">
                    {group.label}
                    <span className="ml-2 inline-flex rounded bg-muted px-1.5 py-0.5 align-middle font-mono text-xs font-medium text-muted-foreground tabular-nums">
                      {group.matches.length}
                    </span>
                  </h2>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {group.matches.map((item) => {
                      const flatIndex = resultIndexByKey.get(item.key) ?? -1;
                      const isActive =
                        flatIndex >= 0 && flatIndex === clampedActiveIndex;
                      return (
                        <Link
                          className={
                            isActive
                              ? "wiki-entity-card ring-2 ring-app-focus bg-accent/60"
                              : "wiki-entity-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                          }
                          data-active-result={isActive ? "true" : undefined}
                          id={
                            flatIndex >= 0
                              ? `${searchResultsId}-item-${flatIndex}`
                              : undefined
                          }
                          key={item.key}
                          onMouseEnter={() => {
                            if (flatIndex >= 0) setActiveResultIndex(flatIndex);
                          }}
                          to={item.href}
                        >
                          <div className="flex min-w-0 items-center justify-between gap-2">
                            <span className="min-w-0 truncate text-sm font-medium text-foreground">
                              {item.title}
                            </span>
                            {item.matchSource === "semantic" ||
                            item.matchSource === "hybrid" ? (
                              <span className="inline-flex shrink-0 items-center rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                                {t(
                                  item.matchSource === "semantic"
                                    ? m.semanticMatchBadge
                                    : m.hybridMatchBadge,
                                )}
                              </span>
                            ) : null}
                          </div>
                          {item.heading ? (
                            <span className="mt-0.5 block truncate text-xs text-app-muted">
                              {item.heading}
                            </span>
                          ) : null}
                          {item.snippet ? (
                            <span className="mt-1 line-clamp-2 text-sm text-muted-foreground">
                              {item.snippet}
                            </span>
                          ) : null}
                        </Link>
                      );
                    })}
                  </div>
                </section>
              ))}
            </>
          )}
        </section>
      ) : overviewPending ? null : nothingYet ? (
        /* Until the pages, reports and Wiki status load it is unknown whether
           the intro or the cards belong here; drawing either first would
           flash. The intro keeps the cards' layout, each led by its section's
           cover. */
        <WikiOverviewIntro tenantId={tenantId} />
      ) : (
        <div className="wiki-overview">
          <DailyCard
            entries={dailyEntries}
            error={Boolean(reports.error)}
            locale={locale}
            onOpen={(day) =>
              void navigate(`${base}/graph?day=${encodeURIComponent(day)}`)
            }
            recall={recall}
            tenantId={tenantId}
            viewAll={`${base}/graph`}
          />
          <div className="wiki-overview-cards">
            <EntryCard
              {...card}
              empty={status(m.noProjects)}
              entries={projects}
              kind="projects"
              onRefreshPage={requestPageRefresh}
              refreshDisabled={refreshing || pageRefresh.isPending}
              title={t(m.projects)}
              to={`${base}/projects`}
            />
            <EntryCard
              {...card}
              empty={status(m.noTopics)}
              entries={topics}
              kind="topics"
              onRefreshPage={requestPageRefresh}
              refreshDisabled={refreshing || pageRefresh.isPending}
              title={t(m.topics)}
              to={`${base}/topics`}
            />
            <EntryCard
              {...card}
              empty={status(m.noPeople)}
              entries={people}
              kind="contacts"
              onRefreshPage={requestPageRefresh}
              refreshDisabled={refreshing || pageRefresh.isPending}
              title={t(m.people)}
              to={`${base}/contacts`}
            />
            <EntryCard
              {...card}
              empty={status(m.noCompanies)}
              entries={companies}
              kind="clients"
              onRefreshPage={requestPageRefresh}
              refreshDisabled={refreshing || pageRefresh.isPending}
              title={t(m.companies)}
              to={`${base}/clients`}
            />
            {!isSimpleMode || adrs.length > 0 ? (
              <EntryCard
                {...card}
                empty={status(m.noAdrs)}
                entries={adrs}
                kind="adrs"
                onRefreshPage={requestPageRefresh}
                refreshDisabled={refreshing || pageRefresh.isPending}
                title={t(m.adrs)}
                to={`${base}/adrs`}
              />
            ) : null}
            {!isSimpleMode || runbooks.length > 0 ? (
              <EntryCard
                {...card}
                empty={status(m.noRunbooks)}
                entries={runbooks}
                kind="runbooks"
                onRefreshPage={requestPageRefresh}
                refreshDisabled={refreshing || pageRefresh.isPending}
                title={t(m.runbooks)}
                to={`${base}/runbooks`}
              />
            ) : null}
            <EntryCard
              {...card}
              empty={status(m.noIdeas)}
              entries={ideas}
              kind="ideas"
              onRefreshPage={requestPageRefresh}
              refreshDisabled={refreshing || pageRefresh.isPending}
              title={t(m.ideas)}
              to={`${base}/ideas`}
            />
          </div>
        </div>
      )}
    </>
  );
}

/** Newest first; the rest are a "View all" away. */
const DAILY_ROW_LIMIT = 5;
const ENTRY_ROW_LIMIT = 3;

/**
 * The latest reports, each dated as Meetings dates a day: the newest in full
 * with what comes next, earlier days in two lines.
 */
function DailyCard({
  entries,
  error,
  locale,
  onOpen,
  recall,
  tenantId,
  viewAll,
}: {
  entries: TeamHubMemoryEntry[];
  error: boolean;
  locale: string;
  onOpen: (day: string) => void;
  recall?: MemoryRecall;
  tenantId: string;
  viewAll: string;
}) {
  const t = useT();
  const lifeAlchemyEnabled = useExperimentalFeature("life-alchemy");
  // The buttons are named for what they open; the summaries describe them.
  const summaryId = useId();
  // The list leaves out each report's body, where the newest one's "Next"
  // is, so that report alone is read in full; earlier days need only their
  // summary.
  const newest = entries[0];
  const newestReport = usePeriodReport(
    tenantId,
    "daily",
    newest ? reportDate(newest)! : "",
    newest,
    Boolean(newest && !newest.content),
  );
  return (
    <section className="wiki-card wiki-daily">
      <WikiCardHeader title={t(m.dailyReport)} />
      {error ? (
        <p role="alert" className="wiki-card-note">
          {t(m.reportsUnavailable)}
        </p>
      ) : entries.length || recall ? (
        <>
          {recall ? (
            <div className="px-8 pb-2">
              <OnThisDayRecall
                onOpen={() => onOpen(recall.day)}
                recall={recall}
                tenantId={tenantId}
              />
            </div>
          ) : null}
          {entries.length ? (
            <div className="wiki-card-rows">
              {entries.slice(0, DAILY_ROW_LIMIT + 1).map((entry, index) => {
                const day = reportDate(entry)!;
                const latest = index === 0;
                const report = parseDailyReport(
                  latest ? (newestReport.data ?? entry) : entry,
                  t,
                );
                const row = (
                  <button
                    aria-describedby={`${summaryId}-${day}`}
                    aria-label={t(m.openDaily, { day })}
                    className="wiki-card-row"
                    data-latest={latest ? "" : undefined}
                    key={entry.id}
                    onClick={() => onOpen(day)}
                    type="button"
                  >
                    <span
                      className="meeting-date-tile"
                      data-today={latest ? "" : undefined}
                      title={formatReportDay(day, locale)}
                    >
                      <span>{formatMeetingWeekday(day, locale)}</span>
                      <span>{Number(day.slice(8))}</span>
                    </span>
                    <span className="wiki-card-text" id={`${summaryId}-${day}`}>
                      <span className="wiki-daily-summary">
                        {report.summary}
                      </span>
                      {latest && report.next ? (
                        <span className="wiki-card-desc">
                          <strong>{t(m.next)}</strong> {report.next}
                        </span>
                      ) : null}
                    </span>
                  </button>
                );
                return index === DAILY_ROW_LIMIT ? (
                  <WikiCardPeek key={entry.id}>{row}</WikiCardPeek>
                ) : (
                  row
                );
              })}
            </div>
          ) : null}
        </>
      ) : (
        <p className="wiki-card-note">{t(m.noDailyReports)}</p>
      )}
      {lifeAlchemyEnabled ? (
        <Link
          className="wiki-alchemy-teaser mx-8 mt-3"
          to={`/t/${encodeURIComponent(tenantId)}/library/life-alchemy`}
        >
          <span className="min-w-0 flex-1">
            <span className="wiki-alchemy-teaser-title">
              {t(m.ticketStubsTeaserTitle)}
            </span>
            <span className="wiki-alchemy-teaser-sub">
              {t(m.ticketStubsTeaserSubtitle)}
            </span>
          </span>
          <Icon
            className="shrink-0 opacity-70"
            icon={ArrowRight02Icon}
            size={14}
          />
        </Link>
      ) : null}
      {entries.length || recall ? (
        <WikiCardMore section={t(m.dailyReport)} to={viewAll} />
      ) : null}
    </section>
  );
}

/** A collection's card: its first pages, each opening the page. */
function EntryCard({
  description,
  documentPath,
  empty,
  entries,
  kind,
  onRefreshPage,
  refreshDisabled,
  tenantId,
  title,
  to,
}: {
  description: (entry: WikiEntry) => string | undefined;
  documentPath: (page: TeamHubDocument) => string;
  empty: ReactNode;
  entries: WikiEntry[];
  kind: WikiCollection;
  onRefreshPage?: (entry: WikiEntry) => void;
  refreshDisabled?: boolean;
  tenantId: string;
  title: string;
  to: string;
}) {
  const t = useT();
  return (
    <section className="wiki-card">
      <WikiCardHeader title={title} />
      {entries.length ? (
        <div className="wiki-card-rows">
          {entries.slice(0, ENTRY_ROW_LIMIT + 1).map((entry, index) => {
            const name = entryName(entry);
            const desc = description(entry);
            const tone = entityTone(kind, index);
            const isPeek = index === ENTRY_ROW_LIMIT;
            const canRefresh =
              !isPeek &&
              Boolean(publishedRefreshPageKey(entry) && onRefreshPage);
            const rowContent = (
              <>
                {kind === "contacts" ? (
                  <span
                    aria-hidden="true"
                    className={`wiki-card-avatar ${tone.avatar}`}
                  >
                    {initials(name)}
                  </span>
                ) : (
                  <span
                    aria-hidden="true"
                    className={`wiki-card-icon ${tone.ink}`}
                  >
                    <Icon icon={wikiRowIcons[kind]} size={20} />
                  </span>
                )}
                <span className="wiki-card-text">
                  <span className="wiki-card-name">{name}</span>
                  {desc ? <span className="wiki-card-desc">{desc}</span> : null}
                </span>
              </>
            );
            const row =
              canRefresh && onRefreshPage ? (
                <div className="group relative flex min-w-0" key={entry.key}>
                  <WikiEntryLink
                    className="wiki-card-row min-w-0 flex-1 pr-10"
                    documentPath={documentPath}
                    entry={entry}
                    tenantId={tenantId}
                  >
                    {rowContent}
                  </WikiEntryLink>
                  <button
                    aria-label={t(m.refreshPage, { title: name })}
                    className="absolute top-1/2 right-0 flex size-8 min-h-8 min-w-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-foreground focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
                    data-voice-risk="never"
                    disabled={refreshDisabled}
                    onClick={() => onRefreshPage(entry)}
                    title={t(m.refreshPage, { title: name })}
                    type="button"
                  >
                    <Icon icon={RefreshIcon} size={12} />
                  </button>
                </div>
              ) : (
                <WikiEntryLink
                  className="wiki-card-row min-w-0"
                  documentPath={documentPath}
                  entry={entry}
                  key={entry.key}
                  tenantId={tenantId}
                >
                  {rowContent}
                </WikiEntryLink>
              );
            return isPeek ? (
              <WikiCardPeek key={entry.key}>{row}</WikiCardPeek>
            ) : (
              row
            );
          })}
        </div>
      ) : (
        empty
      )}
      {entries.length ? <WikiCardMore section={title} to={to} /> : null}
    </section>
  );
}

/**
 * The first row past a card's limit, its top edge only and fading out, as
 * Library's Recent row lets the next card peek in: it says there is more
 * without a number. Shown, not used, so it is out of the tab order.
 */
function WikiCardPeek({ children }: { children: ReactNode }) {
  return (
    <div aria-hidden="true" className="wiki-card-peek" inert>
      {children}
    </div>
  );
}

/** A card's way to its whole section. */
function WikiCardMore({ section, to }: { section: string; to: string }) {
  const t = useT();
  return (
    <div className="wiki-card-footer">
      <Link
        aria-label={t(a11y.viewAllSectionTarget, { section })}
        className="wiki-card-more focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        to={to}
      >
        {t(m.viewAll)}
        <Icon icon={ArrowRight01Icon} size={14} />
      </Link>
    </div>
  );
}

export function entryName(entry: WikiEntry) {
  return entry.preview ? entry.preview.name : pageName(entry.published);
}

/** A card opens its page: the published Document, or the page the running
 * refresh is writing, in the same page layout. */
export function WikiEntryLink({
  children,
  className,
  documentPath,
  entry,
  tenantId,
}: {
  children: ReactNode;
  className: string;
  documentPath: (page: TeamHubDocument) => string;
  entry: WikiEntry;
  tenantId: string;
}) {
  return (
    <Link
      className={className}
      to={
        entry.published
          ? documentPath(entry.published)
          : wikiPreviewPath(tenantId, entry.preview.path)
      }
    >
      {children}
    </Link>
  );
}

export function WikiBack() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const t = useT();
  return (
    <Link
      aria-label={t(m.backToWiki)}
      className="wiki-back"
      to={`/t/${encodeURIComponent(tenantId)}/library/wiki?tab=wiki`}
    >
      <Icon icon={ArrowLeft02Icon} size={16} />
      {t(commonMessages.back)}
    </Link>
  );
}
