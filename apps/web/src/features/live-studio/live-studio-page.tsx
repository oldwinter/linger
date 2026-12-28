import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Film02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useParams } from "react-router";

import { useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { opsCanvasEntryMessages as cm } from "@/features/agent-ops-canvas-lingerx/ops-canvas-entry.messages";
import { useT } from "@/i18n/use-translation";

import "@/app/live-studio.css";
import { liveStudioMessages as m } from "./live-studio.messages";
import {
  liveStudioSnapshotQueryKey,
  splitActiveDuration,
  useDocumentVisibility,
  useLiveStudioSnapshot,
  useLiveStudioTimelapse,
  usePrefersReducedMotion,
} from "./queries";
import type { LiveStudioSnapshotResponse } from "./types";
import { StudioApprovalDrawer } from "./studio-approval-drawer";
import { StudioMicroOffice } from "./studio-micro-office";
import {
  type StudioTimelapseHandle,
  StudioTimelapsePanel,
} from "./studio-timelapse-panel";
import { useStudioWhip } from "./studio-whip-nudge";

/**
 * Lazy-loaded Live Studio page hosting the seven-state micro-office radar,
 * in-place approval drawer, and 10-second overnight timelapse exporter.
 */
const Tower = lazy(
  () => import("@/features/agent-tower-lingerx/agent-tower-view"),
);
const OpsCanvas = lazy(
  () => import("@/features/agent-ops-canvas-lingerx/ops-canvas-view"),
);

export interface StudioSelectionHandoff {
  actorId?: string | null;
  roomId?: string | null;
}

function parseStudioHash(hash: string): {
  view: string;
  selection: StudioSelectionHandoff;
} {
  const [view = "", query = ""] = hash.split("?");
  if (!query) return { view, selection: {} };
  const params = new URLSearchParams(query);
  return {
    view,
    selection: {
      actorId: params.get("actor"),
      roomId: params.get("room"),
    },
  };
}

function studioHashTarget(view: "#tower", selection: StudioSelectionHandoff) {
  const params = new URLSearchParams();
  if (selection.actorId) params.set("actor", selection.actorId);
  if (selection.roomId) params.set("room", selection.roomId);
  const query = params.toString();
  return query ? `${view}?${query}` : view;
}

function TowerLoadingFallback({
  pathname,
  title,
  canvasLabel,
}: {
  pathname: string;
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
          to="#canvas"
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

export function LiveStudioPage() {
  const location = useLocation();
  const { tenantId = "" } = useParams();
  const queryClient = useQueryClient();
  const { resolved } = useTheme();
  const t = useT();
  const [sharedSelection, setSharedSelection] =
    useState<StudioSelectionHandoff>({});
  const { view: hashView, selection: hashSelection } = useMemo(
    () => parseStudioHash(location.hash),
    [location.hash],
  );
  // Clear shared selection whenever an authoritative live snapshot confirms
  // the selected actor has been removed, across both 2D and 3D views.
  useEffect(() => {
    if (!tenantId || !sharedSelection.actorId) return;
    const key = liveStudioSnapshotQueryKey(tenantId);
    const pruneIfRemoved = () => {
      const state = queryClient.getQueryState<LiveStudioSnapshotResponse>(key);
      const agents = state?.data?.agents;
      if (!Array.isArray(agents)) return;
      const exists = agents.some(
        (agent) => agent?.actor_id === sharedSelection.actorId,
      );
      if (!exists) {
        setSharedSelection({ actorId: null, roomId: null });
      }
    };
    pruneIfRemoved();
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated" || event.type === "added") {
        pruneIfRemoved();
      }
    });
  }, [queryClient, sharedSelection.actorId, tenantId]);

  const hasHashSelection = Boolean(
    hashSelection.actorId || hashSelection.roomId,
  );
  const effectiveSelection = useMemo<StudioSelectionHandoff>(
    () =>
      hasHashSelection
        ? {
            actorId: hashSelection.actorId ?? null,
            roomId: hashSelection.roomId ?? null,
          }
        : {
            actorId: sharedSelection.actorId ?? null,
            roomId: sharedSelection.roomId ?? null,
          },
    [
      hasHashSelection,
      hashSelection.actorId,
      hashSelection.roomId,
      sharedSelection,
    ],
  );
  const handleSelectionChange = useCallback((next: StudioSelectionHandoff) => {
    setSharedSelection((prev) =>
      prev.actorId === (next.actorId ?? null) &&
      prev.roomId === (next.roomId ?? null)
        ? prev
        : { actorId: next.actorId ?? null, roomId: next.roomId ?? null },
    );
  }, []);

  if (hashView === "#canvas") {
    return (
      <main className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-app-canvas text-app-ink">
        <Suspense fallback={<Link to={location.pathname}>2D</Link>}>
          <OpsCanvas StudioApprovalDrawer={StudioApprovalDrawer} />
        </Suspense>
      </main>
    );
  }
  if (hashView === "#tower") {
    return (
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
              pathname={location.pathname}
              title={t(m.pageTitle)}
            />
          }
        >
          <Tower
            StudioApprovalDrawer={StudioApprovalDrawer}
            initialSelection={effectiveSelection}
            onSelectionChange={handleSelectionChange}
          />
        </Suspense>
      </main>
    );
  }
  return (
    <StudioCards
      initialSelection={effectiveSelection}
      onSelectionChange={handleSelectionChange}
    />
  );
}

