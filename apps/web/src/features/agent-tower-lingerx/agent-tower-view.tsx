import {
  AlertCircleIcon,
  ArrowRight01Icon,
  Cancel01Icon,
  CpuIcon,
  FlashIcon,
  Home01Icon,
  Layers01Icon,
  Message01Icon,
  PaintBoardIcon,
  RefreshIcon,
  SparklesIcon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { useTheme } from "@/app/theme";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { formatQuotaCountdown } from "@/features/live-studio/queries";
import type {
  LiveStudioAgentEntry,
  LiveStudioSnapshotResponse,
  StudioAgentState,
} from "@/features/live-studio/types";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { localModelsQueryOptions } from "@/features/local-models/local-models-queries";
import {
  anotherMeQueryOptions,
  tenantAgentsQueryOptions,
  tenantRoomsQueryOptions,
} from "@/features/rooms/bootstrap-queries";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { tenantRoutinesQueryOptions } from "@/features/routines/routines-queries";
import {
  useSystemTelemetryStream,
  type SystemTelemetryView,
} from "@/features/system-monitor/system-monitor-queries";
import {
  useOptionalTeamHubRuntime,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { agentTowerMessages as m } from "./agent-tower.messages";
import { buildTowerSpatialPlan } from "./plan";
import {
  getTowerCanvasBgHex,
  readAgentTowerScalePreference,
  readAgentTowerThemePreference,
  resolveAgentTowerTheme,
  writeAgentTowerScalePreference,
  writeAgentTowerThemePreference,
} from "./preferences";
import {
  AgentTowerStageController,
  isWebGL2Available,
} from "./stage-controller";
import {
  buildTowerViewModel,
  mergeBasementTelemetry,
  sanitizeEverydayActivity,
  type BuildTowerViewModelInput,
} from "./tower-data-adapter";
import type {
  ProjectedAgentBadge,
  ResolvedTowerTheme,
  TowerAgentRecord,
  TowerInteractiveSelection,
  TowerMeetingGroup,
  TowerScalePreference,
  TowerThemePreference,
} from "./types";

export interface AgentTowerViewProps {
  readonly snapshot?: LiveStudioSnapshotResponse | null;
  readonly tenantId: string;
  readonly visible: boolean;
  readonly reducedMotion: boolean;
  readonly selectedActorId: string | null;
  readonly onOpenApprovalDrawer: (agent: LiveStudioAgentEntry) => void;
  readonly onSwitchTo2d: () => void;
  /** Optional test hook to override WebGL2 probe result cleanly. */
  readonly webglSupportedOverride?: boolean;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function stateBadgeTone(
  state: StudioAgentState,
): "warning" | "success" | "danger" | "info" | "neutral" {
  switch (state) {
    case "needs_you":
      return "warning";
    case "working":
    case "done":
      return "success";
    case "error":
      return "danger";
    case "look_around":
      return "info";
    case "waiting_quota":
    case "idle":
      return "neutral";
  }
}

export function AgentTowerView(props: AgentTowerViewProps) {
  const runtime = useOptionalTeamHubRuntime();
  if (runtime && props.tenantId) {
    return (
      <AgentTowerRuntimeConnected
        key={props.tenantId}
        {...props}
        runtime={runtime}
      />
    );
  }
  return (
    <AgentTowerViewContent
      key={props.tenantId}
      {...props}
      extraData={null}
      liveTelemetry={null}
      telemetryOnline={false}
    />
  );
}

function AgentTowerRuntimeConnected(
  props: AgentTowerViewProps & { readonly runtime: TeamHubRuntime },
) {
  const { runtime, tenantId, visible } = props;

  const agentsQuery = useQuery(
    tenantAgentsQueryOptions(runtime.client, tenantId),
  );
  const anotherMeQuery = useQuery(
    anotherMeQueryOptions(runtime.client, tenantId),
  );
  const roomsQuery = useQuery(
    tenantRoomsQueryOptions(runtime.client, tenantId),
  );
  const computersQuery = useQuery(
    localComputersQueryOptions(runtime.client, tenantId),
  );
  const routinesQuery = useQuery(
    tenantRoutinesQueryOptions(runtime.client, tenantId),
  );

  const primaryComputerId = useMemo(() => {
    const items = computersQuery.data?.items ?? [];
    const online = items.find((c) => c.status === "online") ?? items[0];
    return online?.computer_id ?? "";
  }, [computersQuery.data?.items]);

  const localModelsQuery = useQuery({
    ...localModelsQueryOptions(
      runtime.client,
      tenantId,
      primaryComputerId || "__none__",
    ),
    enabled: Boolean(primaryComputerId),
  });

  const telemetryStream = useSystemTelemetryStream({
    computerId: primaryComputerId,
    enabled: Boolean(primaryComputerId),
    paused: !visible,
    retryToken: 0,
    tenantId,
  });

  // Decouple high-frequency 1-2s live hardware telemetry from 3D scene inputs:
  // the 3D scene only depends on the stable boolean `telemetryOnline`, while
  // live metrics flow exclusively into the B1 Compute Room UI card.
  const telemetryOnline = Boolean(
    telemetryStream.view?.online ||
    (telemetryStream.view?.telemetry?.inference?.loaded_models?.length ?? 0) >
      0,
  );

  const extraData = useMemo<
    Omit<BuildTowerViewModelInput, "snapshot" | "systemTelemetry">
  >(
    () => ({
      tenantAgents: agentsQuery.data?.items,
      anotherMe: anotherMeQuery.data,
      rooms: roomsQuery.data?.items,
      localComputers: computersQuery.data?.items,
      localModels: localModelsQuery.data,
      routines: routinesQuery.data?.items,
    }),
    [
      agentsQuery.data?.items,
      anotherMeQuery.data,
      roomsQuery.data?.items,
      computersQuery.data?.items,
      localModelsQuery.data,
      routinesQuery.data?.items,
    ],
  );

  return (
    <AgentTowerViewContent
      {...props}
      extraData={extraData}
      liveTelemetry={telemetryStream.view}
      telemetryOnline={telemetryOnline}
    />
  );
}

function AgentTowerViewContent({
  snapshot,
  tenantId,
  visible,
  reducedMotion,
  selectedActorId,
  onOpenApprovalDrawer,
  onSwitchTo2d,
  webglSupportedOverride,
  extraData,
  liveTelemetry,
  telemetryOnline,
}: AgentTowerViewProps & {
  readonly extraData: Omit<
    BuildTowerViewModelInput,
    "snapshot" | "systemTelemetry"
  > | null;
  readonly liveTelemetry: SystemTelemetryView | null;
  readonly telemetryOnline: boolean;
}) {
  const t = useT();
  const { resolved: appTheme } = useTheme();
  const interfaceMode = useInterfaceMode();
  const layoutPolicy = resolveLayoutPolicyFromContext(interfaceMode);
  const isEverydayMode = layoutPolicy.layoutKind === "everyday";

  const [scalePref, setScalePref] = useState<TowerScalePreference>(() =>
    readAgentTowerScalePreference(),
  );
  const [themePref, setThemePref] = useState<TowerThemePreference>(() =>
    readAgentTowerThemePreference(),
  );
  const [focusFloorId, setFocusFloorId] = useState<string | null>(null);
  const [selection, setSelection] = useState<TowerInteractiveSelection | null>(
    null,
  );
  const [badges, setBadges] = useState<readonly ProjectedAgentBadge[]>([]);
  const [contextLost, setContextLost] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const webglAvailable = useMemo(() => {
    if (typeof webglSupportedOverride === "boolean") {
      return webglSupportedOverride;
    }
    return isWebGL2Available();
  }, [webglSupportedOverride]);

  const resolvedTheme: ResolvedTowerTheme = useMemo(
    () => resolveAgentTowerTheme(themePref, appTheme),
    [themePref, appTheme],
  );

  const viewModel = useMemo(
    () =>
      buildTowerViewModel({
        snapshot,
        ...(extraData ?? {}),
      }),
    [snapshot, extraData],
  );

  const basementOnline = Boolean(
    telemetryOnline || viewModel.basementEveryday.online,
  );

  const sceneViewModel = useMemo(
    () =>
      viewModel.basementEveryday.online === basementOnline
        ? viewModel
        : {
            ...viewModel,
            basementEveryday: {
              ...viewModel.basementEveryday,
              online: basementOnline,
            },
          },
    [viewModel, basementOnline],
  );

  const basementCardData = useMemo(
    () =>
      mergeBasementTelemetry(
        viewModel.basementEveryday,
        viewModel.basementEngineering,
        liveTelemetry,
      ),
    [viewModel.basementEveryday, viewModel.basementEngineering, liveTelemetry],
  );

  const plan = useMemo(
    () =>
      buildTowerSpatialPlan(
        viewModel.agents,
        viewModel.handoffEdges,
        scalePref,
      ),
    [viewModel.agents, viewModel.handoffEdges, scalePref],
  );

  // Tick quota countdown every second only while night_quota_wait is active
  useEffect(() => {
    if (!viewModel.isNightQuotaWait || !viewModel.quotaResetAt || !visible) {
      return undefined;
    }
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(id);
  }, [viewModel.isNightQuotaWait, viewModel.quotaResetAt, visible]);

  const quotaCountdown = useMemo(
    () => formatQuotaCountdown(viewModel.quotaResetAt, nowMs),
    [viewModel.quotaResetAt, nowMs],
  );

  // Stage controller lifecycle
  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<AgentTowerStageController | null>(null);
  const archSignatureRef = useRef<string>("");
  const structureSignatureRef = useRef<string>("");
  const structureResetPendingRef = useRef<string>("");

  const handleSceneSelect = useCallback(
    (next: TowerInteractiveSelection | null) => {
      setSelection(next);
    },
    [],
  );

  const handleStageResetView = useCallback(() => {
    setFocusFloorId(null);
  }, []);

  useEffect(() => {
    if (!webglAvailable || contextLost) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;

    let controller: AgentTowerStageController;
    try {
      controller = new AgentTowerStageController(container, {
        onSelect: handleSceneSelect,
        onBadgesChange: (nextBadges) => setBadges(nextBadges),
        onResetView: handleStageResetView,
        onContextLost: () => setContextLost(true),
      });
    } catch {
      setContextLost(true);
      return undefined;
    }
    stageRef.current = controller;
    archSignatureRef.current = "";
    structureSignatureRef.current = "";

    return () => {
      controller.dispose();
      stageRef.current = null;
      archSignatureRef.current = "";
      structureSignatureRef.current = "";
    };
  }, [webglAvailable, contextLost, handleSceneSelect, handleStageResetView]);

  // Structure signature drives camera re-framing; archSignature triggers full
  // static geometry rebuild ONLY when architectural layout, theme, or B1/night
  // lighting changes — NEVER on live agent status or monitor screen updates.
  const structureSignature = useMemo(() => {
    const floorIds = plan.floors.map((f) => f.id).join(",");
    return `${plan.scale}|${floorIds}`;
  }, [plan.scale, plan.floors]);

  const archSignature = useMemo(
    () =>
      `${structureSignature}|${resolvedTheme}|${viewModel.isNightQuotaWait}|${basementOnline}`,
    [
      structureSignature,
      resolvedTheme,
      viewModel.isNightQuotaWait,
      basementOnline,
    ],
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const rebuildArchitecture = archSignatureRef.current !== archSignature;
    const prevStructure = structureSignatureRef.current;
    const resetCamera = prevStructure !== structureSignature;
    archSignatureRef.current = archSignature;
    structureSignatureRef.current = structureSignature;
    if (prevStructure !== "" && resetCamera) {
      structureResetPendingRef.current = structureSignature;
      setFocusFloorId(null);
    }
    stage.updateScene({
      plan,
      viewModel: sceneViewModel,
      theme: resolvedTheme,
      reducedMotion,
      rebuildArchitecture,
      resetCamera,
    });
  }, [
    plan,
    sceneViewModel,
    resolvedTheme,
    reducedMotion,
    archSignature,
    structureSignature,
  ]);

  // Close active floating card on Escape when the approval drawer is not open
  useEffect(() => {
    if (!selection || selectedActorId) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        setSelection(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selection, selectedActorId]);

  useEffect(() => {
    const effectiveActorId =
      selection?.kind === "agent" ? selection.actorId : selectedActorId;
    stageRef.current?.setSelection(effectiveActorId);
  }, [selection, selectedActorId]);

  useEffect(() => {
    // Wait for structure-change panorama reset to flush focusFloorId -> null
    // instead of re-applying the stale pre-resize floor in the same commit.
    if (
      structureResetPendingRef.current === structureSignature &&
      focusFloorId !== null
    ) {
      return;
    }
    if (focusFloorId === null) {
      structureResetPendingRef.current = "";
    }
    // Clear focus floor if scale switch removed that floor (e.g., B1/RT -> Loft)
    if (focusFloorId && !plan.floorById.has(focusFloorId)) {
      setFocusFloorId(null);
      stageRef.current?.setFocusFloor(null);
      return;
    }
    stageRef.current?.setFocusFloor(focusFloorId);
  }, [focusFloorId, plan.floorById, structureSignature]);

  // Per-floor status dots for the right-side vintage elevator strip
  const floorStatusMap = useMemo(() => {
    const status = new Map<
      string,
      { needsYou: boolean; working: boolean; count: number }
    >();
    for (const floor of plan.floors) {
      status.set(floor.id, { needsYou: false, working: false, count: 0 });
    }
    for (const agent of viewModel.agents) {
      const placement = plan.placements.get(agent.actorId);
      if (!placement) continue;
      const entry = status.get(placement.activeFloorId);
      if (!entry) continue;
      entry.count += 1;
      if (agent.state === "needs_you") entry.needsYou = true;
      if (agent.state === "working" || agent.state === "look_around") {
        entry.working = true;
      }
    }
    return status;
  }, [plan.floors, plan.placements, viewModel.agents]);

  const agentById = useMemo(() => {
    const map = new Map<string, TowerAgentRecord>();
    for (const agent of viewModel.agents) {
      map.set(agent.actorId, agent);
    }
    return map;
  }, [viewModel.agents]);

  useEffect(() => {
    if (
      (selection?.kind === "agent" && !agentById.has(selection.actorId)) ||
      (selection?.kind === "basement" && !plan.floorById.has("B1"))
    ) {
      setSelection(null);
    }
  }, [selection, agentById, plan.floorById]);

  const activeAgentCard =
    selection?.kind === "agent"
      ? (agentById.get(selection.actorId) ?? null)
      : null;

  const shortStateLabel = useCallback(
    (state: StudioAgentState): string => {
      switch (state) {
        case "needs_you":
          return t(m.stateNeedsYou);
        case "working":
          return t(m.stateWorking);
        case "error":
          return t(m.stateError);
        case "waiting_quota":
          return t(m.stateWaitingQuota);
        case "look_around":
          return t(m.stateLookAround);
        case "done":
          return t(m.stateDone);
        case "idle":
          return t(m.stateIdle);
      }
    },
    [t],
  );

  const everydayActivityCopy = useCallback(
    (agent: TowerAgentRecord): string => {
      if (agent.everydayActivityLabel) return agent.everydayActivityLabel;
      switch (agent.state) {
        case "needs_you":
          return t(m.everydayStateNeedsYou);
        case "working":
          return t(m.everydayStateWorking);
        case "error":
          return t(m.everydayStateError);
        case "waiting_quota":
          return t(m.everydayStateWaitingQuota);
        case "look_around":
          return t(m.everydayStateLookAround);
        case "done":
          return t(m.everydayStateDone);
        case "idle":
          return t(m.everydayStateIdle);
      }
    },
    [t],
  );

  const handleScaleChange = (next: TowerScalePreference) => {
    setScalePref(next);
    writeAgentTowerScalePreference(next);
    setFocusFloorId(null);
  };

  const handleThemeChange = (next: ResolvedTowerTheme) => {
    setThemePref(next);
    writeAgentTowerThemePreference(next);
  };

  const handleMobileThemeCycle = () => {
    const order: readonly ResolvedTowerTheme[] = ["loft", "oak", "midnight"];
    const next = order[(order.indexOf(resolvedTheme) + 1) % order.length]!;
    handleThemeChange(next);
  };

  const activeThemeLabel =
    resolvedTheme === "midnight"
      ? t(m.themeMidnight)
      : resolvedTheme === "oak"
        ? t(m.themeOak)
        : t(m.themeLoft);

  const canvasBgHex = getTowerCanvasBgHex(
    resolvedTheme,
    viewModel.isNightQuotaWait,
  );

  const handleResetView = () => {
    setFocusFloorId(null);
    stageRef.current?.resetCamera(false);
  };

  // WebGL2 unavailable or context lost fallback
  if (!webglAvailable || contextLost) {
    return (
      <section
        aria-label={t(m.towerRegionAria)}
        className="flex flex-col items-start gap-3 rounded-2xl border border-border bg-app-surface p-6"
        data-testid="agent-tower-webgl-fallback"
      >
        <div className="flex items-center gap-2 text-app-ink">
          <Icon className="text-app-muted" icon={AlertCircleIcon} size={18} />
          <h2 className="text-sm font-semibold">{t(m.webglFallbackTitle)}</h2>
        </div>
        <p className="max-w-xl text-xs leading-5 text-app-muted">
          {t(m.webglFallbackBody)}
        </p>
        <Button onClick={onSwitchTo2d} size="compact" tone="primary">
          <span>{t(m.webglFallbackSwitch2d)}</span>
        </Button>
      </section>
    );
  }

  const topStatusText =
    viewModel.counts.needsYou > 0
      ? t(m.statusSummaryNeedsYou, {
          needsYou: viewModel.counts.needsYou,
          working: viewModel.counts.working,
        })
      : viewModel.counts.working > 0
        ? t(m.statusSummaryWorking, {
            working: viewModel.counts.working,
            total: viewModel.counts.total,
          })
        : t(m.statusAllQuiet, { total: viewModel.counts.total });

  // Order elevator strip top-to-bottom: RT -> NF..2F -> 1F -> B1
  const elevatorFloorsDesc = [...plan.floors].reverse();

  const hasFloatingOverlay = Boolean(
    activeAgentCard ||
    selection?.kind === "conference" ||
    selection?.kind === "basement" ||
    selectedActorId ||
    viewModel.isEmpty,
  );

  return (
    <section
      aria-label={t(m.towerRegionAria)}
      className="relative w-full overflow-hidden rounded-2xl border border-border shadow-sm"
      data-scale={plan.scale}
      data-testid="agent-tower-stage"
      data-theme-arch={resolvedTheme}
      style={{
        backgroundColor: canvasBgHex,
        height: "min(70vh, 640px)",
        minHeight: "460px",
      }}
    >
      {/* WebGL2 Canvas Mount */}
      <div className="absolute inset-0" ref={containerRef} />

      {/* Floor-Anchored Anti-Overlap Agent Name Badges */}
      <div
        aria-hidden={badges.length === 0}
        className="pointer-events-none absolute inset-0 z-10 overflow-hidden"
        data-testid="agent-tower-badges"
      >
        {badges.map((badge) => {
          if (!badge.visible) return null;
          const agent = agentById.get(badge.actorId);
          if (!agent) return null;
          const agentLabel = agent.displayName || t(m.cardDefaultRole);
          const isNeedsYou = agent.state === "needs_you";
          const isWorking = agent.state === "working";
          const isError = agent.state === "error";
          const isSelected =
            (selection?.kind === "agent" &&
              selection.actorId === agent.actorId) ||
            selectedActorId === agent.actorId;
          const compactPanoramaBadge =
            focusFloorId === null && !isNeedsYou && !isError && !isSelected;
          return (
            <button
              aria-label={`${agentLabel}, ${shortStateLabel(agent.state)}`}
              className={cn(
                "group pointer-events-auto absolute -translate-x-1/2 -translate-y-full inline-flex items-center gap-1.5 rounded-full border font-medium shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                compactPanoramaBadge
                  ? "px-2 py-0.5 text-[11px]"
                  : "px-2.5 py-0.5 text-xs",
                isNeedsYou
                  ? "border-(--app-status-warning-border) bg-app-surface text-(--app-status-warning-text) shadow-md"
                  : isSelected
                    ? "border-ring bg-app-surface text-app-ink shadow-md"
                    : "border-border bg-app-surface text-app-ink hover:bg-app-hover",
              )}
              data-actor-id={agent.actorId}
              data-state={agent.state}
              data-testid={`agent-tower-badge-${agent.actorId}`}
              key={agent.actorId}
              onClick={() =>
                setSelection({ kind: "agent", actorId: agent.actorId })
              }
              style={{ left: `${badge.x}px`, top: `${badge.y}px` }}
              type="button"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  isNeedsYou
                    ? "bg-sun-500"
                    : isWorking
                      ? "bg-app-status-success-text"
                      : isError
                        ? "bg-destructive"
                        : "bg-app-muted",
                )}
              />
              <span className="max-w-28 truncate">{agentLabel}</span>
              <span
                className={cn(
                  "text-app-muted",
                  compactPanoramaBadge
                    ? "hidden group-hover:inline group-focus-visible:inline"
                    : "hidden sm:inline",
                )}
              >
                · {shortStateLabel(agent.state)}
              </span>
            </button>
          );
        })}
      </div>

      {/* Top Floating HUD Bar (Ultra-Restrained Raycast x Orca) */}
      <div className="pointer-events-none absolute inset-x-3 top-3 z-20 flex flex-wrap items-start justify-between gap-2">
        {/* Left: Calm status pill + night quota wait countdown */}
        <div className="pointer-events-auto flex flex-wrap items-center gap-2">
          <div
            className="inline-flex items-center gap-2 rounded-full border border-border bg-app-surface px-3 py-1.5 text-xs font-medium text-app-ink shadow-sm"
            data-testid="agent-tower-status-pill"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-2 rounded-full",
                viewModel.counts.needsYou > 0
                  ? "bg-sun-500"
                  : viewModel.counts.working > 0
                    ? "bg-app-status-success-text"
                    : "bg-app-muted",
              )}
            />
            <span className="tabular-nums">{topStatusText}</span>
          </div>

          {viewModel.isNightQuotaWait ? (
            <div
              className="inline-flex items-center gap-1.5 rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-1.5 text-xs font-medium text-(--app-status-warning-text) shadow-sm tabular-nums"
              data-testid="agent-tower-night-quota-pill"
            >
              <Icon icon={SparklesIcon} size={13} />
              <span>
                {quotaCountdown
                  ? t(m.nightQuotaBanner, { countdown: quotaCountdown })
                  : t(m.nightQuotaBannerSoon)}
              </span>
            </div>
          ) : null}
        </div>

        {/* Right: Compact Scale + Theme + Reset controls */}
        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5">
          {/* Scale Selector: Auto / Loft / Tower */}
          <div
            aria-label={t(m.scaleGroupAria)}
            className="inline-flex items-center rounded-full border border-border bg-app-surface p-0.5 shadow-sm"
            data-testid="agent-tower-scale-switcher"
            role="group"
          >
            {(
              [
                ["auto", m.scaleAuto],
                ["loft", m.scaleLoft],
                ["tower", m.scaleTower],
              ] as const
            ).map(([value, msg]) => {
              const active = scalePref === value;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-app-ink text-app-canvas"
                      : "text-app-muted hover:text-app-ink",
                  )}
                  data-testid={`agent-tower-scale-${value}`}
                  key={value}
                  onClick={() => handleScaleChange(value)}
                  type="button"
                >
                  {t(msg)}
                </button>
              );
            })}
          </div>

          {/* Compact Mobile Architectural Theme Cycle Button (< sm) */}
          <button
            aria-label={t(m.themeCycleMobileAria, { theme: activeThemeLabel })}
            className="inline-flex h-8 items-center gap-1 rounded-full border border-border bg-app-surface px-2.5 text-xs font-medium text-app-ink shadow-sm transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden"
            data-testid="agent-tower-theme-mobile-cycle"
            onClick={handleMobileThemeCycle}
            type="button"
          >
            <Icon className="text-app-muted" icon={PaintBoardIcon} size={13} />
            <span className="max-w-20 truncate">{activeThemeLabel}</span>
          </button>

          {/* Architectural Theme Selector: Loft / Oak / Midnight (>= sm) */}
          <div
            aria-label={t(m.themeGroupAria)}
            className="hidden items-center rounded-full border border-border bg-app-surface p-0.5 shadow-sm sm:inline-flex"
            data-testid="agent-tower-theme-switcher"
            role="group"
          >
            {(
              [
                ["loft", m.themeLoft],
                ["oak", m.themeOak],
                ["midnight", m.themeMidnight],
              ] as const
            ).map(([value, msg]) => {
              const active = resolvedTheme === value;
              return (
                <button
                  aria-pressed={active}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    active
                      ? "bg-app-ink text-app-canvas"
                      : "text-app-muted hover:text-app-ink",
                  )}
                  data-testid={`agent-tower-theme-${value}`}
                  key={value}
                  onClick={() => handleThemeChange(value)}
                  type="button"
                >
                  {t(msg)}
                </button>
              );
            })}
          </div>

          {/* Reset Panorama Button (0) */}
          <button
            aria-label={t(m.resetCamera)}
            className="inline-flex size-8 items-center justify-center rounded-full border border-border bg-app-surface text-app-muted shadow-sm transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="agent-tower-reset-camera"
            data-voice-risk="confirm"
            onClick={handleResetView}
            title={t(m.resetCameraHint)}
            type="button"
          >
            <Icon icon={RefreshIcon} size={14} />
          </button>
        </div>
      </div>

      {/* Right-Side Vintage Elevator Floor Strip (scrollable for >= 9-floor tall towers) */}
      <nav
        aria-label={t(m.elevatorNavAria)}
        className="absolute right-3 top-1/2 z-20 flex max-h-[calc(100%-6rem)] -translate-y-1/2 flex-col items-center gap-1 overflow-y-auto rounded-2xl border border-border bg-app-surface p-1.5 shadow-sm"
        data-testid="agent-tower-elevator-strip"
      >
        <button
          aria-label={t(m.floorAllAria)}
          aria-pressed={focusFloorId === null}
          className={cn(
            "flex h-8 w-10 shrink-0 items-center justify-center rounded-xl text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            focusFloorId === null
              ? "bg-app-ink text-app-canvas"
              : "text-app-muted hover:bg-app-hover hover:text-app-ink",
          )}
          data-testid="agent-tower-floor-ALL"
          onClick={() => setFocusFloorId(null)}
          type="button"
        >
          {t(m.floorAll)}
        </button>

        <div
          aria-hidden="true"
          className="my-0.5 h-px w-6 shrink-0 bg-border"
        />

        {elevatorFloorsDesc.map((floor) => {
          const active = focusFloorId === floor.id;
          const st = floorStatusMap.get(floor.id);
          const displayLabel =
            floor.id === "RT"
              ? t(m.floorRooftop)
              : floor.id === "B1"
                ? t(m.floorBasement)
                : floor.label;
          return (
            <button
              aria-label={t(m.floorButtonAria, { label: displayLabel })}
              aria-pressed={active}
              className={cn(
                "relative flex h-8 w-10 shrink-0 items-center justify-center rounded-xl text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "bg-app-ink text-app-canvas"
                  : "text-app-ink hover:bg-app-hover",
              )}
              data-testid={`agent-tower-floor-${floor.id}`}
              key={floor.id}
              onClick={() => {
                setFocusFloorId((curr) =>
                  curr === floor.id ? null : floor.id,
                );
                if (floor.id === "B1") {
                  setSelection({ kind: "basement" });
                }
              }}
              type="button"
            >
              <span>{displayLabel}</span>
              {st?.needsYou ? (
                <span
                  aria-label={t(m.floorNeedsYouDotAria, {
                    label: displayLabel,
                  })}
                  className="absolute right-1 top-1 size-2 rounded-full bg-sun-500"
                />
              ) : st?.working ? (
                <span
                  aria-label={t(m.floorWorkingDotAria, { label: displayLabel })}
                  className="absolute right-1 top-1 size-2 rounded-full bg-app-status-success-text"
                />
              ) : null}
            </button>
          );
        })}
      </nav>

      {/* Bottom-Left Zone Shortcuts + Subtle Camera Hint */}
      <div className="pointer-events-none absolute bottom-3 left-3 z-20 flex flex-wrap items-center gap-2">
        <div className="pointer-events-auto flex items-center gap-1.5">
          <button
            aria-pressed={selection?.kind === "conference"}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-sm backdrop-blur-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selection?.kind === "conference"
                ? "border-transparent bg-app-ink text-app-canvas"
                : "border-border bg-app-surface text-app-ink hover:bg-app-hover",
            )}
            data-testid="agent-tower-zone-conference"
            onClick={() =>
              setSelection((curr) =>
                curr?.kind === "conference" ? null : { kind: "conference" },
              )
            }
            type="button"
          >
            <Icon icon={UserGroupIcon} size={13} />
            <span>{t(m.zoneConferenceShort)}</span>
            {viewModel.activeMeeting ? (
              <span className="size-1.5 rounded-full bg-app-status-success-text" />
            ) : null}
          </button>

          {plan.scale === "tower" ? (
            <button
              aria-pressed={selection?.kind === "basement"}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-sm backdrop-blur-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                selection?.kind === "basement"
                  ? "border-transparent bg-app-ink text-app-canvas"
                  : "border-border bg-app-surface text-app-ink hover:bg-app-hover",
              )}
              data-testid="agent-tower-zone-basement"
              onClick={() =>
                setSelection((curr) =>
                  curr?.kind === "basement" ? null : { kind: "basement" },
                )
              }
              type="button"
            >
              <Icon icon={isEverydayMode ? FlashIcon : CpuIcon} size={13} />
              <span>
                {isEverydayMode
                  ? t(m.zoneBasementEverydayShort)
                  : t(m.zoneBasementEngineeringShort)}
              </span>
            </button>
          ) : null}
        </div>

        {!hasFloatingOverlay ? (
          <span
            className="hidden rounded-full border border-border bg-app-surface px-2.5 py-1 text-xs text-app-muted lg:inline-block"
            data-testid="agent-tower-camera-hint"
          >
            {t(m.cameraHint)}
          </span>
        ) : null}
      </div>

      {/* Empty State Gentle Guidance Strip (Sample Loft Diorama remains visible) */}
      {viewModel.isEmpty && !selection ? (
        <div
          className="absolute bottom-12 left-3 right-20 z-20 flex max-h-[calc(100%-6rem)] max-w-sm flex-col gap-2 overflow-y-auto rounded-2xl border border-border bg-app-surface p-4 shadow-md sm:bottom-3 sm:left-auto sm:right-20"
          data-testid="agent-tower-empty-guidance"
        >
          <div className="flex items-center gap-2 text-app-ink">
            <Icon icon={Home01Icon} size={15} />
            <h2 className="text-sm font-semibold">{t(m.emptyGuidanceTitle)}</h2>
          </div>
          <p className="text-xs leading-5 text-app-muted">
            {t(m.emptyGuidanceBody)}
          </p>
          <div>
            <Link
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
              to={`/t/${encodeURIComponent(tenantId)}/rooms`}
            >
              <span>{t(m.emptyGuidanceCta)}</span>
              <Icon icon={ArrowRight01Icon} size={12} />
            </Link>
          </div>
        </div>
      ) : null}

      {/* Anchored Quick Command Card: Agent */}
      {activeAgentCard ? (
        <AgentQuickCommandCard
          agent={activeAgentCard}
          everydayActivity={everydayActivityCopy(activeAgentCard)}
          inMeeting={
            plan.placements.get(activeAgentCard.actorId)?.activeZone ===
            "conference"
          }
          isEverydayMode={isEverydayMode}
          onClose={() => setSelection(null)}
          onOpenApprovalDrawer={() => {
            onOpenApprovalDrawer(activeAgentCard.studioEntry);
          }}
          shortState={shortStateLabel(activeAgentCard.state)}
          tenantId={tenantId}
        />
      ) : null}

      {/* Anchored Card: 1F Conference Room */}
      {selection?.kind === "conference" ? (
        <ConferenceRoomCard
          meeting={viewModel.activeMeeting}
          onClose={() => setSelection(null)}
          tenantId={tenantId}
        />
      ) : null}

      {/* Anchored Card: B1 Energy / Compute Room */}
      {selection?.kind === "basement" ? (
        <BasementRoomCard
          engineering={basementCardData.engineering}
          everyday={basementCardData.everyday}
          isEverydayMode={isEverydayMode}
          onClose={() => setSelection(null)}
          tenantId={tenantId}
        />
      ) : null}
    </section>
  );
}

