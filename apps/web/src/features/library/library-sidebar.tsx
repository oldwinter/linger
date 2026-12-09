import {
  ArrowLeft01Icon,
  Calendar03Icon,
  Folder01Icon,
  SidebarLeft01Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useParams, useSearchParams } from "react-router";

import {
  secondaryNavigationHeaderClass,
  secondaryNavigationTitleClass,
} from "@/components/ui/secondary-navigation";
import { useSecondaryNavigationWidth } from "@/components/ui/use-sidebar-width";
import {
  scrollAndHighlightRevealedElement,
  subscribeRevealCurrent,
  useHasUnifiedSidebarToggle,
} from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { MeetingsSidebarTree } from "@/features/wiki/knowledge-sidebar-trees";
import { useT } from "@/i18n/use-translation";

import { WikiDirectory } from "@/features/wiki/wiki-directory";

import { libraryMessages as m } from "./library.messages";
import {
  WORKSPACE_HEADING_ICON_SIZE,
  workspaceNavRowClass,
  workspaceNavRowCurrentClass,
  workspaceNavRowIdleClass,
} from "./workspace-sidebar-styles";

export type LibrarySection =
  | "my-documents"
  | "overview"
  | "shared-with-me"
  | "wiki";

/**
 * Persistent secondary sidebar for Library, Wiki, open Documents, and Meetings.
 * On Library home it lists quick views above the document and meeting trees;
 * beside an open Document it leads with Back to Library for quick switching.
 */
