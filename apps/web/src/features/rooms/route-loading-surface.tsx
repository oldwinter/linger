import { Skeleton } from "@/components/ui/skeleton";
import { LibraryOverviewSkeleton } from "@/features/library/library-loading-skeletons";
import {
  sectionHasSidebar,
  workspaceSection,
} from "@/features/library/library-section";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { safeDecodeURIComponent } from "@/lib/safe-decode-uri-component";

import {
  ChatLoading,
  RoomChatLoading,
  RoomHeaderLoading,
} from "./room-chat-loading";
import { roomChatLoadingMessages } from "./room-chat-loading.messages";
import { navigationMessages } from "./room-navigation.messages";
import { roomSurfaceMessages } from "./room-surface.messages";

export { RoomChatLoading };

/**
 * The Room list inside the secondary navigation while it first loads. Mirrors
 * the room row (a 32px tile and two text lines) so the rail reads as pending
 * the same way the content column does, instead of a bare line of text.
 */
export function RoomNavigationLoading() {
  return (
    <section aria-hidden="true" className="space-y-1">
      <div className="flex h-7 items-center pl-2">
        <Skeleton className="h-3 w-14" />
      </div>
      {["w-28", "w-20", "w-32", "w-24", "w-16"].map((width) => (
        <div
          className="flex min-h-[56px] items-center gap-2 px-2 py-2.5"
          key={width}
        >
          <Skeleton className="size-8 shrink-0 rounded-[10px]" />
          <div className="min-w-0 flex-1 px-1">
            <Skeleton className={`h-3 ${width}`} />
            <Skeleton className="mt-2 h-2 w-2/3" />
          </div>
        </div>
      ))}
    </section>
  );
}

export function AuthenticatedRouteLoading({
  pathname,
  rooms,
}: {
  pathname: string;
  rooms: TeamHubRoomListItem[];
}) {
  const t = useT();
  const route = classifyRoute(pathname, rooms, t);

  const ariaLabel = route.directChat
    ? t(roomChatLoadingMessages.loadingConversation)
    : t(roomSurfaceMessages.loadingRoute, { name: route.label });
  const statusText = route.directChat
    ? t(roomChatLoadingMessages.loadingConversationStatus)
    : t(roomSurfaceMessages.loadingRouteStatus, { name: route.label });

  return (
    <div
      aria-busy="true"
      aria-label={ariaLabel}
      className="route-loading-surface flex min-h-0 flex-1 overflow-hidden bg-app-surface"
      data-loading-route={route.kind}
      role="status"
    >
      <span className="sr-only">{statusText}</span>
      {route.kind === "room" ? (
        <RoomLoading />
      ) : route.kind === "dashboard" ? (
        <DashboardLoading />
      ) : route.kind === "library" ? (
        <LibraryLoading pathname={pathname} />
      ) : route.kind === "document" ? (
        <DocumentLoading />
      ) : (
        <PageLoading />
      )}
    </div>
  );
}

type LoadingRoute =
  | { directChat?: false; kind: "dashboard"; label: string }
  | { directChat?: false; kind: "document"; label: string }
  | { directChat?: false; kind: "library"; label: string }
  | { directChat?: false; kind: "page"; label: string }
  | { directChat?: boolean; kind: "room"; label: string };