function AgentQuickCommandCard({
  agent,
  everydayActivity,
  inMeeting,
  isEverydayMode,
  onClose,
  onOpenApprovalDrawer,
  shortState,
  tenantId,
}: {
  readonly agent: TowerAgentRecord;
  readonly everydayActivity: string;
  readonly inMeeting: boolean;
  readonly isEverydayMode: boolean;
  readonly onClose: () => void;
  readonly onOpenApprovalDrawer: () => void;
  readonly shortState: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const chatRoomId = agent.roomId ?? agent.directRoomId;
  const chatHref = chatRoomId
    ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(chatRoomId)}/chat`
    : null;
  const agentName = agent.displayName || t(m.cardDefaultRole);
  const safeRole = isEverydayMode
    ? sanitizeEverydayActivity(agent.role)
    : agent.role;
  const roleLabel = agent.isAnotherMe
    ? t(m.cardAnotherMeRole)
    : safeRole || t(m.cardDefaultRole);
  const engineLabel =
    agent.engineVisual.id === "default"
      ? t(m.engineDefaultLabel)
      : agent.engineVisual.label;

  return (
    <aside
      aria-label={agentName}
      className="absolute bottom-12 left-3 right-3 z-30 max-h-[calc(100%-6rem)] overflow-y-auto rounded-2xl border border-border bg-app-surface p-4 shadow-lg sm:bottom-3 sm:left-auto sm:right-20 sm:w-80"
      data-testid="agent-tower-quick-card"
      data-voice-closable="true"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate text-sm font-semibold text-app-ink">
              {agentName}
            </h3>
            <StatusPill tone={stateBadgeTone(agent.state)}>
              {shortState}
            </StatusPill>
          </div>
          <p className="mt-0.5 truncate text-xs text-app-muted">{roleLabel}</p>
        </div>
        <button
          aria-label={t(m.cardClose)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      {/* Status Summary (Everyday stays 100% jargon-free; Engineering shows engine + context gauge) */}
      <p className="mt-2.5 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs leading-5 text-app-body">
        {isEverydayMode
          ? everydayActivity
          : (agent.activityLabel ?? everydayActivity)}
      </p>

      {inMeeting ? (
        <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-app-status-success-surface px-2.5 py-0.5 text-xs font-medium text-app-status-success-text">
          <Icon icon={UserGroupIcon} size={12} />
          <span>{t(m.cardInMeetingBadge)}</span>
        </div>
      ) : null}

      {!isEverydayMode ? (
        <div
          className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-app-muted"
          data-testid="agent-tower-engineering-meta"
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-app-ink">
            {agent.runtimeType ? (
              <RuntimeLogo size={14} type={agent.runtimeType} />
            ) : (
              <Icon icon={Layers01Icon} size={13} />
            )}
            <span>{t(m.cardEngineLabel, { engine: engineLabel })}</span>
          </span>
          {agent.contextOccupancyPct !== null ? (
            <span className="tabular-nums">
              {agent.contextWindowTokens
                ? t(m.cardContextUsageWithWindow, {
                    percent: Math.round(agent.contextOccupancyPct),
                    window: formatCompactTokens(agent.contextWindowTokens),
                  })
                : t(m.cardContextUsage, {
                    percent: Math.round(agent.contextOccupancyPct),
                  })}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* In-Place Actions */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {agent.state === "needs_you" ? (
          <Button
            data-testid="agent-tower-handle-now-cta"
            onClick={onOpenApprovalDrawer}
            size="compact"
            tone="primary"
          >
            <span>{t(m.cardHandleNow)}</span>
          </Button>
        ) : (
          <Button
            data-testid="agent-tower-inspect-cta"
            onClick={onOpenApprovalDrawer}
            size="compact"
            tone="secondary"
          >
            <span>{t(m.cardInspectDetails)}</span>
          </Button>
        )}

        {chatHref ? (
          <Link
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
            data-testid="agent-tower-open-chat-cta"
            to={chatHref}
          >
            <Icon icon={Message01Icon} size={13} />
            <span>{t(m.cardOpenChat)}</span>
          </Link>
        ) : null}
      </div>
    </aside>
  );
}

function ConferenceRoomCard({
  meeting,
  onClose,
  tenantId,
}: {
  readonly meeting: TowerMeetingGroup | null;
  readonly onClose: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const roomDisplayName = meeting?.roomName || t(m.conferenceCardDefaultRoom);
  return (
    <aside
      aria-label={t(m.conferenceCardTitle)}
      className="absolute bottom-12 left-3 right-3 z-30 max-h-[calc(100%-6rem)] overflow-y-auto rounded-2xl border border-border bg-app-surface p-4 shadow-lg sm:bottom-3 sm:left-auto sm:right-20 sm:w-80"
      data-testid="agent-tower-conference-card"
      data-voice-closable="true"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-app-ink">
            {t(m.conferenceCardTitle)}
          </h3>
          <p className="mt-0.5 truncate text-xs text-app-muted">
            {meeting
              ? t(m.conferenceCardActiveSubtitle, { room: roomDisplayName })
              : t(m.conferenceCardQuietSubtitle)}
          </p>
        </div>
        <button
          aria-label={t(m.cardClose)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      {meeting ? (
        <div className="mt-3 space-y-2.5">
          <p className="text-xs font-medium text-app-muted tabular-nums">
            {t(m.conferenceCardParticipants, {
              count: meeting.participantNames.length,
            })}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {meeting.participantNames.map((name, idx) => (
              <span
                className="rounded-full border border-border bg-app-surface-soft px-2.5 py-0.5 text-xs font-medium text-app-ink"
                key={meeting.participantIds[idx] ?? `${name}-${idx}`}
              >
                {name || t(m.cardDefaultRole)}
              </span>
            ))}
          </div>
          <Link
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-app-ink px-3 text-xs font-medium text-app-canvas transition-opacity hover:opacity-90"
            data-testid="agent-tower-conference-open-room"
            to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(meeting.roomId)}/chat`}
          >
            <span>{t(m.conferenceCardOpenGroup)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        </div>
      ) : (
        <p className="mt-2.5 text-xs leading-5 text-app-muted">
          {t(m.conferenceCardQuietBody)}
        </p>
      )}
    </aside>
  );
}

