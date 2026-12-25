import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  CubeIcon,
  Film02Icon,
  GridViewIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { agentTowerMessages as towerMessages } from "@/features/agent-tower-lingerx/agent-tower.messages";
import {
  getTowerCanvasBgHex,
  readAgentTowerThemePreference,
  readAgentTowerViewMode,
  resolveAgentTowerTheme,
  writeAgentTowerViewMode,
} from "@/features/agent-tower-lingerx/preferences";
import type { TowerViewMode } from "@/features/agent-tower-lingerx/types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import "@/app/live-studio.css";
import { liveStudioMessages as m } from "./live-studio.messages";
import {
  splitActiveDuration,
  useDocumentVisibility,
  useLiveStudioSnapshot,
  useLiveStudioTimelapse,
  usePrefersReducedMotion,
} from "./queries";
import { StudioApprovalDrawer } from "./studio-approval-drawer";
import { StudioMicroOffice } from "./studio-micro-office";
import {
  type StudioTimelapseHandle,
  StudioTimelapsePanel,
} from "./studio-timelapse-panel";
import { useStudioWhip } from "./studio-whip-nudge";

const LazyAgentTowerView = lazy(
  () => import("@/features/agent-tower-lingerx/agent-tower-view"),
);

/**
 * Lazy-loaded Live Studio page hosting the seven-state micro-office radar,
 * in-place approval drawer, and 10-second overnight timelapse exporter.
 */
export function LiveStudioPage() {
  const t = useT();
  const { resolved: appTheme } = useTheme();
  const { tenantId = "" } = useParams();
  const visible = useDocumentVisibility();
  const reducedMotion = usePrefersReducedMotion();

  const [viewMode, setViewMode] = useState<TowerViewMode>(() =>
    readAgentTowerViewMode("2d"),
  );
  const initialTowerBgHex = useMemo(() => {
    const resolvedTheme = resolveAgentTowerTheme(
      readAgentTowerThemePreference(),
      appTheme,
    );
    return getTowerCanvasBgHex(resolvedTheme, false);
  }, [appTheme]);
  const [redactTimelapse, setRedactTimelapse] = useState(true);
  const [selectedActorId, setSelectedActorId] = useState<string | null>(null);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [resolvedNotice, setResolvedNotice] = useState<string | null>(null);
  const timelapseHandleRef = useRef<StudioTimelapseHandle>(null);

  const handleViewModeChange = (next: TowerViewMode) => {
    setViewMode(next);
    writeAgentTowerViewMode(next);
  };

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

  const selectedAgent = useMemo(() => {
    if (!selectedActorId || !snapshot) return null;
    return (
      snapshotAgents.find((agent) => agent.actor_id === selectedActorId) ?? null
    );
  }, [selectedActorId, snapshot, snapshotAgents]);

  const whip = useStudioWhip({
    onOpenNeedsYouAgent: (agent) => setSelectedActorId(agent.actor_id),
    suspendEscape: Boolean(selectedAgent),
    tenantId,
  });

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

          <div className="flex flex-wrap items-center gap-2">
            <div
              aria-label={t(towerMessages.viewModeGroupAria)}
              className="inline-flex items-center rounded-xl border border-border bg-app-surface p-0.5"
              data-testid="live-studio-view-toggle"
              role="group"
            >
              <button
                aria-pressed={viewMode === "3d"}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  viewMode === "3d"
                    ? "bg-app-ink text-app-canvas"
                    : "text-app-muted hover:text-app-ink",
                )}
                data-testid="live-studio-view-3d"
                onClick={() => handleViewModeChange("3d")}
                type="button"
              >
                <Icon icon={CubeIcon} size={13} />
                <span>{t(towerMessages.viewMode3d)}</span>
              </button>
              <button
                aria-pressed={viewMode === "2d"}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  viewMode === "2d"
                    ? "bg-app-ink text-app-canvas"
                    : "text-app-muted hover:text-app-ink",
                )}
                data-testid="live-studio-view-2d"
                onClick={() => handleViewModeChange("2d")}
                type="button"
              >
                <Icon icon={GridViewIcon} size={13} />
                <span>{t(towerMessages.viewMode2d)}</span>
              </button>
            </div>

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
          </div>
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
        ) : snapshot && snapshotAgents.length === 0 && viewMode === "2d" ? (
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
            {viewMode === "3d" ? (
              <Suspense
                fallback={
                  <section
                    aria-busy="true"
                    className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border p-6"
                    data-testid="agent-tower-loading"
                    style={{
                      backgroundColor: initialTowerBgHex,
                      height: "min(70vh, 640px)",
                      minHeight: "460px",
                    }}
                  >
                    <Skeleton className="h-8 w-48 rounded-full opacity-40" />
                    <p className="rounded-full border border-border bg-app-surface px-3 py-1 text-xs text-app-muted shadow-sm">
                      {t(towerMessages.loading3dScene)}
                    </p>
                  </section>
                }
              >
                <LazyAgentTowerView
                  onOpenApprovalDrawer={(agent) =>
                    setSelectedActorId(agent.actor_id)
                  }
                  onSwitchTo2d={() => handleViewModeChange("2d")}
                  reducedMotion={reducedMotion}
                  selectedActorId={selectedAgent?.actor_id ?? null}
                  snapshot={snapshot}
                  tenantId={tenantId}
                  visible={visible}
                />
              </Suspense>
            ) : (
              <StudioMicroOffice
                agents={snapshotAgents}
                handoffEdges={snapshotHandoffEdges}
                lighting={snapshot.studio_lighting}
                onSelectAgent={(agent) => {
                  setSelectedActorId((current) =>
                    current === agent.actor_id ? null : agent.actor_id,
                  );
                }}
                quotaResetAt={snapshot.quota_reset_at}
                redact={redactTimelapse}
                reducedMotion={reducedMotion}
                selectedActorId={selectedAgent?.actor_id}
                tenantId={tenantId}
                visible={visible}
                whip={whip}
              />
            )}

            {selectedAgent ? (
              <StudioApprovalDrawer
                agent={selectedAgent}
                onClose={() =>
                  setSelectedActorId((current) =>
                    current === selectedAgent.actor_id ? null : current,
                  )
                }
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
