import "./wiki-home-page.css";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft02Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  Briefcase01Icon,
  Building03Icon,
  BulbIcon,
  Cancel01Icon,
  ChartRelationshipIcon,
  Compass01Icon,
  Search01Icon,
  SidebarLeft01Icon,
  SparklesIcon,
  Tag01Icon,
  UserGroupIcon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { showToast } from "@/components/ui/toast-store";
import { isShortcutKeyEvent } from "@/lib/keyboard-shortcut";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import {
  secondaryNavigationHeaderClass,
  secondaryNavigationTitleClass,
} from "@/components/ui/secondary-navigation";
import { useWorkspaceTree } from "@/features/library/workspace-tree";
import {
  WORKSPACE_HEADING_ICON_SIZE,
  WORKSPACE_TREE_CHEVRON_SIZE,
  workspaceNavRowClass,
  workspaceNavRowCurrentClass,
  workspaceNavRowIdleClass,
} from "@/features/library/workspace-sidebar-styles";
import { useLibraryTreeState } from "@/features/library/use-library-tree-state";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { documentQueryOptions } from "@/features/rooms/room-queries";
import {
  scrollAndHighlightRevealedElement,
  subscribeRevealCurrent,
  useHasUnifiedSidebarToggle,
} from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { HighlightedText } from "@/features/search/search-highlight";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { formatSafeUiError } from "@/lib/safe-error-detail";
import { useWikiDocuments } from "./knowledge-sidebar-trees";
import {
  isWikiCollection,
  isWikiPageHidden,
  useWikiDisplayState,
  wikiCollection,
  wikiCollections,
  wikiPageKey,
  wikiPagePath,
  type WikiCollection,
} from "./wiki-display-state";
import { wikiDocumentPath, wikiPreviewPath } from "./wiki-routes";
import { seedWikiDocumentQuery } from "./wiki-document-links";
import { wikiPreviewPages } from "./wiki-preview-pages";
import { usePersonalWikiRefresh } from "./wiki-refresh";
import { usePendingWikiProposalsCount } from "./wiki-proposals-panel";
import { filterWikiEntries } from "./wiki-title-filter";
import { useRecordRecentWikiPage } from "./use-recent-wiki-pages";
import {
  WikiHiddenPagesDisclosure,
  type HiddenWikiPageItem,
} from "./wiki-hidden-pages";
import { libraryMessages } from "@/features/library/library.messages";
import { wikiMessages as m } from "./wiki.messages";

const entries = [
  { id: "profile", label: m.profileTab, icon: UserIcon },
  { id: "graph", label: m.knowledgeGraph, icon: ChartRelationshipIcon },
  {
    id: "projects",
    label: wikiCollections.projects.label,
    icon: Briefcase01Icon,
  },
  { id: "topics", label: wikiCollections.topics.label, icon: Tag01Icon },
  { id: "adrs", label: wikiCollections.adrs.label, icon: Compass01Icon },
  {
    id: "runbooks",
    label: wikiCollections.runbooks.label,
    icon: BookOpen01Icon,
  },
  { id: "ideas", label: wikiCollections.ideas.label, icon: BulbIcon },
  {
    id: "contacts",
    label: wikiCollections.contacts.label,
    icon: UserGroupIcon,
  },
  { id: "clients", label: wikiCollections.clients.label, icon: Building03Icon },
] as const;
// Rows reuse the Library sidebar's row tokens (30px, 14px/18px, grey idle
// tone, grey pill when current) so both sidebars match. Touch
// screens keep the 44px target.
function rowClass(current: boolean) {
  return `${workspaceNavRowClass} max-sm:min-h-11 ${current ? workspaceNavRowCurrentClass : workspaceNavRowIdleClass}`;
}

/** The row's single line: the file name without its Markdown extension. */
function pageRowTitle(page: { title: string }) {
  return page.title.replace(/\.md$/i, "");
}

