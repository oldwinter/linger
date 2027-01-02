import { useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useLocation, useParams } from "react-router";

import { useTheme } from "@/app/theme";
import { Skeleton } from "@/components/ui/skeleton";
import { opsCanvasEntryMessages as cm } from "@/features/agent-ops-canvas-lingerx/ops-canvas-entry.messages";
import { tenantRoomsQueryKey } from "@/features/rooms/room-queries";
import { registerTeamHubCacheCleaner } from "@/features/rooms/teamhub-cache-cleanup";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { LazyStudioApprovalDrawer } from "./lazy-studio-approval-drawer";
import { StudioStageKeepaliveProvider } from "./studio-stage-keepalive";
import { liveStudioMessages as m } from "./live-studio.messages";
import { liveStudioSnapshotQueryKey } from "./queries";
import {
  buildStudioUrl,
  clearStudioSelectionHistory,
  createStudioSelectionStore,
  parseStudioHash,
  readStudioHistoryState,
  type StudioSelectionHandoff,
} from "./studio-hash";
import type { LiveStudioSnapshotResponse } from "./types";

/**
 * Lightweight Live Studio route shell. Each sub-view (2D Cards + Timelapse,
 * 3D Agent Tower, 2D Ops Canvas) and the Approval Drawer are lazily loaded on
 * demand so entering `#tower` or `#canvas` never parses Cards/Timelapse code.
 */
const StudioCards = lazy(() => import("./studio-cards-view"));
const Tower = lazy(
  () => import("@/features/agent-tower-lingerx/agent-tower-view"),
);
const OpsCanvas = lazy(
  () => import("@/features/agent-ops-canvas-lingerx/ops-canvas-view"),
);

registerTeamHubCacheCleaner(() => clearStudioSelectionHistory());

export type { StudioSelectionHandoff };

function TowerLoadingFallback({
  pathname,
  canvasUrl,
  title,
  canvasLabel,
}: {
  pathname: string;
  canvasUrl: string;
  title: string;
  canvasLabel: string;
}) {
  return (
    <div
      aria-busy="true"
      aria-label={title}
      className="relative flex h-full min-h-0 w-full flex-1 items-center justify-center overflow-hidden p-4"
      data-testid="agent-tower-loading-skeleton"
      role="status"
    >
      <div className="absolute left-4 top-4 flex items-center gap-1 rounded-2xl border border-border bg-app-surface/75 p-1 text-app-ink shadow-lg backdrop-blur-md">
        <span className="inline-flex items-center rounded-full bg-app-ink px-3 py-2 text-xs font-medium text-app-surface">
          3D
        </span>
        <Link
          aria-label={"2D · " + title}
          className="inline-flex items-center rounded-full px-3 py-2 text-xs font-medium text-app-ink hover:bg-app-hover"
          to={pathname}
        >
          2D
        </Link>
        <Link
          className="inline-flex items-center rounded-full px-3 py-2 text-xs font-medium text-app-ink hover:bg-app-hover"
          to={canvasUrl}
        >
          {canvasLabel}
        </Link>
      </div>

      <div className="flex w-full max-w-md flex-col gap-3 rounded-2xl border border-border bg-app-surface/75 p-5 shadow-lg backdrop-blur-md">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-semibold text-app-ink">{title}</span>
          <span className="rounded-full bg-app-surface-soft px-2.5 py-0.5 text-xs font-medium text-app-muted">
            3D
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-16 rounded-xl" />
        </div>
        <Skeleton className="h-3 w-2/3 rounded-full" />
      </div>

      <div
        aria-hidden="true"
        className="absolute right-4 top-1/2 hidden -translate-y-1/2 flex-col gap-2 rounded-2xl border border-border bg-app-surface/75 p-2 shadow-lg backdrop-blur-md sm:flex"
      >
        <Skeleton className="h-7 w-10 rounded-full" />
        <Skeleton className="h-7 w-10 rounded-full" />
        <Skeleton className="h-7 w-10 rounded-full" />
      </div>
    </div>
  );
}