export function LibrarySidebar({
  active,
  backTo,
  children,
  id,
  mobileOpen = false,
  onCollapse,
  onMobileClose,
  onNavigate,
  holdsOpenFile = null,
  tenantId,
}: {
  active: LibrarySection | null;
  /** Where Back lands. A file inside a folder returns to that folder. */
  backTo?: string;
  children: ReactNode;
  id?: string;
  mobileOpen?: boolean;
  onCollapse?: () => void;
  onMobileClose?: () => void;
  /** Navigation callback owned by LibraryLayout so toast Undo survives sidebar unmount. */
  onNavigate?: (to: string) => void;
  /** The knowledge collection the routed file belongs to, if any. */
  holdsOpenFile?: "wiki" | null;
  tenantId: string;
}) {
  const t = useT();
  const location = useLocation();
  const params = useParams();
  const [searchParams] = useSearchParams();
  const sidebarRef = useRef<HTMLElement>(null);
  const hasUnifiedToggle = useHasUnifiedSidebarToggle();
  const wikiOnly = active === "wiki" || holdsOpenFile === "wiki";
  const onLibraryOverview = active === "overview" && !wikiOnly;
  const scrollKey = `linger:${wikiOnly ? "wiki" : "library"}-sidebar-scroll:${tenantId}`;
  const navigationWidth = useSecondaryNavigationWidth(tenantId);
  const baseLibraryPath = `/t/${encodeURIComponent(tenantId)}/library`;
  const onLibraryRoot = location.pathname === baseLibraryPath;
  const activeTab = searchParams.get("tab") ?? "owned";
  const activeDocumentId = params.documentId;
  const activeFolderId = params.folderId;

  const [revealSeq, setRevealSeq] = useState(0);
  useEffect(() => {
    if (wikiOnly) return;
    return subscribeRevealCurrent("library", (event) => {
      setRevealSeq(event.seq);
    });
  }, [wikiOnly]);
  useEffect(() => {
    if (wikiOnly || revealSeq === 0) return;
    const locateTarget = () => {
      const sidebar = sidebarRef.current;
      if (!sidebar) return null;
      const escapeId = (value: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(value)
          : value.replace(/["\\]/g, "\\$&");
      return (
        (activeDocumentId
          ? sidebar.querySelector<HTMLElement>(
              `[data-document-id="${escapeId(activeDocumentId)}"]`,
            )
          : null) ??
        (activeFolderId
          ? sidebar.querySelector<HTMLElement>(
              `[data-placement-id="${escapeId(activeFolderId)}"]`,
            )
          : null) ??
        sidebar.querySelector<HTMLElement>('[aria-current="page"]')
      );
    };
    const immediate = locateTarget();
    if (immediate) {
      scrollAndHighlightRevealedElement(immediate);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      scrollAndHighlightRevealedElement(locateTarget());
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeDocumentId, activeFolderId, revealSeq, wikiOnly]);

  useLayoutEffect(() => {
    const stored = Number(window.sessionStorage.getItem(scrollKey));
    const sidebar = sidebarRef.current;
    if (!Number.isFinite(stored) || stored <= 0 || !sidebar) return;
    const restore = () => {
      sidebar.scrollTop = stored;
      return sidebar.scrollTop >= stored - 1;
    };
    if (restore()) return;
    const observer = new MutationObserver(() => {
      if (restore()) observer.disconnect();
    });
    const stop = () => observer.disconnect();
    observer.observe(sidebar, { childList: true, subtree: true });
    sidebar.addEventListener("wheel", stop, { passive: true });
    sidebar.addEventListener("touchstart", stop, { passive: true });
    sidebar.addEventListener("pointerdown", stop);
    return () => {
      observer.disconnect();
      sidebar.removeEventListener("wheel", stop);
      sidebar.removeEventListener("touchstart", stop);
      sidebar.removeEventListener("pointerdown", stop);
    };
  }, [scrollKey]);

  const overviewLinks = [
    {
      current: onLibraryRoot && activeTab === "owned",
      icon: Folder01Icon,
      id: "owned",
      label: t(m.myPages),
      to: baseLibraryPath,
    },
    {
      current: onLibraryRoot && activeTab === "shared",
      icon: UserGroupIcon,
      id: "shared",
      label: t(m.sharedWithMe),
      to: `${baseLibraryPath}?tab=shared`,
    },
    {
      current: onLibraryRoot && activeTab === "meetings",
      icon: Calendar03Icon,
      id: "meetings",
      label: t(m.meetings),
      to: `${baseLibraryPath}?tab=meetings`,
    },
  ] as const;

  const aside = (
    <aside
      aria-label={t(wikiOnly ? m.wikiSidebar : m.librarySidebar)}
      // The label follows the language, so code finds the sidebar by these.
      data-library-sidebar={wikiOnly ? undefined : ""}
      data-voice-area="sidebar"
      data-voice-scroll="sidebar"
      className={`workspace-scrollbar shrink-0 overflow-y-auto ${wikiOnly ? "overflow-x-hidden" : ""} bg-app-surface px-2 pb-3 sm:w-[calc(var(--sidebar-width)+20px)] sm:pl-[10px] sm:pr-[18px] ${
        mobileOpen
          ? "max-sm:absolute max-sm:inset-y-0 max-sm:left-0 max-sm:z-40 max-sm:block max-sm:w-[min(300px,85vw)] max-sm:shadow-xl"
          : "max-sm:hidden"
      }`}
      id={id}
      onScroll={(event) =>
        window.sessionStorage.setItem(
          scrollKey,
          String(event.currentTarget.scrollTop),
        )
      }
      ref={(node) => {
        sidebarRef.current = node;
        navigationWidth.styleRef.current = node;
      }}
      style={navigationWidth.style}
    >
      {wikiOnly ? (
        <WikiDirectory
          tenantId={tenantId}
          onCollapse={onCollapse}
          onFileOpen={onMobileClose}
          onNavigate={onNavigate}
        />
      ) : (
        <>
          <header
            className={`${secondaryNavigationHeaderClass} sticky top-0 z-10 bg-app-surface`}
          >
            {onLibraryOverview ? (
              <h2 className={secondaryNavigationTitleClass}>{t(m.title)}</h2>
            ) : (
              <Link
                className="-ml-1.5 inline-flex h-8 min-w-0 items-center gap-1 rounded-lg px-1.5 text-[14px] font-medium text-app-ink transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                onClick={onMobileClose}
                to={backTo ?? baseLibraryPath}
              >
                <Icon icon={ArrowLeft01Icon} className="shrink-0" size={16} />
                <span className="truncate">{t(m.backToLibrary)}</span>
              </Link>
            )}
            {onCollapse && !hasUnifiedToggle ? (
              <button
                aria-label={t(m.hideLibrarySidebar)}
                className="hidden size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus sm:inline-flex"
                data-voice-close
                onClick={onCollapse}
                title={t(m.hideLibrarySidebar)}
                type="button"
              >
                <Icon icon={SidebarLeft01Icon} size={15} />
              </button>
            ) : null}
          </header>
          {onLibraryOverview ? (
            <nav
              aria-label={t(m.librarySidebarViews)}
              className="space-y-0.5 pt-2 pb-2"
            >
              {overviewLinks.map((entry) => (
                <Link
                  aria-current={entry.current ? "page" : undefined}
                  className={`${workspaceNavRowClass} max-sm:min-h-11 ${
                    entry.current
                      ? workspaceNavRowCurrentClass
                      : workspaceNavRowIdleClass
                  }`}
                  key={entry.id}
                  onClick={onMobileClose}
                  to={entry.to}
                >
                  <Icon
                    className={
                      entry.current ? "shrink-0" : "shrink-0 text-app-muted"
                    }
                    icon={entry.icon}
                    size={WORKSPACE_HEADING_ICON_SIZE}
                  />
                  <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                </Link>
              ))}
            </nav>
          ) : null}
          {onLibraryOverview ? (
            <div className="mt-1 border-t border-border/60 pt-2.5">
              <p className="px-2 pb-1 text-2xs font-medium tracking-wide text-app-muted uppercase">
                {t(m.librarySidebarFiles)}
              </p>
              {children}
            </div>
          ) : (
            <div className="pt-2">{children}</div>
          )}
          <div className="mt-1">
            <MeetingsSidebarTree
              key={tenantId}
              onFileOpen={onMobileClose}
              tenantId={tenantId}
            />
          </div>
        </>
      )}
    </aside>
  );

  return (
    <>
      {aside}
      <div className="relative hidden w-px shrink-0 bg-border sm:block">
        <div
          {...navigationWidth.handleProps}
          aria-label={t(
            wikiOnly ? m.resizeWikiSidebar : m.resizeLibrarySidebar,
          )}
        />
      </div>
    </>
  );
}
