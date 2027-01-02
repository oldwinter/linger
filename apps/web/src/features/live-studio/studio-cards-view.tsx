import {
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Film02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { opsCanvasEntryMessages as cm } from "@/features/agent-ops-canvas-lingerx/ops-canvas-entry.messages";
import { tenantRoomsQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import "@/app/live-studio.css";
import { liveStudioMessages as m } from "./live-studio.messages";
import {
  splitActiveDuration,
  useDocumentVisibility,
  useLiveStudioSnapshot,
  useLiveStudioTimelapse,
  usePrefersReducedMotion,
} from "./queries";
import { LazyStudioApprovalDrawer } from "./lazy-studio-approval-drawer";
import {
  buildStudioUrl,
  buildTowerHash,
  isUnmodifiedPrimaryClick,
  type StudioSelectionHandoff,
  type StudioSelectionStore,
} from "./studio-hash";
import { StudioMicroOffice } from "./studio-micro-office";
import { StudioViewSwitcher } from "./studio-view-switcher";
import {
  type StudioTimelapseHandle,
  StudioTimelapsePanel,
} from "./studio-timelapse-panel";
import { useStudioWhip } from "./studio-whip-nudge";

export interface StudioCardsViewProps {
  readonly initialSelection: StudioSelectionHandoff;
  readonly onSelectionChange: (selection: StudioSelectionHandoff) => void;
  readonly roomsRevision: number;
  readonly selectionStore: StudioSelectionStore;
}

export default function StudioCardsView({
  initialSelection,
  onSelectionChange,
  roomsRevision,
  selectionStore,
}: StudioCardsViewProps) {
  const t = useT();
  const location = useLocation();
  const { tenantId = "" } = useParams();
  const queryClient = useQueryClient();
  const visible = useDocumentVisibility();
  const reducedMotion = usePrefersReducedMotion();

  const [redactTimelapse, setRedactTimelapse] = useState(true);
  const [selectedActorId, setSelectedActorId] = useState<string | null>(
    () => initialSelection.actorId ?? null,
  );
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(
    () => initialSelection.roomId ?? null,
  );
  const [roomCleared, setRoomCleared] = useState<boolean>(() =>
    Boolean(initialSelection.roomCleared),
  );
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [resolvedNotice, setResolvedNotice] = useState<string | null>(null);
  const timelapseHandleRef = useRef<StudioTimelapseHandle>(null);

  const snapshotQuery = useLiveStudioSnapshot(tenantId, visible);
  const timelapseQuery = useLiveStudioTimelapse(tenantId, redactTimelapse);

  const resolveValidRoomId = useCallback(
    (candidateRoomId: string | null | undefined): string | null => {
      if (!candidateRoomId) return null;
      if (!tenantId) return candidateRoomId;
      const roomState = queryClient.getQueryState<{
        items?: TeamHubRoomListItem[];
      }>(tenantRoomsQueryKey(tenantId));
      const items = roomState?.data?.items;
      if (!Array.isArray(items)) return candidateRoomId;
      return items.some(
        (room) => room && !room.archived_at && room.id === candidateRoomId,
      )
        ? candidateRoomId
        : null;
    },
    [queryClient, tenantId],
  );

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
    setSelectedRoomId(null);
    setRoomCleared(false);
  }

  // Also reflect external room pruning (e.g. room archived/deleted) from the
  // shared selection store, marking `roomCleared` so we never reconstruct the
  // removed room from a stale snapshot's `selectedAgent.room_id`.
  if (
    (selectedRoomId || (!roomCleared && initialSelection.roomCleared)) &&
    initialSelection.roomId === null &&
    (selectedActorId ?? null) === (initialSelection.actorId ?? null)
  ) {
    if (selectedRoomId) setSelectedRoomId(null);
    if (initialSelection.roomCleared && !roomCleared) setRoomCleared(true);
  }

  const selectActor = useCallback(
    (nextActorId: string | null, roomId?: string | null) => {
      const validRoomId = nextActorId ? resolveValidRoomId(roomId) : null;
      const nextRoomCleared = Boolean(nextActorId && roomId && !validRoomId);
      setSelectedActorId(nextActorId);
      setSelectedRoomId(validRoomId);
      setRoomCleared(nextRoomCleared);
      onSelectionChange({
        actorId: nextActorId,
        roomId: validRoomId,
        ...(nextRoomCleared ? { roomCleared: true } : {}),
      });
    },
    [onSelectionChange, resolveValidRoomId],
  );

  const whip = useStudioWhip({
    onOpenNeedsYouAgent: (agent) => selectActor(agent.actor_id, agent.room_id),
    suspendEscape: Boolean(selectedAgent),
    tenantId,
  });

  // Preserve the incoming roomId alongside a valid actorId (e.g., sibling
  // station in a different room than snapshot's representative room_id) as
  // well as room-only selections until explicitly changed in 2D or confirmed
  // removed. Always validate against authoritative cached rooms so deleted
  // rooms never reappear on reselection.
  const viewHandoff = useMemo<StudioSelectionHandoff>(() => {
    void roomsRevision;
    if (hasAuthoritativeSnapshot && selectedActorId && !selectedAgent) {
      return { actorId: null, roomId: null };
    }
    const actorId = selectedAgent?.actor_id ?? selectedActorId ?? null;
    const rawRoomId = roomCleared
      ? null
      : (selectedRoomId ?? selectedAgent?.room_id ?? null);
    const roomId = resolveValidRoomId(rawRoomId);
    const cleared = roomCleared || Boolean(actorId && rawRoomId && !roomId);
    return {
      actorId,
      roomId,
      ...(cleared ? { roomCleared: true } : {}),
    };
  }, [
    hasAuthoritativeSnapshot,
    resolveValidRoomId,
    roomCleared,
    roomsRevision,
    selectedActorId,
    selectedAgent,
    selectedRoomId,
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
        {/* Page header with unified top-left spatial view switcher */}
        <header className="flex flex-col gap-3 border-b border-border pb-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <StudioViewSwitcher
              activeView="cards"
              ariaLabel={t(m.pageTitle)}
              canvasAriaLabel={t(cm.canvasEntryAria)}
              canvasHref={buildStudioUrl(location, "#canvas")}
              canvasLabel={t(cm.canvasViewTab)}
              canvasState={{
                studioGen: selectionStore.currentGen(),
                studioPreserveSelection: Boolean(
                  viewHandoff.actorId || viewHandoff.roomId,
                ),
              }}
              cardsHref={buildStudioUrl(location, "")}
              onBeforeSelectCanvas={(event) => {
                if (isUnmodifiedPrimaryClick(event)) {
                  onSelectionChange(viewHandoff);
                }
              }}
              onBeforeSelectTower={() => onSelectionChange(viewHandoff)}
              testId="cards-view-switcher"
              towerAriaLabel={"3D · " + t(m.pageTitle)}
              towerHref={buildStudioUrl(location, buildTowerHash(viewHandoff))}
              towerState={{
                studioFlyIn: Boolean(viewHandoff.actorId || viewHandoff.roomId),
                studioGen: selectionStore.currentGen(),
              }}
              variant="surface"
            />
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
          <div>
            <h1 className="text-2xl font-medium tracking-tight text-app-ink">
              {t(m.pageTitle)}
            </h1>
            <p className="mt-1 text-sm text-app-muted">{t(m.pageSubtitle)}</p>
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
              <LazyStudioApprovalDrawer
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
