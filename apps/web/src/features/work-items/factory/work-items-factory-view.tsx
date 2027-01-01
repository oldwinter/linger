import "@/app/library-surface.css";

import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { useTheme } from "@/app/theme";
import { Icon } from "@/components/ui/icon";
import {
  useDocumentVisibility,
  useLiveStudioSnapshot,
  usePrefersReducedMotion,
} from "@/features/live-studio/queries";
import { tenantAgentsQueryOptions } from "@/features/rooms/room-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAnotherMe,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { FactoryBoardGrid } from "./factory-board-grid";
import { escapeSelectorValue } from "./factory-choreography";
import { FactoryHeader } from "./factory-header";
import { FactoryLeftRail } from "./factory-left-rail";
import type { FactoryColumnId, FactoryMascotPersona } from "./factory-model";
import { useFactoryDemoController } from "./use-factory-demo";
import { useFactoryLiveChoreography } from "./use-factory-live";
import { useFactoryRuntime } from "./use-factory-runtime";
import { useFactoryThemeSwitch } from "./use-factory-theme-switch";
import { workItemsFactoryMessages as fm } from "./work-items-factory.messages";

export interface WorkItemsFactoryViewProps {
  readonly anotherMe?: TeamHubAnotherMe;
  readonly dashboardSearch: string;
  readonly items: readonly TeamHubWorkItem[];
  readonly onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void;
  readonly onQuickCreate: () => void;
  readonly originRoomLabel: (item: TeamHubWorkItem) => string;
  readonly tenantId: string;
}