function classifyRoute(
  pathname: string,
  rooms: TeamHubRoomListItem[],
  t: Translate,
): LoadingRoute {
  const segments = pathname.split("/").filter(Boolean);
  const roomsIndex = segments.indexOf("rooms");
  const documentsIndex = segments.indexOf("documents");
  if (documentsIndex >= 0 && segments[documentsIndex + 1]) {
    return { kind: "document", label: t(roomSurfaceMessages.routeDocument) };
  }
  if (roomsIndex >= 0 && segments[roomsIndex + 1] === "catch-up") {
    return { kind: "page", label: t(roomSurfaceMessages.routeCatchUp) };
  }
  if (roomsIndex >= 0 && segments[roomsIndex + 1]) {
    const roomId = safeDecodeURIComponent(segments[roomsIndex + 1]!);
    const room = rooms.find((candidate) => candidate.id === roomId);
    if (room?.kind === "direct") {
      return {
        directChat: true,
        kind: "room",
        label: t(roomSurfaceMessages.routeRoom),
      };
    }
    return {
      kind: "room",
      label: room?.name ?? t(roomSurfaceMessages.routeRoom),
    };
  }
  if (roomsIndex >= 0) {
    return { kind: "page", label: t(roomSurfaceMessages.routeRooms) };
  }
  if (segments.includes("computers")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeLocalComputers) };
  }
  if (segments.includes("settings")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeSettings) };
  }
  if (segments.includes("apps")) {
    return { kind: "page", label: t(navigationMessages.connectors) };
  }
  if (segments.includes("briefing")) {
    return { kind: "page", label: t(navigationMessages.briefing) };
  }
  if (segments.includes("studio")) {
    return { kind: "page", label: t(navigationMessages.studio) };
  }
  if (segments.includes("moments")) {
    return { kind: "page", label: t(navigationMessages.moments) };
  }
  if (segments.includes("ideas")) {
    return { kind: "page", label: t(navigationMessages.ideas) };
  }
  if (segments.includes("goals")) {
    return { kind: "page", label: t(navigationMessages.goals) };
  }
  if (segments.includes("dashboard")) {
    return { kind: "dashboard", label: t(roomSurfaceMessages.routeDashboard) };
  }
  if (segments.includes("work-items")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeWorkItem) };
  }
  if (segments.includes("jump")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeJump) };
  }
  if (segments.includes("awake")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeWhoIsAwake) };
  }
  if (segments.includes("surprise")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeSurpriseMe) };
  }
  if (segments.includes("voices")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeWhoIsSpeaking) };
  }
  if (segments.includes("hearing")) {
    return { kind: "page", label: t(roomSurfaceMessages.routeRightNow) };
  }
  if (segments.includes("wiki-preview")) {
    return { kind: "library", label: t(navigationMessages.wiki) };
  }
  if (segments.includes("library")) {
    return {
      kind: "library",
      label: segments.includes("wiki")
        ? t(navigationMessages.wiki)
        : t(navigationMessages.library),
    };
  }
  return { kind: "page", label: t(roomSurfaceMessages.routePage) };
}

/**
 * The Room surface while it loads: header and conversation as shapes only, so
 * no title, avatar or status text arrives ahead of the rest of the Room.
 */
function RoomLoading() {
  return (
    <section
      className="app-room-surface flex min-w-0 flex-1 flex-col border-r border-border/60"
      aria-hidden="true"
    >
      <RoomHeaderLoading />
      <div className="room-surface-card flex min-h-0 min-w-0 flex-1 flex-col">
        <ChatLoading />
      </div>
    </section>
  );
}

