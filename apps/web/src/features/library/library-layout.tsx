import "@/app/library-surface.css";
import { SidebarLeftIcon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Outlet, useLocation, useNavigate, useParams } from "react-router";

import {
  filterDocumentTreeItems,
  myDocumentTreeQueryKey,
  sharedDocumentTreeQueryKey,
} from "./library-queries";
import { DesktopBarSlot } from "@/app/desktop-frame";
import { isDesktopShell } from "@/app/desktop-shell";
import { Icon } from "@/components/ui/icon";
import { NavigationDrawer } from "@/components/ui/navigation-drawer";
import { useSecondarySidebarCollapsed } from "@/components/ui/use-sidebar-width";
import { useCoreModules } from "@/features/core-modules/core-modules-context";
import { useHasUnifiedSidebarToggle } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { documentQueryOptions } from "@/features/rooms/room-queries";
import { RouteContentBoundary } from "@/features/rooms/route-content-boundary";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { libraryFolderBackPath } from "./library-folder-back";
import { MyDocumentsTree } from "./library-documents-page";
import { sectionHasSidebar, workspaceSection } from "./library-section";
import { LibrarySidebar } from "./library-sidebar";
import { libraryMessages as m } from "./library.messages";
import { librarySubpagesMessages as subpages } from "./library-subpages.messages";
import { WORKSPACE_TREE_ID, WorkspaceTreeContext } from "./workspace-tree";

/**
 * Library home, Wiki, Documents, and Meetings share one persistent secondary
 * sidebar that outlives individual page switches, matching Messages' split shell.
 */