function formatLiveClock(date: Date): string {
  const h = String(date.getHours()).padStart(2, "0");
  const m = String(date.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

/**
 * Software Factory view for LingerX Work Items: compact left rail, 4-column
 * live/sandbox board with GPU-only flight choreography, and all secondary
 * configuration tucked inside the Advanced Settings popover.
 */
export function WorkItemsFactoryView({
  anotherMe,
  dashboardSearch,
  items,
  onPeek,
  onQuickCreate,
  originRoomLabel,
  tenantId,
}: WorkItemsFactoryViewProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const { resolved: resolvedTheme, setPreference: setThemePreference } =
    useTheme();
  const documentVisible = useDocumentVisibility();
  const systemReducedMotion = usePrefersReducedMotion();

  const [highlightedCardId, setHighlightedCardId] = useState<string | null>(
    null,
  );
  const [highlightedTone, setHighlightedTone] = useState<string | null>(null);

  const rootRef = useRef<HTMLElement>(null);
  const flightLayerRef = useRef<HTMLDivElement>(null);
  const particleCanvasRef = useRef<HTMLCanvasElement>(null);
  const leadSlotRef = useRef<HTMLSpanElement>(null);
  const clockBtnRef = useRef<HTMLButtonElement>(null);
  const crewGridRef = useRef<HTMLDivElement>(null);
  const colListRefs = useRef<Record<FactoryColumnId, HTMLDivElement | null>>({
    ready: null,
    shipped: null,
    todo: null,
    working: null,
  });

  const rt = useFactoryRuntime({
    documentVisible,
    flightLayerRef,
    particleCanvasRef,
    resolvedTheme,
    rootRef,
    systemReducedMotion,
    t,
  });

  const agentsQuery = useQuery(tenantAgentsQueryOptions(client, tenantId));
  const studioQuery = useLiveStudioSnapshot(
    tenantId,
    documentVisible && !rt.isDemoMode,
  );

  const live = useFactoryLiveChoreography({
    anotherMe,
    choreographyRef: rt.choreographyRef,
    client,
    colListRefs,
    crewGridRef,
    documentVisible,
    effectiveReducedMotion: rt.effectiveReducedMotion,
    isDemoMode: rt.isDemoMode,
    items,
    liveClockNow: rt.liveClockNow,
    onPopShippedKpi: rt.popShippedKpi,
    originRoomLabel,
    prefs: rt.prefs,
    prefsRef: rt.prefsRef,
    queryClient,
    reducedMotionRef: rt.reducedMotionRef,
    rootRef,
    soundRef: rt.soundRef,
    studioAgents: studioQuery.data?.agents,
    t,
    tRef: rt.tRef,
    tenantAgents: agentsQuery.data?.items,
    tenantId,
    unmountedRef: rt.unmountedRef,
  });

  const leadRef = useRef(live.liveSnapshot.lead);
  const { clockTapped, leadBusy, leadBusyRef, triggerThemeSwitch } =
    useFactoryThemeSwitch({
      choreographyRef: rt.choreographyRef,
      clockBtnRef,
      leadRef,
      leadSlotRef,
      prefsRef: rt.prefsRef,
      reducedMotionRef: rt.reducedMotionRef,
      setThemePreference,
      soundRef: rt.soundRef,
      themeRef: rt.themeRef,
      unmountedRef: rt.unmountedRef,
    });

  const demo = useFactoryDemoController({
    choreographyRef: rt.choreographyRef,
    colListRefs,
    crewGridRef,
    isDemoMode: rt.isDemoMode,
    leadBusyRef,
    onAutoThemeSwitch: () => void triggerThemeSwitch(),
    onPopShippedKpi: rt.popShippedKpi,
    prefsRef: rt.prefsRef,
    reducedMotionRef: rt.reducedMotionRef,
    resolvedTheme,
    soundRef: rt.soundRef,
    t,
    unmountedRef: rt.unmountedRef,
  });

  const snapshot = rt.isDemoMode ? demo.snapshot : live.liveSnapshot;

  useEffect(() => {
    leadRef.current = snapshot.lead;
  }, [snapshot.lead]);

  const crewPersonaById = useMemo(() => {
    const map = new Map<string, FactoryMascotPersona>();
    map.set(snapshot.lead.id, snapshot.lead);
    for (const slot of snapshot.crew) {
      map.set(slot.persona.id, slot.persona);
    }
    return map;
  }, [snapshot.crew, snapshot.lead]);

  const clockLabel = rt.isDemoMode
    ? demo.clockLabel
    : formatLiveClock(rt.liveClockNow);
  const statusPillLabel = rt.isDemoMode
    ? demo.demoPaused
      ? t(fm.statusPaused)
      : t(fm.statusDemo)
    : t(fm.statusLive);
  const leadStatusLabel = leadBusy
    ? t(fm.leadStatusSwitching)
    : resolvedTheme === "dark"
      ? t(fm.leadStatusNight)
      : t(fm.leadStatusFloor);
  const approveButtonDisabled = rt.isDemoMode
    ? snapshot.approvableReadyCount === 0 || demo.approvingBatch
    : snapshot.approvableReadyCount === 0 || live.approvingLiveBatch;
  const approveButtonTitle =
    !rt.isDemoMode &&
    snapshot.readyCount > 0 &&
    snapshot.approvableReadyCount === 0
      ? t(fm.approveNoResolvableHint)
      : undefined;

  return (
    <section
      aria-label={t(fm.factoryRegionLabel)}
      className="lx-factory"
      data-mode={rt.prefs.runMode}
      data-paused={rt.isDemoMode && demo.demoPaused ? "true" : "false"}
      data-reduced-motion={rt.effectiveReducedMotion ? "true" : "false"}
      data-testid="work-items-factory-view"
      data-theme={resolvedTheme}
      ref={rootRef}
    >
      <FactoryHeader
        activeCount={snapshot.workingCount}
        agentCount={snapshot.crew.length + 1}
        clockBtnRef={clockBtnRef}
        clockLabel={clockLabel}
        clockTapped={clockTapped}
        demoPaused={demo.demoPaused}
        isDemoMode={rt.isDemoMode}
        onRestartDemo={demo.restartDemo}
        onSpawnDemoTask={demo.spawnAndDispatchDemoTask}
        onToggleDemoPaused={demo.toggleDemoPaused}
        onTriggerThemeSwitch={() => void triggerThemeSwitch()}
        onUpdatePrefs={rt.updatePrefs}
        prefs={rt.prefs}
        readyCount={snapshot.readyCount}
        resolvedTheme={resolvedTheme}
        statusPillLabel={statusPillLabel}
      />

      {live.approveError ? (
        <div className="lx-alert-banner" role="alert">
          <span>{live.approveError}</span>
          <button
            aria-label={t(commonMessages.close)}
            className="lx-alert-close"
            data-voice-close
            onClick={live.clearApproveError}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </div>
      ) : null}

      {!rt.isDemoMode && items.length === 0 ? (
        <div
          className="lx-empty-banner"
          data-testid="factory-live-empty-banner"
        >
          <span>{t(fm.emptyFloorHint)}</span>
          <button
            className="lx-btn"
            onClick={() => rt.updatePrefs({ runMode: "demo" })}
            type="button"
          >
            {t(fm.openDemoHint)}
          </button>
        </div>
      ) : null}

      <div className="lx-workspace">
        <FactoryLeftRail
          crewGridRef={crewGridRef}
          isDemoMode={rt.isDemoMode}
          leadBusy={leadBusy}
          leadSlotRef={leadSlotRef}
          leadStatusLabel={leadStatusLabel}
          onHighlightCard={(cardId, tone) => {
            setHighlightedCardId(cardId);
            setHighlightedTone(tone);
          }}
          onOpenAgentCard={(workItem, cardId) => {
            const anchor = rootRef.current?.querySelector<HTMLAnchorElement>(
              `a[data-factory-card-id="${escapeSelectorValue(cardId)}"]`,
            );
            if (anchor) onPeek(workItem, anchor);
          }}
          onTriggerThemeSwitch={() => void triggerThemeSwitch()}
          shippedPopped={rt.shippedPopped}
          snapshot={snapshot}
        />

        <FactoryBoardGrid
          approveButtonDisabled={approveButtonDisabled}
          approveButtonTitle={approveButtonTitle}
          crewPersonaById={crewPersonaById}
          dashboardSearch={dashboardSearch}
          highlightedCardId={highlightedCardId}
          highlightedTone={highlightedTone}
          isDemoMode={rt.isDemoMode}
          onAddTodo={() => {
            if (rt.isDemoMode) {
              demo.spawnDemoTodo(true);
              rt.soundRef.current?.playPickup();
            } else {
              onQuickCreate();
            }
          }}
          onApproveAll={() => {
            if (rt.isDemoMode) {
              void demo.approveAllDemoReady(true);
            } else {
              void live.handleLiveApproveAll();
            }
          }}
          onApproveDemoCard={(cardId) =>
            void demo.approveDemoCard(cardId, 0, true)
          }
          onDispatchDemoTodo={(cardId) => void demo.dispatchDemoTodo(cardId)}
          onPeek={onPeek}
          setColumnListRef={(col, node) => {
            colListRefs.current[col] = node;
          }}
          snapshot={snapshot}
          tenantId={tenantId}
        />
      </div>

      <div
        aria-hidden="true"
        className="lx-flight-layer"
        data-testid="factory-flight-layer"
        ref={flightLayerRef}
      />
      <canvas
        aria-hidden="true"
        className="lx-particle-canvas"
        ref={particleCanvasRef}
      />
    </section>
  );
}
