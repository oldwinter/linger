import { dashboardPath } from "@/features/work-items/work-item-routes";
import { resolveWorkItemViewMode } from "@/features/work-items/work-item-view-mode";

import type { PrimaryNavItemId } from "./primary-nav-registry";
import type { RevealCurrentScope } from "./shell-navigation-bridge";

export type ContextualViewSwitchId =
  | "task-board"
  | "dashboard-list"
  | "dashboard-board"
  | "wiki-graph"
  | "wiki-pages"
  | "library-overview";

export interface ContextualRevealTool {
  readonly scope: RevealCurrentScope;
}

export interface ContextualViewSwitchTool {
  readonly id: ContextualViewSwitchId;
  readonly to: string;
}

export interface ResolvedContextualRailTools {
  readonly reveal: ContextualRevealTool | null;
  readonly viewSwitch: ContextualViewSwitchTool | null;
}

function buildDashboardViewTogglePath(
  pathname: string,
  search: string,
  targetView: "board" | "list",
): string {
  const params = new URLSearchParams(search);
  params.set("view", targetView);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/**
 * Resolves the module-scoped tools shown in the lower contextual slot of the
 * left rail (directly above the utility/account zone). Returns `null` for both
 * slots on full-width or non-applicable modules so the slot collapses cleanly.
 */
export function resolveContextualRailTools({
  activeRoomId,
  activeRouteItemId,
  dashboardEnabled = true,
  documentId,
  pathname,
  search,
  tenantId,
}: {
  readonly activeRoomId?: string;
  readonly activeRouteItemId: PrimaryNavItemId | null;
  readonly dashboardEnabled?: boolean;
  readonly documentId?: string;
  readonly pathname: string;
  readonly search: string;
  readonly tenantId: string;
}): ResolvedContextualRailTools {
  const encodedTenant = encodeURIComponent(tenantId);
  const libraryRoot = `/t/${encodedTenant}/library`;
  const wikiRoot = `${libraryRoot}/wiki`;

  switch (activeRouteItemId) {
    case "messages": {
      const boardParams = new URLSearchParams({ view: "board" });
      return {
        reveal: activeRoomId ? { scope: "messages" } : null,
        viewSwitch: dashboardEnabled
          ? {
              id: "task-board",
              to: `${dashboardPath(tenantId)}?${boardParams.toString()}`,
            }
          : null,
      };
    }

    case "library": {
      const onBareLibraryRoot = pathname === libraryRoot;
      const hasNestedSelection =
        Boolean(documentId) ||
        pathname.startsWith(`${libraryRoot}/my-documents/`) ||
        pathname.startsWith(`${libraryRoot}/shared-with-me/`) ||
        pathname.startsWith(`${libraryRoot}/meetings`);
      return {
        reveal: { scope: "library" },
        viewSwitch:
          !onBareLibraryRoot || hasNestedSelection
            ? {
                id: "library-overview",
                to: libraryRoot,
              }
            : null,
      };
    }

    case "wiki": {
      const onWikiGraph =
        pathname === `${wikiRoot}/graph` ||
        pathname.startsWith(`${wikiRoot}/graph/`);
      return {
        reveal: { scope: "wiki" },
        viewSwitch: onWikiGraph
          ? { id: "wiki-pages", to: wikiRoot }
          : { id: "wiki-graph", to: `${wikiRoot}/graph` },
      };
    }

    case "dashboard": {
      if (!dashboardEnabled) {
        return {
          reveal: null,
          viewSwitch: null,
        };
      }
      const dashboardRoot = dashboardPath(tenantId);
      const onDashboardRoute =
        pathname === dashboardRoot || pathname.startsWith(`${dashboardRoot}/`);
      if (!onDashboardRoute) {
        return {
          reveal: null,
          viewSwitch: null,
        };
      }
      const params = new URLSearchParams(search);
      const currentView = resolveWorkItemViewMode(params.get("view"));
      return {
        reveal: null,
        viewSwitch:
          currentView === "board"
            ? {
                id: "dashboard-list",
                to: buildDashboardViewTogglePath(pathname, search, "list"),
              }
            : {
                id: "dashboard-board",
                to: buildDashboardViewTogglePath(pathname, search, "board"),
              },
      };
    }

    case "pulse":
    case "routines":
    case "briefing":
    case "studio":
    case "connectors":
    case "action-center":
    case "settings":
    case null:
      return {
        reveal: null,
        viewSwitch: null,
      };
  }
}