export function WikiDirectory({
  tenantId,
  onCollapse,
  onFileOpen,
  onNavigate,
}: {
  tenantId: string;
  onCollapse?: () => void;
  onFileOpen?: () => void;
  /** Survives sidebar unmount when hiding the open page navigates away. */
  onNavigate?: (to: string) => void;
}) {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const isSimpleMode = useInterfaceMode()?.simple ?? false;
  const location = useLocation();
  const workspaceTree = useWorkspaceTree();
  const navigate = useNavigate();
  const { documentId } = useParams();
  const [searchParams] = useSearchParams();
  // A page the running refresh has not published opens on its preview route.
  const previewPath = location.pathname.endsWith("/wiki-preview")
    ? (searchParams.get("page") ?? "")
    : null;
  const refresh = usePersonalWikiRefresh(tenantId);
  const pendingProposalsCount = usePendingWikiProposalsCount(tenantId);
  const previews = useMemo(
    () => wikiPreviewPages(refresh.preview),
    [refresh.preview],
  );
  const [animateNavigation, setAnimateNavigation] = useState(false);
  const base = `/t/${encodeURIComponent(tenantId)}/library/wiki`;
  const documents = useWikiDocuments(tenantId);
  const document = useQuery({
    ...documentQueryOptions(client, tenantId, documentId ?? ""),
    enabled: Boolean(documentId),
  });
  // The open page's own query names it, so recording an open needs no request.
  const opened = document.data;
  useRecordRecentWikiPage(
    opened
      ? {
          id: opened.id,
          name: pageRowTitle(opened),
          path: wikiDocumentPath(tenantId, opened.id),
          tenantId,
        }
      : undefined,
  );
  const [locked, setLocked] = useLibraryTreeState<WikiCollection | null>(
    tenantId,
    "wiki-directory",
    () => null,
  );
  const routed = location.pathname.slice(base.length + 1).split("/")[0] ?? "";
  // An open page lists its own collection, so following a link into another
  // collection never leaves the page missing from the list; the choice made
  // on the directory holds only while that page loads.
  const previewCollection = previewPath?.split("/")[0] ?? "";
  const collection = isWikiCollection(routed)
    ? routed
    : previewPath !== null
      ? isWikiCollection(previewCollection)
        ? previewCollection
        : locked
      : documentId
        ? document.data
          ? wikiCollection(document.data)
          : locked
        : null;
  const display = useWikiDisplayState(tenantId);
  const clientQuery = useQueryClient();
  const allWikiPages =
    documents.data?.pages
      .flatMap((page) => (Array.isArray(page?.items) ? page.items : []))
      .filter(
        (page) =>
          Array.isArray(page?.from) &&
          page.from.some((source) => source?.binding_kind === "wiki_page") &&
          !/\/index\.md$/i.test(wikiPagePath(page)),
      ) ?? [];
  const collectionPages = allWikiPages.filter(
    (page) => wikiCollection(page) === collection,
  );
  const pages = collectionPages.filter(
    (page) => !isWikiPageHidden(display.decisions, wikiPagePath(page)),
  );
  const hiddenPages: HiddenWikiPageItem[] = (
    collection ? collectionPages : allWikiPages
  )
    .filter((page) => isWikiPageHidden(display.decisions, wikiPagePath(page)))
    .map((page) => {
      const path = wikiPagePath(page);
      const key = wikiPageKey(path);
      const rawState = display.decisions[key];
      return {
        key,
        path,
        state: rawState === "archived" ? "archived" : "hidden",
        title: pageRowTitle(page),
      };
    });
  const pageKeys = new Set(
    pages.map((page) => wikiPageKey(wikiPagePath(page))),
  );
  // Pages being written that are not published yet, listed after the
  // published pages of the same collection.
  const newPages = previews.filter(
    (page) =>
      page.collection === collection &&
      !pageKeys.has(page.key) &&
      !isWikiPageHidden(display.decisions, page.key),
  );
  const previewKey = previewPath === null ? null : wikiPageKey(previewPath);
  // The filter belongs to the collection it was typed in, so switching
  // collections starts from the full list instead of hiding the new one behind
  // a stale query.
  const [filter, setFilter] = useState<{
    collection: WikiCollection | null;
    text: string;
  }>({ collection: null, text: "" });
  const [hiddenNotice, setHiddenNotice] = useState<{
    collection: WikiCollection;
    path: string;
    title: string;
  } | null>(null);
  const filterText = filter.collection === collection ? filter.text : "";
  const clearFilter = () => setFilter({ collection, text: "" });
  // Slash opens the filter field without reaching for the pointer, unless the
  // keystroke belongs to a field, a dialog, or an IME composition.
  const filterRef = useRef<HTMLInputElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const hasUnifiedToggle = useHasUnifiedSidebarToggle();
  useEffect(() => {
    function onShortcut(event: KeyboardEvent) {
      if (event.key !== "/" || !isShortcutKeyEvent(event)) return;
      const input = filterRef.current;
      if (!input) return;
      // Browsers with quick-find would otherwise search the page instead.
      event.preventDefault();
      input.focus();
    }
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  const [revealSeq, setRevealSeq] = useState(0);
  useEffect(() => {
    return subscribeRevealCurrent("wiki", (event) => {
      setFilter({ collection, text: "" });
      setRevealSeq(event.seq);
    });
  }, [collection]);
  useEffect(() => {
    if (revealSeq === 0) return;
    const target =
      navRef.current?.querySelector<HTMLElement>('[aria-current="page"]') ??
      null;
    scrollAndHighlightRevealedElement(target);
  }, [revealSeq]);
  const visiblePages = filterWikiEntries(pages, filterText, pageRowTitle);
  const visibleNewPages = filterWikiEntries(
    newPages,
    filterText,
    (page) => page.name,
  );
  const hasEngineeringCollectionContent = (id: "adrs" | "runbooks") =>
    allWikiPages.some(
      (page) =>
        wikiCollection(page) === id &&
        !isWikiPageHidden(display.decisions, wikiPagePath(page)),
    ) ||
    previews.some(
      (page) =>
        page.collection === id &&
        !isWikiPageHidden(display.decisions, page.key),
    );
  const visibleDirectoryEntries = !isSimpleMode
    ? entries
    : entries.filter((entry) => {
        if (entry.id === "adrs" || entry.id === "runbooks") {
          return (
            routed === entry.id || hasEngineeringCollectionContent(entry.id)
          );
        }
        return true;
      });
  const filtering = filterText.trim() !== "";
  return (
    <>
      <header
        className={`${secondaryNavigationHeaderClass} sticky top-0 z-10 bg-app-surface`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {collection ? (
            <button
              aria-label={t(m.backToWiki)}
              className="flex size-8 max-sm:size-11 shrink-0 items-center justify-center rounded-md text-app-muted hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              onClick={() => {
                setAnimateNavigation(true);
                setLocked(null);
                workspaceTree.setOpen(workspaceTree.open, base);
                // Pages are listed on the Wiki tab; the bare address opens Profile.
                void navigate(`${base}?tab=wiki`);
              }}
              type="button"
            >
              <Icon icon={ArrowLeft02Icon} size={16} />
            </button>
          ) : null}
          <h2 className={secondaryNavigationTitleClass}>
            {t(collection ? wikiCollections[collection].label : m.title)}
          </h2>
        </div>
        {onCollapse && !hasUnifiedToggle ? (
          <button
            aria-label={t(libraryMessages.hideWikiSidebar)}
            className="hidden size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus sm:inline-flex"
            data-voice-close
            onClick={onCollapse}
            title={t(libraryMessages.hideWikiSidebar)}
            type="button"
          >
            <Icon icon={SidebarLeft01Icon} size={15} />
          </button>
        ) : null}
      </header>
      <nav
        key={collection ?? "root"}
        aria-label={t(
          collection ? wikiCollections[collection].files : m.directory,
        )}
        className={`space-y-0.5 pt-2 ${animateNavigation ? (collection ? "wiki-directory-forward" : "wiki-directory-back") : ""}`}
        ref={navRef}
      >
        {!collection ? (
          <>
            {pendingProposalsCount > 0 ? (
              <Link
                className={rowClass(
                  location.pathname === base &&
                    searchParams.get("tab") === "wiki",
                )}
                onClick={() => {
                  setLocked(null);
                  onFileOpen?.();
                }}
                to={`${base}?tab=wiki`}
              >
                <Icon
                  className="shrink-0 text-app-ink"
                  icon={SparklesIcon}
                  size={WORKSPACE_HEADING_ICON_SIZE}
                />
                <span className="min-w-0 flex-1 truncate">
                  {t(m.proposalsSidebarEntry)}
                </span>
                <span className="shrink-0 rounded-full border border-app-border bg-app-surface-soft px-1.5 py-0.5 text-[11px] font-medium leading-none text-app-ink tabular-nums">
                  {pendingProposalsCount}
                </span>
              </Link>
            ) : null}
            {visibleDirectoryEntries.map((entry) => {
              const current =
                location.pathname ===
                (entry.id === "profile" ? base : `${base}/${entry.id}`);
              return (
                <Link
                  key={entry.id}
                  className={rowClass(current)}
                  aria-current={current ? "page" : undefined}
                  to={entry.id === "profile" ? base : `${base}/${entry.id}`}
                  onClick={() => {
                    if (isWikiCollection(entry.id)) {
                      setAnimateNavigation(true);
                      setLocked(entry.id);
                    } else setLocked(null);
                    onFileOpen?.();
                  }}
                >
                  <Icon
                    icon={entry.icon}
                    className={current ? "shrink-0" : "shrink-0 text-app-muted"}
                    size={WORKSPACE_HEADING_ICON_SIZE}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {t(entry.label)}
                  </span>
                  {entry.id !== "profile" && entry.id !== "graph" ? (
                    <Icon
                      icon={ArrowRight01Icon}
                      className="shrink-0 text-app-muted"
                      size={WORKSPACE_TREE_CHEVRON_SIZE}
                    />
                  ) : null}
                </Link>
              );
            })}
            <WikiHiddenPagesDisclosure
              className="mt-2"
              disabled={!display.ready}
              onRestore={(path) => display.restore(path)}
              onRestoreAll={(paths) => display.restoreMany(paths)}
              pages={hiddenPages}
            />
          </>
        ) : (
          <>
            {pages.length > 0 || newPages.length > 0 ? (
              <label
                className="select-pill mb-2 h-8 min-h-8 w-full cursor-text pr-1.5 focus-within:ring-2 focus-within:ring-app-focus"
                style={{ height: "2rem" }}
              >
                <Icon icon={Search01Icon} size={14} />
                <input
                  aria-label={t(m.filterCollection, {
                    label: t(wikiCollections[collection].label),
                  })}
                  className="min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-app-placeholder"
                  onChange={(event) =>
                    setFilter({ collection, text: event.target.value })
                  }
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229)
                      return;
                    if (event.key !== "Escape" || !filterText) return;
                    event.preventDefault();
                    clearFilter();
                    event.currentTarget.blur();
                  }}
                  placeholder={t(m.filterCollection, {
                    label: t(wikiCollections[collection].label),
                  })}
                  ref={filterRef}
                  role="searchbox"
                  type="text"
                  value={filterText}
                />
                {filterText ? (
                  <button
                    aria-label={t(m.clearCollectionFilter, {
                      label: t(wikiCollections[collection].label),
                    })}
                    className="flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                    onClick={clearFilter}
                    type="button"
                  >
                    <Icon icon={Cancel01Icon} size={12} />
                  </button>
                ) : null}
              </label>
            ) : null}
            {hiddenNotice && hiddenNotice.collection === collection ? (
              <div
                className="mb-2 flex items-center gap-1.5 rounded-lg border border-app-border bg-app-surface-soft px-2.5 py-1.5 text-xs text-app-muted"
                role="status"
              >
                <span className="min-w-0 truncate">
                  {t(m.hiddenPage, { title: hiddenNotice.title })}
                </span>
                <span aria-hidden="true" className="shrink-0">
                  ·
                </span>
                <button
                  className="shrink-0 font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  onClick={() => {
                    display.restore(hiddenNotice.path);
                    setHiddenNotice(null);
                  }}
                  type="button"
                >
                  {t(m.undo)}
                </button>
                <button
                  aria-label={t(m.dismissHiddenNotice)}
                  className="ml-auto flex size-8 shrink-0 items-center justify-center rounded-sm text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  data-voice-close
                  onClick={() => setHiddenNotice(null)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={12} />
                </button>
              </div>
            ) : null}
            {documents.isPending ? (
              <p className="px-2 py-2 text-sm text-app-muted">
                {t(m.loadingDocuments)}
              </p>
            ) : documents.error ? (
              <div
                role="alert"
                className="flex flex-col items-start gap-2 px-2 py-2 text-sm text-app-danger"
              >
                <p>
                  {formatSafeUiError(
                    documents.error,
                    t(m.documentsUnavailable),
                  )}
                </p>
                <Button
                  onClick={() => void documents.refetch()}
                  size="compact"
                  tone="secondary"
                >
                  {t(m.retryWiki)}
                </Button>
              </div>
            ) : pages.length === 0 &&
              newPages.length === 0 &&
              !documents.hasNextPage ? (
              <p className="px-2 py-2 text-sm text-app-muted">
                {t(
                  hiddenPages.length > 0
                    ? m.allPagesHidden
                    : wikiCollections[collection].noneGenerated,
                )}
              </p>
            ) : filtering &&
              visiblePages.length === 0 &&
              visibleNewPages.length === 0 ? (
              <p className="px-2 py-2 text-sm text-app-muted">
                {t(wikiCollections[collection].noMatch, {
                  query: filterText.trim(),
                })}
              </p>
            ) : null}
            {visiblePages.map((page) => (
              <div
                className="group wiki-generated-row flex min-w-0 items-center gap-1 [--row-reveal-fade:112px]"
                key={page.id}
              >
                <Link
                  className={`${rowClass(documentId === page.id || previewKey === wikiPageKey(wikiPagePath(page)))} min-w-0 flex-1`}
                  aria-current={
                    documentId === page.id ||
                    previewKey === wikiPageKey(wikiPagePath(page))
                      ? "page"
                      : undefined
                  }
                  to={`/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(page.id)}`}
                  onClick={() => {
                    seedWikiDocumentQuery(clientQuery, page);
                    onFileOpen?.();
                  }}
                >
                  <span className="truncate">
                    <HighlightedText
                      query={filterText.trim()}
                      text={pageRowTitle(page)}
                    />
                  </span>
                </Link>
                {display.decisions[wikiPageKey(wikiPagePath(page))] !==
                "keep" ? (
                  <div className="row-reveal-action wiki-display-actions flex shrink-0 gap-1">
                    <button
                      className="min-h-8 max-sm:min-h-11 max-sm:min-w-11 rounded-full bg-secondary px-2.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-primary/9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      disabled={!display.ready}
                      aria-label={t(m.keepPage, { title: page.title })}
                      type="button"
                      onClick={() => display.decide(wikiPagePath(page), "keep")}
                    >
                      {t(m.keep)}
                    </button>
                    <button
                      data-voice-close
                      className="min-h-8 max-sm:min-h-11 max-sm:min-w-11 rounded-full border border-app-border bg-app-surface px-2.5 text-xs font-medium text-app-muted transition-colors hover:border-app-border-strong hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
                      disabled={!display.ready}
                      aria-label={t(m.hidePage, { title: page.title })}
                      type="button"
                      onClick={() => {
                        const path = wikiPagePath(page);
                        const title = pageRowTitle(page);
                        display.decide(path, "hidden");
                        if (documentId === page.id) {
                          const returnPath = wikiDocumentPath(
                            tenantId,
                            page.id,
                          );
                          const restoreNavigate =
                            onNavigate ?? ((to: string) => void navigate(to));
                          showToast({
                            action: {
                              label: t(m.undo),
                              onClick: () => {
                                display.restore(path);
                                restoreNavigate(returnPath);
                              },
                            },
                            durationMs: 8_000,
                            message: t(m.hiddenPage, { title }),
                          });
                          void navigate(`${base}/${collection}`);
                        } else {
                          setHiddenNotice({
                            collection,
                            path,
                            title,
                          });
                        }
                      }}
                    >
                      {t(m.hide)}
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
            {visibleNewPages.map((page) => (
              <Link
                aria-current={previewKey === page.key ? "page" : undefined}
                className={`${rowClass(previewKey === page.key)} min-w-0`}
                key={page.key}
                onClick={() => onFileOpen?.()}
                to={wikiPreviewPath(tenantId, page.path)}
              >
                <span className="truncate">
                  <HighlightedText query={filterText.trim()} text={page.name} />
                </span>
              </Link>
            ))}
            <WikiHiddenPagesDisclosure
              className="mt-2"
              disabled={!display.ready}
              onRestore={(path) => display.restore(path)}
              onRestoreAll={(paths) => display.restoreMany(paths)}
              pages={hiddenPages}
            />
          </>
        )}
      </nav>
    </>
  );
}