function OpsCanvasLoadingFallback({
  pathname,
  towerUrl,
  title,
  canvasLabel,
}: {
  pathname: string;
  towerUrl: string;
  title: string;
  canvasLabel: string;
}) {
  return (
    <div
      aria-busy="true"
      aria-label={title}
      className="relative flex h-full min-h-0 w-full flex-1 items-center justify-center overflow-hidden bg-app-canvas p-4 text-app-ink"
      data-testid="ops-canvas-loading-skeleton"
      role="status"
    >
      <div className="absolute left-4 top-3 flex items-center gap-1 rounded-2xl border border-border bg-app-surface/95 p-1 text-app-ink shadow-sm">
        <Link
          aria-label={"2D · " + title}
          className="inline-flex items-center rounded-full px-3 py-1.5 text-xs font-medium text-app-ink hover:bg-app-hover"
          to={pathname}
        >
          2D
        </Link>
        <span className="inline-flex items-center rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground">
          {canvasLabel}
        </span>
        <Link
          aria-label={"3D · " + title}
          className="inline-flex items-center rounded-full px-3 py-1.5 text-xs font-medium text-app-ink hover:bg-app-hover"
          to={towerUrl}
        >
          3D
        </Link>
      </div>

      <div className="flex w-full max-w-lg flex-col gap-3 rounded-2xl border border-border bg-app-surface/90 p-5 shadow-sm">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-semibold text-app-ink">{title}</span>
          <span className="rounded-full bg-app-surface-soft px-2.5 py-0.5 text-xs font-medium text-app-muted">
            {canvasLabel}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Skeleton className="h-24 rounded-2xl" />
          <Skeleton className="h-24 rounded-2xl" />
          <Skeleton className="h-20 rounded-2xl" />
          <Skeleton className="h-20 rounded-2xl" />
        </div>
      </div>
    </div>
  );
}

function CardsLoadingFallback({ title }: { title: string }) {
  return (
    <main
      aria-busy="true"
      aria-label={title}
      className="min-h-0 flex-1 overflow-y-auto bg-app-canvas px-4 py-6 sm:px-8"
      data-testid="live-studio-cards-loading-skeleton"
      role="status"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
        <div className="flex items-end justify-between border-b border-border pb-5">
          <div className="flex flex-col gap-2">
            <Skeleton className="h-7 w-44 rounded-lg" />
            <Skeleton className="h-4 w-72 rounded-lg" />
          </div>
          <div className="flex items-center gap-2">
            <Skeleton className="h-9 w-20 rounded-full" />
            <Skeleton className="h-9 w-16 rounded-full" />
          </div>
        </div>
        <div className="grid grid-cols-1 gap-3.5 rounded-2xl border border-border bg-app-surface p-5 sm:grid-cols-2 lg:grid-cols-3">
          {["c1", "c2", "c3"].map((id) => (
            <Skeleton className="h-28 rounded-xl" key={id} />
          ))}
        </div>
      </div>
    </main>
  );
}