function StudioCards({
  initialSelection,
  onSelectionChange,
}: {
  initialSelection: StudioSelectionHandoff;
  onSelectionChange: (selection: StudioSelectionHandoff) => void;
}) {
  const t = useT();
  const { tenantId = "" } = useParams();
  const visible = useDocumentVisibility();
  const reducedMotion = usePrefersReducedMotion();

  const [redactTimelapse, setRedactTimelapse] = useState(true);
  const [selectedActorId, setSelectedActorId] = useState<string | null>(
    () => initialSelection.actorId ?? null,
  );
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [resolvedNotice, setResolvedNotice] = useState<string | null>(null);
  const timelapseHandleRef = useRef<StudioTimelapseHandle>(null);

  const snapshotQuery = useLiveStudioSnapshot(tenantId, visible);
  const timelapseQuery = useLiveStudioTimelapse(tenantId, redactTimelapse);

  const snapshot = snapshotQuery.data;
  const timelapse = timelapseQuery.data;
  const snapshotAgents = useMemo(
    () =>
      Array.isArray(snapshot?.agents)
        ? snapshot.agents.filter(
            (agent): agent is NonNullable<typeof agent> =>
              Boolean(agent) && typeof agent === "object",
          )
        : [],
    [snapshot?.agents],
  );
  const snapshotHandoffEdges = Array.isArray(snapshot?.handoff_edges)
    ? snapshot.handoff_edges.filter(
        (edge): edge is NonNullable<typeof edge> =>
          Boolean(edge) && typeof edge === "object",
      )
    : [];

  const hasAuthoritativeSnapshot = Boolean(
    snapshot && !snapshotQuery.isPlaceholderData,
  );
  const selectedAgent = useMemo(() => {
    if (!selectedActorId || !snapshot) return null;
    return (
      snapshotAgents.find((agent) => agent.actor_id === selectedActorId) ?? null
    );
  }, [selectedActorId, snapshot, snapshotAgents]);

  // If an authoritative snapshot confirms the selected actor was removed,
  // clear local selection immediately so neither the drawer nor outgoing view
  // links retain stale actor/room identifiers.
  if (hasAuthoritativeSnapshot && selectedActorId && !selectedAgent) {
    setSelectedActorId(null);
  }

  const selectActor = useCallback(
    (nextActorId: string | null, roomId?: string | null) => {
      setSelectedActorId(nextActorId);
      onSelectionChange({
        actorId: nextActorId,
        roomId: roomId ?? null,
      });
    },
    [onSelectionChange],
  );

  const whip = useStudioWhip({
    onOpenNeedsYouAgent: (agent) => selectActor(agent.actor_id, agent.room_id),
    suspendEscape: Boolean(selectedAgent),
    tenantId,
  });

  const viewHandoff = useMemo<StudioSelectionHandoff>(() => {
    if (hasAuthoritativeSnapshot) {
      return {
        actorId: selectedAgent?.actor_id ?? null,
        roomId: selectedAgent?.room_id ?? null,
      };
    }
    return {
      actorId: selectedAgent?.actor_id ?? selectedActorId,
      roomId:
        selectedAgent?.room_id ??
        (selectedActorId ? (initialSelection.roomId ?? null) : null),
    };
  }, [
    hasAuthoritativeSnapshot,
    initialSelection.roomId,
    selectedActorId,
    selectedAgent,
  ]);

  const timelapseEvents = useMemo(
    () =>
      Array.isArray(timelapse?.events)
        ? timelapse.events.filter(
            (event): event is NonNullable<typeof event> =>
              Boolean(event) && typeof event === "object",
          )
        : [],
    [timelapse?.events],
  );
  const sanitizedTimelapse = useMemo(
    () => (timelapse ? { ...timelapse, events: timelapseEvents } : undefined),
    [timelapse, timelapseEvents],
  );
  const showMorningBanner = Boolean(
    !bannerDismissed && timelapseEvents.length > 0,
  );
  const morningDuration = splitActiveDuration(
    timelapse?.summary?.active_duration_sec ?? 0,
  );

  return (
    <main
      aria-label={t(m.pageTitle)}
      className="live-studio-root min-h-0 flex-1 overflow-y-auto bg-app-canvas px-4 py-6 sm:px-8"
      data-paused={visible ? "false" : "true"}
      data-testid="live-studio-page"
    >
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
        {/* Page header */}
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-5">
          <div>
            <h1 className="text-2xl font-medium tracking-tight text-app-ink">
              {t(m.pageTitle)}
            </h1>
            <p className="mt-1.5 text-sm text-app-muted">{t(m.pageSubtitle)}</p>
          </div>

          <Link
            aria-label={t(cm.canvasEntryAria)}
            className="ml-auto rounded-full border border-border bg-app-surface px-4 py-2 text-sm font-medium hover:bg-app-hover"
            onClick={() => {
              if (!viewHandoff.actorId && !viewHandoff.roomId) {
                onSelectionChange({ actorId: null, roomId: null });
              }
            }}
            to="#canvas"
          >
            {t(cm.canvasViewTab)}
          </Link>
          <Link
            className="rounded-full border border-border bg-app-surface px-4 py-2 text-sm font-medium hover:bg-app-hover"
            aria-label={"3D · " + t(m.pageTitle)}
            onClick={() => onSelectionChange(viewHandoff)}
            to={studioHashTarget("#tower", viewHandoff)}
          >
            3D
          </Link>
          <Button
            data-voice-risk="confirm"
            loading={snapshotQuery.isFetching}
            onClick={() => {
              void snapshotQuery.refetch();
              void timelapseQuery.refetch();
            }}
            size="compact"
            tone="secondary"
          >
            <Icon icon={RefreshIcon} size={14} />
            <span>
              {snapshotQuery.isFetching
                ? t(m.refreshingSnapshot)
                : t(m.refreshSnapshot)}
            </span>
          </Button>
        </header>

        {/* Dismissible morning overnight timelapse banner */}
        {showMorningBanner ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-app-surface px-4 py-3"
            data-testid="morning-timelapse-banner"
          >
            <div className="flex items-center gap-2.5 text-sm font-medium text-app-ink">
              <Icon
                className="shrink-0 text-app-muted"
                icon={Film02Icon}
                size={16}
              />
              <span className="tabular-nums">
                {t(m.morningBannerTitle, {
                  hours: morningDuration.hours,
                  mins: morningDuration.mins,
                })}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                data-testid="morning-banner-replay-cta"
                data-voice-risk="confirm"
                onClick={() => timelapseHandleRef.current?.replay()}
                size="compact"
                tone="primary"
              >
                {t(m.morningBannerCta)}
              </Button>
              <button
                aria-label={t(m.morningBannerDismiss)}
                className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-voice-close
                onClick={() => setBannerDismissed(true)}
                type="button"
              >
                <Icon icon={Cancel01Icon} size={14} />
              </button>
            </div>
          </div>
        ) : null}

        {/* In-place decision feedback */}
        {resolvedNotice ? (
          <div
            className="flex items-center justify-between gap-2 rounded-xl border border-app-border bg-app-status-success-surface px-3.5 py-2 text-xs font-medium text-app-status-success-text"
            data-testid="decision-resolved-banner"
            role="status"
          >
            <span className="flex items-center gap-1.5">
              <Icon icon={CheckmarkCircle02Icon} size={14} />
              <span>{resolvedNotice}</span>
            </span>
            <button
              aria-label={t(m.drawerClose)}
              className="rounded p-1 hover:bg-app-hover"
              data-voice-close
              onClick={() => setResolvedNotice(null)}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={12} />
            </button>
          </div>
        ) : null}

        {/* Primary 7-State Micro-Office Radar + In-Place Approval Drawer */}
        {snapshotQuery.isLoading ? (
          <section
            aria-busy="true"
            className="grid grid-cols-1 gap-3.5 rounded-2xl border border-border bg-app-surface p-5 sm:grid-cols-2 lg:grid-cols-3"
          >
            {["s1", "s2", "s3"].map((id) => (
              <Skeleton className="h-28 rounded-xl" key={id} />
            ))}
          </section>
        ) : snapshotQuery.unavailable ? (
          <section
            className="flex flex-col items-start gap-3 rounded-2xl border border-border bg-app-surface p-6"
            data-testid="live-studio-unavailable"
          >
            <h2 className="text-sm font-semibold text-app-ink">
              {t(m.unavailableTitle)}
            </h2>
            <p className="max-w-xl text-xs leading-5 text-app-muted">
              {t(m.unavailableBody)}
            </p>
            <Link
              className="inline-flex h-8 items-center rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
              to={`/t/${encodeURIComponent(tenantId)}/rooms`}
            >
              {t(m.goToRooms)}
            </Link>
          </section>
        ) : snapshotQuery.isError ? (
          <section
            className="flex flex-col items-start gap-3 rounded-2xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-6"
            role="alert"
          >
            <h2 className="text-sm font-semibold text-(--app-status-danger-text)">
              {t(m.loadErrorTitle)}
            </h2>
            <Button
              data-voice-risk="confirm"
              onClick={() => void snapshotQuery.refetch()}
              size="compact"
              tone="secondary"
            >
              {t(m.retryLoad)}
            </Button>
          </section>
        ) : snapshot && snapshotAgents.length === 0 ? (
          <section
            className="flex flex-col items-start gap-3 rounded-2xl border border-border bg-app-surface p-6"
            data-testid="live-studio-empty-agents"
          >
            <h2 className="text-sm font-semibold text-app-ink">
              {t(m.emptyAgentsTitle)}
            </h2>
            <p className="max-w-xl text-xs leading-5 text-app-muted">
              {t(m.emptyAgentsBody)}
            </p>
            <Link
              className="inline-flex h-8 items-center rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
              to={`/t/${encodeURIComponent(tenantId)}/rooms`}
            >
              {t(m.goToRooms)}
            </Link>
          </section>
        ) : snapshot ? (
          <div
            className={`grid grid-cols-1 gap-4 ${
              selectedAgent ? "xl:grid-cols-[minmax(0,1fr)_360px]" : ""
            }`}
          >
            <StudioMicroOffice
              agents={snapshotAgents}
              handoffEdges={snapshotHandoffEdges}
              lighting={snapshot.studio_lighting}
              onSelectAgent={(agent) => {
                const next =
                  selectedActorId === agent.actor_id ? null : agent.actor_id;
                selectActor(next, next ? agent.room_id : null);
              }}
              quotaResetAt={snapshot.quota_reset_at}
              redact={redactTimelapse}
              reducedMotion={reducedMotion}
              selectedActorId={selectedAgent?.actor_id}
              tenantId={tenantId}
              visible={visible}
              whip={whip}
            />

            {selectedAgent ? (
              <StudioApprovalDrawer
                agent={selectedAgent}
                onClose={() => {
                  if (selectedActorId === selectedAgent.actor_id) {
                    selectActor(null, null);
                  }
                }}
                onDecisionResolved={(agentName) =>
                  setResolvedNotice(
                    t(m.drawerDecisionResolved, { name: agentName }),
                  )
                }
                tenantId={tenantId}
              />
            ) : null}
          </div>
        ) : null}

        {/* 10-Second Overnight Timelapse Replay & Export Studio */}
        <StudioTimelapsePanel
          data={sanitizedTimelapse}
          handleRef={timelapseHandleRef}
          isLoading={timelapseQuery.isLoading}
          onRedactChange={setRedactTimelapse}
          redact={redactTimelapse}
          reducedMotion={reducedMotion}
          tenantId={tenantId}
          unavailable={timelapseQuery.unavailable}
          visible={visible}
        />
      </div>
    </main>
  );
}