function BasementRoomCard({
  everyday,
  engineering,
  isEverydayMode,
  onClose,
  tenantId,
}: {
  readonly everyday: {
    readonly online: boolean;
    readonly loadedModelCount: number;
    readonly activeAutomationCount: number;
    readonly computerName: string | null;
  };
  readonly engineering: {
    readonly online: boolean;
    readonly computerId: string | null;
    readonly computerName: string | null;
    readonly chipName: string | null;
    readonly loadedModels: readonly string[];
    readonly activeSlots: number | null;
    readonly decodeTokS: number | null;
    readonly kvCacheUsedPct: number | null;
    readonly gpuUtilizationPct: number | null;
    readonly memoryUsedGb: number | null;
    readonly memoryTotalGb: number | null;
    readonly activeAutomationCount: number;
  };
  readonly isEverydayMode: boolean;
  readonly onClose: () => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const monitorHref = engineering.computerId
    ? `/t/${encodeURIComponent(tenantId)}/settings/system?computer=${encodeURIComponent(engineering.computerId)}`
    : `/t/${encodeURIComponent(tenantId)}/settings/system`;

  return (
    <aside
      aria-label={
        isEverydayMode
          ? t(m.basementEverydayTitle)
          : t(m.basementEngineeringTitle)
      }
      className="absolute bottom-12 left-3 right-3 z-30 max-h-[calc(100%-6rem)] overflow-y-auto rounded-2xl border border-border bg-app-surface p-4 shadow-lg sm:bottom-3 sm:left-auto sm:right-20 sm:w-80"
      data-mode={isEverydayMode ? "everyday" : "engineering"}
      data-testid="agent-tower-basement-card"
      data-voice-closable="true"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Icon
              className="shrink-0 text-app-muted"
              icon={isEverydayMode ? FlashIcon : CpuIcon}
              size={15}
            />
            <h3 className="truncate text-sm font-semibold text-app-ink">
              {isEverydayMode
                ? t(m.basementEverydayTitle)
                : t(m.basementEngineeringTitle)}
            </h3>
          </div>
          {engineering.computerName ? (
            <p className="mt-0.5 truncate text-xs text-app-muted">
              {engineering.computerName}
              {!isEverydayMode && engineering.chipName
                ? ` · ${engineering.chipName}`
                : ""}
            </p>
          ) : null}
        </div>
        <button
          aria-label={t(m.cardClose)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-app-surface-soft text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>

      {isEverydayMode ? (
        <div className="mt-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={everyday.online ? "success" : "neutral"}>
              {everyday.online
                ? t(m.basementEverydayOnline)
                : t(m.basementEverydayStandby)}
            </StatusPill>
          </div>
          <div className="space-y-1 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs text-app-body">
            <p className="font-medium tabular-nums">
              {t(m.basementEverydayAutomations, {
                count: everyday.activeAutomationCount,
              })}
            </p>
            {everyday.loadedModelCount > 0 ? (
              <p className="text-app-muted tabular-nums">
                {t(m.basementEverydayModels, {
                  count: everyday.loadedModelCount,
                })}
              </p>
            ) : null}
          </div>
          <p className="text-xs leading-5 text-app-muted">
            {t(m.basementEverydayBody)}
          </p>
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          {!engineering.online ? (
            <p className="text-xs text-app-muted">
              {t(m.basementEngineeringOffline)}
            </p>
          ) : null}
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-xl border border-border bg-app-surface-soft p-2.5">
              <p className="text-app-muted">
                {t(m.basementEngineeringActiveSlots)}
              </p>
              <p className="mt-0.5 font-semibold text-app-ink tabular-nums">
                {engineering.activeSlots ?? "—"}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-app-surface-soft p-2.5">
              <p className="text-app-muted">
                {t(m.basementEngineeringDecodeSpeed)}
              </p>
              <p className="mt-0.5 font-semibold text-app-ink tabular-nums">
                {engineering.decodeTokS !== null
                  ? `${engineering.decodeTokS.toFixed(1)} tok/s`
                  : "—"}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-app-surface-soft p-2.5">
              <p className="text-app-muted">
                {t(m.basementEngineeringKvCache)}
              </p>
              <p className="mt-0.5 font-semibold text-app-ink tabular-nums">
                {engineering.kvCacheUsedPct !== null
                  ? `${Math.round(engineering.kvCacheUsedPct)}%`
                  : "—"}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-app-surface-soft p-2.5">
              <p className="text-app-muted">
                {t(m.basementEngineeringGpuLoad)}
              </p>
              <p className="mt-0.5 font-semibold text-app-ink tabular-nums">
                {engineering.gpuUtilizationPct !== null
                  ? `${Math.round(engineering.gpuUtilizationPct)}%`
                  : "—"}
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-xs">
            <p className="text-app-muted">
              {t(m.basementEngineeringLoadedModels)}
            </p>
            <p className="mt-0.5 truncate font-medium text-app-ink">
              {engineering.loadedModels.length > 0
                ? engineering.loadedModels.join(", ")
                : t(m.basementEngineeringNoModels)}
            </p>
            {engineering.memoryUsedGb !== null &&
            engineering.memoryTotalGb !== null ? (
              <p className="mt-1 text-app-muted tabular-nums">
                {t(m.basementEngineeringMemory)}: {engineering.memoryUsedGb} /{" "}
                {engineering.memoryTotalGb} GB ·{" "}
                {t(m.basementEngineeringAutomations)}:{" "}
                {engineering.activeAutomationCount}
              </p>
            ) : null}
          </div>

          <Link
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-app-surface-soft px-3 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
            data-testid="agent-tower-open-system-monitor"
            to={monitorHref}
          >
            <span>{t(m.basementEngineeringOpenMonitor)}</span>
            <Icon icon={ArrowRight01Icon} size={12} />
          </Link>
        </div>
      )}
    </aside>
  );
}

export default AgentTowerView;