export function LiveStudioPage() {
  const location = useLocation();
  const { tenantId = "" } = useParams();
  const queryClient = useQueryClient();
  const { resolved } = useTheme();
  const t = useT();
  const parsedHash = useMemo(
    () => parseStudioHash(location.hash),
    [location.hash],
  );
  const {
    view: hashView,
    selection: hashSelection,
    hasSelectionParams: hasHashSelection,
  } = parsedHash;
  const historyState = useMemo(
    () => readStudioHistoryState(location.state),
    [location.state],
  );
  // Committed selection store starts empty and NEVER ingests unvalidated raw
  // `#tower?...` URL params before Tower verifies and commits them.
  const selectionStore = useMemo(
    () => createStudioSelectionStore({}, tenantId),
    [tenantId],
  );
  const sharedSelection = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.get,
  );
  const [roomsRevision, setRoomsRevision] = useState(0);

  // Entering plain #canvas (without URL selection params or an explicit
  // in-app studio tab handoff) clears committed selection so returning to
  // #tower or 2D never resurrects an unrelated old selection.
  useEffect(() => {
    if (
      hashView === "#canvas" &&
      !hasHashSelection &&
      !historyState.studioPreserveSelection
    ) {
      selectionStore.set({ actorId: null, roomId: null });
    }
  }, [
    hasHashSelection,
    hashView,
    historyState.studioPreserveSelection,
    selectionStore,
  ]);

  // Clear shared selection whenever an authoritative live snapshot confirms
  // the selected actor has been removed, or cached tenant rooms confirm the
  // selected room was archived/deleted, across both 2D and 3D views.
  useEffect(() => {
    if (!tenantId) return;
    const snapshotKey = liveStudioSnapshotQueryKey(tenantId);
    const roomsKey = tenantRoomsQueryKey(tenantId);
    const pruneInvalidSelection = () => {
      const current = selectionStore.get();
      if (!current.actorId && !current.roomId) return;
      let nextActorId = current.actorId ?? null;
      let nextRoomId = current.roomId ?? null;
      let nextRoomCleared = Boolean(current.roomCleared);
      if (nextActorId) {
        const snapState =
          queryClient.getQueryState<LiveStudioSnapshotResponse>(snapshotKey);
        const agents = snapState?.data?.agents;
        if (
          Array.isArray(agents) &&
          !agents.some((agent) => agent?.actor_id === nextActorId)
        ) {
          nextActorId = null;
          nextRoomId = null;
          nextRoomCleared = false;
        }
      }
      if (nextRoomId) {
        const roomState = queryClient.getQueryState<{
          items?: TeamHubRoomListItem[];
        }>(roomsKey);
        const items = roomState?.data?.items;
        if (
          Array.isArray(items) &&
          !items.some(
            (room) => room && !room.archived_at && room.id === nextRoomId,
          )
        ) {
          nextRoomId = null;
          nextRoomCleared = Boolean(nextActorId);
        }
      }
      if (
        nextActorId !== (current.actorId ?? null) ||
        nextRoomId !== (current.roomId ?? null) ||
        nextRoomCleared !== Boolean(current.roomCleared)
      ) {
        selectionStore.set({
          actorId: nextActorId,
          roomId: nextRoomId,
          ...(nextRoomCleared ? { roomCleared: true } : {}),
        });
      }
    };
    pruneInvalidSelection();
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated") {
        if (
          Array.isArray(event.query.queryKey) &&
          event.query.queryKey[2] === roomsKey[2]
        ) {
          setRoomsRevision((r) => r + 1);
        }
        pruneInvalidSelection();
      }
    });
  }, [queryClient, selectionStore, tenantId]);

  const towerInitialSelection = useMemo<StudioSelectionHandoff>(() => {
    if (hashView === "#tower" && hasHashSelection) {
      return {
        actorId: hashSelection.actorId ?? null,
        roomId: hashSelection.roomId ?? null,
      };
    }
    if (hashView === "#tower" && historyState.studioCleared) {
      return { actorId: null, roomId: null };
    }
    return {
      actorId: sharedSelection.actorId ?? null,
      roomId: sharedSelection.roomId ?? null,
      ...(sharedSelection.roomCleared ? { roomCleared: true } : {}),
    };
  }, [
    hasHashSelection,
    hashSelection.actorId,
    hashSelection.roomId,
    hashView,
    historyState.studioCleared,
    sharedSelection,
  ]);
  const cardsSelection = useMemo<StudioSelectionHandoff>(
    () => ({
      actorId: sharedSelection.actorId ?? null,
      roomId: sharedSelection.roomId ?? null,
      ...(sharedSelection.roomCleared ? { roomCleared: true } : {}),
    }),
    [sharedSelection],
  );
  const handleSelectionChange = useCallback(
    (next: StudioSelectionHandoff) => {
      selectionStore.set(next);
    },
    [selectionStore],
  );

  const canvasInitialSelection = useMemo<StudioSelectionHandoff>(() => {
    if (hashView === "#canvas" && hasHashSelection) {
      return {
        actorId: hashSelection.actorId ?? null,
        roomId: hashSelection.roomId ?? null,
      };
    }
    if (hashView === "#canvas" && historyState.studioPreserveSelection) {
      return {
        actorId: sharedSelection.actorId ?? null,
        roomId: sharedSelection.roomId ?? null,
      };
    }
    return { actorId: null, roomId: null };
  }, [
    hasHashSelection,
    hashSelection.actorId,
    hashSelection.roomId,
    hashView,
    historyState.studioPreserveSelection,
    sharedSelection.actorId,
    sharedSelection.roomId,
  ]);

  const activeView =
    hashView === "#canvas" ? (
      <main className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-app-canvas text-app-ink">
        <Suspense
          fallback={
            <OpsCanvasLoadingFallback
              canvasLabel={t(cm.canvasViewTab)}
              pathname={buildStudioUrl(location, "")}
              title={t(m.pageTitle)}
              towerUrl={buildStudioUrl(location, "#tower")}
            />
          }
        >
          <OpsCanvas
            StudioApprovalDrawer={LazyStudioApprovalDrawer}
            initialSelection={canvasInitialSelection}
            onSelectionChange={handleSelectionChange}
            selectionStore={selectionStore}
          />
        </Suspense>
      </main>
    ) : hashView === "#tower" ? (
      <main
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
        style={{
          background: resolved === "dark" ? "#182441" : "#bad8ea",
        }}
      >
        <Suspense
          fallback={
            <TowerLoadingFallback
              canvasLabel={t(cm.canvasViewTab)}
              canvasUrl={buildStudioUrl(location, "#canvas")}
              pathname={buildStudioUrl(location, "")}
              title={t(m.pageTitle)}
            />
          }
        >
          <Tower
            StudioApprovalDrawer={LazyStudioApprovalDrawer}
            initialSelection={towerInitialSelection}
            onSelectionChange={handleSelectionChange}
            selectionStore={selectionStore}
          />
        </Suspense>
      </main>
    ) : (
      <Suspense fallback={<CardsLoadingFallback title={t(m.pageTitle)} />}>
        <StudioCards
          initialSelection={cardsSelection}
          onSelectionChange={handleSelectionChange}
          roomsRevision={roomsRevision}
          selectionStore={selectionStore}
        />
      </Suspense>
    );

  return (
    <StudioStageKeepaliveProvider tenantId={tenantId}>
      {activeView}
    </StudioStageKeepaliveProvider>
  );
}