export function LibraryLayout() {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const params = useParams();
  const t = useT();
  const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
  const documentId = params.documentId;
  const section = workspaceSection(location.pathname);
  const wikiEnabled = useCoreModules().isEnabled("personal-knowledge");
  // A tree opened over a phone-width page belongs to that page.
  const [treeOpenAt, setTreeOpenAt] = useState<string | null>(null);
  const treeOpen = treeOpenAt === location.pathname;
  const tree = useQuery({
    enabled: section !== "wiki" || wikiEnabled,
    queryFn: async () => {
      const data = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/me/document-tree", {
          params: { path: { tenantId } },
        }),
      );
      return { ...data, items: filterDocumentTreeItems(data?.items) };
    },
    queryKey: myDocumentTreeQueryKey(tenantId),
    staleTime: 60_000,
  });
  const openDocument = useQuery({
    ...documentQueryOptions(client, tenantId, documentId ?? ""),
    enabled: documentId !== undefined,
  });
  const holdsWikiPage =
    /\/wiki-preview$/.test(location.pathname) ||
    (documentId !== undefined &&
      Array.isArray(openDocument.data?.from) &&
      openDocument.data.from.some(
        (source) => source?.binding_kind === "wiki_page",
      ));
  const wikiRoute = section === "wiki" || holdsWikiPage;
  const isWikiSidebar = wikiRoute && wikiEnabled;
  const hasList = sectionHasSidebar(section) && (!wikiRoute || wikiEnabled);
  const hasUnifiedToggle = useHasUnifiedSidebarToggle();
  const [desktopSidebarCollapsed, setDesktopSidebarCollapsed] =
    useSecondarySidebarCollapsed(tenantId, isWikiSidebar ? "wiki" : "library");
  const desktopSidebarVisible = hasList && !desktopSidebarCollapsed;
  const sidebarVisible = desktopSidebarVisible || (hasList && treeOpen);
  const treeContext = useMemo(
    () => ({
      desktopSidebarVisible,
      hasList,
      open: treeOpen,
      setOpen: (open: boolean, pathname = location.pathname) =>
        setTreeOpenAt(open ? pathname : null),
    }),
    [desktopSidebarVisible, hasList, location.pathname, treeOpen],
  );

  useEffect(() => {
    if (!hasList || hasUnifiedToggle) return;
    function onKeyDown(event: KeyboardEvent) {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.shiftKey ||
        event.isComposing ||
        event.key !== "\\"
      ) {
        return;
      }
      event.preventDefault();
      setDesktopSidebarCollapsed(!desktopSidebarCollapsed);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    desktopSidebarCollapsed,
    hasList,
    hasUnifiedToggle,
    setDesktopSidebarCollapsed,
  ]);

  const sharedTree = useQuery({
    enabled: hasList && !holdsWikiPage && documentId !== undefined,
    queryFn: async () => {
      const data = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/me/shared-document-tree", {
          params: { path: { tenantId } },
        }),
      );
      return { ...data, items: filterDocumentTreeItems(data?.items) };
    },
    queryKey: sharedDocumentTreeQueryKey(tenantId),
    staleTime: 60_000,
  });
  const content = (
    <RouteContentBoundary>
      <div
        className="workspace-route-enter flex min-h-0 min-w-0 flex-1"
        key={location.pathname}
      >
        <Outlet />
      </div>
    </RouteContentBoundary>
  );

  return (
    <WorkspaceTreeContext value={treeContext}>
      {/* The desktop app shows the same Library as the browser, as one card
          under an empty grey bar on the window frame. Titles stay in the
          card rather than moving into the frame's bar. */}
      <DesktopBarSlot value={null}>
        <div className="library-layout flex min-h-0 flex-1 flex-col overflow-hidden bg-app-surface">
          {isDesktopShell() ? <div className="library-desktop-bar" /> : null}
          <div className="library-layout-body relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
            {sidebarVisible ? (
              <NavigationDrawer
                ariaLabel={t(subpages.libraryPagesTitle)}
                closeLabel={t(subpages.closeLibraryPages)}
                mobileBreakpoint="sm"
                onClose={() => setTreeOpenAt(null)}
                open={treeOpen}
              >
                <LibrarySidebar
                  active={section}
                  backTo={libraryFolderBackPath(
                    tenantId,
                    filterDocumentTreeItems(tree.data?.items),
                    documentId,
                    {
                      pathname: location.pathname,
                      sharedItems: filterDocumentTreeItems(
                        sharedTree.data?.items,
                      ),
                    },
                  )}
                  holdsOpenFile={holdsWikiPage ? "wiki" : null}
                  id={WORKSPACE_TREE_ID}
                  mobileOpen={treeOpen}
                  onCollapse={() => setDesktopSidebarCollapsed(true)}
                  onMobileClose={() => setTreeOpenAt(null)}
                  onNavigate={(to) => void navigate(to)}
                  tenantId={tenantId}
                >
                  <MyDocumentsTree
                    activeDocumentId={documentId}
                    // My pages starts shut on every entry page, folders included;
                    // later navigation keeps whatever the reader opened.
                    collapseCollectionInitially
                    collapseFoldersInitially
                    items={filterDocumentTreeItems(tree.data?.items)}
                    loadError={tree.error}
                    onChanged={() =>
                      queryClient.invalidateQueries({
                        queryKey: myDocumentTreeQueryKey(tenantId),
                      })
                    }
                    pending={tree.isPending}
                    tenantId={tenantId}
                  />
                </LibrarySidebar>
              </NavigationDrawer>
            ) : hasList && !hasUnifiedToggle ? (
              <div className="hidden shrink-0 items-start border-r border-border bg-app-surface px-1.5 pt-3 sm:flex">
                <button
                  aria-expanded={false}
                  aria-label={t(
                    isWikiSidebar ? m.showWikiSidebar : m.showLibrarySidebar,
                  )}
                  className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-card text-app-muted shadow-xs transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  data-testid="expand-library-sidebar"
                  onClick={() => setDesktopSidebarCollapsed(false)}
                  title={t(
                    isWikiSidebar ? m.showWikiSidebar : m.showLibrarySidebar,
                  )}
                  type="button"
                >
                  <Icon icon={SidebarLeftIcon} size={16} />
                </button>
              </div>
            ) : null}
            {content}
          </div>
        </div>
      </DesktopBarSlot>
    </WorkspaceTreeContext>
  );
}