function DashboardLoading() {
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden" aria-hidden="true">
      <aside className="hidden w-[240px] shrink-0 bg-app-sidebar px-3 py-4 md:block">
        <Skeleton className="h-5 w-24" />
        <div className="mt-5 space-y-2">
          {["w-28", "w-24", "w-20"].map((width) => (
            <Skeleton className={`h-6 ${width}`} key={width} />
          ))}
        </div>
        <div className="mt-6 space-y-2">
          {["w-32", "w-24", "w-28"].map((width) => (
            <Skeleton className={`h-6 ${width}`} key={width} />
          ))}
        </div>
      </aside>
      <div className="hidden w-px shrink-0 bg-border/60 md:block" />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="shrink-0 px-5 py-4 sm:px-8">
          <Skeleton className="h-6 w-32" />
          <Skeleton className="mt-2 h-3 w-20" />
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-2 gap-3 overflow-hidden p-4 lg:grid-cols-5">
          {[0, 1, 2, 3, 4].map((column) => (
            <section
              className="min-w-0 rounded-xl bg-app-sidebar p-3"
              key={column}
            >
              <Skeleton className="h-4 w-20" />
              <Skeleton className="mt-4 h-20 w-full" />
              <Skeleton className="mt-2 h-16 w-full" />
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * The Library sidebar is chrome, so it stays in place while the route module
 * loads and only the content column reads as pending.
 */
function WorkspaceSidebarLoading() {
  const t = useT();
  return (
    <>
      <aside
        aria-hidden="true"
        className="hidden w-[220px] shrink-0 bg-app-sidebar px-2 py-3 sm:block"
      >
        <div className="space-y-0.5 text-sm text-app-body">
          {[
            roomSurfaceMessages.libraryOverview,
            commonMessages.search,
            navigationMessages.wiki,
          ].map((item) => (
            <div className="flex h-9 items-center px-2" key={item.id}>
              {t(item)}
            </div>
          ))}
        </div>
        <div className="mt-4 space-y-0.5 text-sm font-medium text-app-body">
          <div className="flex h-9 items-center px-2">
            {t(roomSurfaceMessages.libraryMyPages)}
          </div>
          <div className="flex h-9 items-center px-2">
            {t(roomSurfaceMessages.librarySharedWithMe)}
          </div>
        </div>
      </aside>
      <div className="hidden w-px shrink-0 bg-border/60 sm:block" />
    </>
  );
}

/**
 * Library overview, Wiki, and open Meetings all keep the secondary sidebar.
 * The overview mirrors its page so the content lands where its shapes were.
 */
function LibraryLoading({ pathname }: { pathname: string }) {
  const section = workspaceSection(pathname);
  if (section === "overview") {
    return (
      <div className="flex min-h-0 flex-1 overflow-hidden" aria-hidden="true">
        {sectionHasSidebar(section) ? <WorkspaceSidebarLoading /> : null}
        <LibraryOverviewSkeleton />
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden" aria-hidden="true">
      {sectionHasSidebar(section) ? <WorkspaceSidebarLoading /> : null}
      <section className="workspace-content-viewport min-w-0 flex-1 px-6 py-7">
        <Skeleton className="h-5 w-32" />
        <div className="mt-5 flex gap-3">
          <Skeleton className="h-8 w-28" />
          <Skeleton className="h-8 w-40" />
        </div>
        <div className="mt-6 space-y-2">
          {["w-full", "w-[92%]", "w-[96%]", "w-[84%]"].map((width) => (
            <Skeleton className={`h-12 ${width}`} key={width} />
          ))}
        </div>
      </section>
    </div>
  );
}

function DocumentLoading() {
  const t = useT();
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <aside
        aria-hidden="true"
        className="hidden w-[220px] shrink-0 bg-app-sidebar px-3 py-4 sm:block"
      >
        <div className="space-y-2.5">
          {["w-24", "w-20", "w-28"].map((width) => (
            <Skeleton className={`h-4 ${width}`} key={width} />
          ))}
        </div>
        <div className="mt-6 space-y-2.5">
          {["w-32", "w-24"].map((width) => (
            <Skeleton className={`h-4 ${width}`} key={width} />
          ))}
        </div>
      </aside>
      <div
        aria-hidden="true"
        className="hidden w-px shrink-0 bg-border/60 sm:block"
      />
      <main className="workspace-content-viewport flex min-w-0 flex-1 flex-col bg-app-surface">
        <header
          aria-hidden="true"
          className="flex h-(--app-header-height) shrink-0 items-center gap-2 px-3 sm:px-5"
        >
          <span className="text-sm font-medium text-foreground">
            {t(roomSurfaceMessages.routeDocument)}
          </span>
        </header>
        <div
          aria-label={t(roomSurfaceMessages.loadingDocumentBody)}
          className="workspace-content px-5 py-12 sm:px-0"
          role="status"
        >
          <Skeleton className="h-10 w-3/5" />
          <Skeleton className="mt-4 h-4 w-2/5" />
          <div className="mt-12 space-y-3">
            {["w-full", "w-[94%]", "w-[86%]", "w-[98%]", "w-[72%]"].map(
              (width) => (
                <Skeleton className={`h-4 ${width}`} key={width} />
              ),
            )}
          </div>
        </div>
      </main>
    </div>
  );
}

function PageLoading() {
  return (
    <div className="min-w-0 flex-1 px-6 py-7" aria-hidden="true">
      <Skeleton className="h-6 w-40" />
      <Skeleton className="workspace-content mt-6 h-24" />
      <Skeleton className="workspace-content mt-3 h-24" />
    </div>
  );
}
