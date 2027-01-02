import {
  Alert02Icon,
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Moon02Icon,
  Route01Icon,
  Search01Icon,
  Sun01Icon,
  VolumeHighIcon,
  VolumeOffIcon,
} from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { formatCompactTokens } from "@/components/ui/telemetry-viz";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";
import { AgentAvatarPortrait } from "@/features/rooms/members/agent-avatar-portrait";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import {
  classifyHandoffSpotlight,
  computeGridFallbackPoint,
  cycleHandoffLaneMode,
  type HandoffLaneMode,
  type HandoffSpotlightRole,
} from "./handoff-lanes";
import { liveStudioMessages as m } from "./live-studio.messages";
import { formatQuotaCountdown } from "./queries";
import {
  type HandoffActorAnchor,
  StudioHandoffOverlay,
} from "./studio-handoff-overlay";
import { WhipCrackOverlay, WhipIcon } from "./studio-whip-icon";
import type { StudioWhipController, WhipDeskEffect } from "./studio-whip-nudge";
import type {
  LiveStudioAgentEntry,
  LiveStudioHandoffEdge,
  StudioAgentState,
  StudioLighting,
} from "./types";

const CONFETTI_DOT_IDS = ["c1", "c2", "c3", "c4", "c5"] as const;
const FALLBACK_STAGE_WIDTH = 1000;
const FALLBACK_ROW_HEIGHT = 152;

export interface StudioMicroOfficeProps {
  readonly agents: readonly LiveStudioAgentEntry[];
  readonly handoffEdges: readonly LiveStudioHandoffEdge[];
  readonly lighting: StudioLighting;
  readonly onSelectAgent: (agent: LiveStudioAgentEntry) => void;
  readonly quotaResetAt?: string | null;
  readonly redact?: boolean;
  readonly reducedMotion: boolean;
  readonly selectedActorId?: string;
  readonly tenantId?: string;
  readonly visible: boolean;
  readonly whip?: StudioWhipController;
}

interface MeasuredCardRect {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

interface MeasuredStageGeometry {
  readonly height: number;
  readonly rects: ReadonlyMap<string, MeasuredCardRect>;
  readonly width: number;
}

type SpotlightCardState = "active" | "connected" | "dimmed" | "normal";

function stateLabel(
  state: StudioAgentState,
  t: ReturnType<typeof useT>,
): string {
  switch (state) {
    case "idle":
      return t(m.stateIdle);
    case "working":
      return t(m.stateWorking);
    case "look_around":
      return t(m.stateLookAround);
    case "needs_you":
      return t(m.stateNeedsYou);
    case "error":
      return t(m.stateError);
    case "waiting_quota":
      return t(m.stateWaitingQuota);
    case "done":
      return t(m.stateDone);
    default:
      return t(m.stateUnknown);
  }
}

function statePillTone(
  state: StudioAgentState,
): "danger" | "info" | "neutral" | "success" | "warning" {
  switch (state) {
    case "working":
    case "look_around":
      return "info";
    case "needs_you":
    case "waiting_quota":
      return "warning";
    case "error":
      return "danger";
    case "done":
      return "success";
    case "idle":
    default:
      return "neutral";
  }
}

function laneModeLabel(
  mode: HandoffLaneMode,
  t: ReturnType<typeof useT>,
): string {
  switch (mode) {
    case "smart":
      return t(m.laneModeSmart);
    case "xray":
      return t(m.laneModeXray);
    case "hidden":
      return t(m.laneModeHidden);
    default:
      return String(mode ?? "");
  }
}

/** Color-blind-safe role badge: pairs localized word with explicit direction arrow. */
function roleBadgeText(
  role: HandoffSpotlightRole,
  t: ReturnType<typeof useT>,
): string {
  switch (role) {
    case "out":
      return `${t(m.handoffRoleOut)} →`;
    case "in":
      return `${t(m.handoffRoleIn)} ←`;
    case "both":
      return `${t(m.handoffRoleBoth)} ⇄`;
    default:
      return String(role ?? "");
  }
}

function resolveEarliestQuotaReset(
  studioQuotaResetAt: string | null | undefined,
  agents: readonly LiveStudioAgentEntry[],
): string | null {
  const candidates: string[] = [];
  if (studioQuotaResetAt) candidates.push(studioQuotaResetAt);
  for (const agent of agents) {
    if (agent.quota_reset_at) candidates.push(agent.quota_reset_at);
  }
  let earliest: string | null = null;
  let earliestMs = Number.POSITIVE_INFINITY;
  for (const value of candidates) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed < earliestMs) {
      earliestMs = parsed;
      earliest = value;
    }
  }
  return earliest;
}

function useQuotaCountdownNow(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return nowMs;
}

function QuotaWallCountdownBadge({
  resetAt,
  visible,
}: {
  readonly resetAt: string | null;
  readonly visible: boolean;
}) {
  const t = useT();
  const nowMs = useQuotaCountdownNow(visible && Boolean(resetAt));
  const countdown = formatQuotaCountdown(resetAt, nowMs);
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-app-surface-soft px-2.5 py-0.5 text-xs font-medium text-app-ink tabular-nums"
      data-testid="quota-wall-countdown"
    >
      <Icon icon={Clock01Icon} size={12} />
      <span>
        {countdown
          ? t(m.quotaCountdownLabel, { countdown })
          : t(m.quotaReadySoon)}
      </span>
    </span>
  );
}

function QuotaDeskCountdownLabel({
  resetAt,
  visible,
}: {
  readonly resetAt: string | null | undefined;
  readonly visible: boolean;
}) {
  const t = useT();
  const nowMs = useQuotaCountdownNow(visible && Boolean(resetAt));
  const countdown = formatQuotaCountdown(resetAt, nowMs);
  if (!countdown) return null;
  return (
    <span className="shrink-0 font-medium text-app-warning tabular-nums">
      {t(m.quotaDeskReset, { countdown })}
    </span>
  );
}

function sameMeasuredGeometry(
  prev: MeasuredStageGeometry | null,
  next: MeasuredStageGeometry,
): boolean {
  if (!prev) return false;
  if (
    Math.round(prev.width) !== Math.round(next.width) ||
    Math.round(prev.height) !== Math.round(next.height) ||
    prev.rects.size !== next.rects.size
  ) {
    return false;
  }
  for (const [actorId, rect] of next.rects) {
    const prevRect = prev.rects.get(actorId);
    if (
      !prevRect ||
      Math.round(prevRect.left) !== Math.round(rect.left) ||
      Math.round(prevRect.top) !== Math.round(rect.top) ||
      Math.round(prevRect.width) !== Math.round(rect.width) ||
      Math.round(prevRect.height) !== Math.round(rect.height)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Native Town Light / Town Dark full-roster micro-office card stage with:
 * - Uncapped responsive workstation cards for all Agents (all 7 states & 24 animated avatars)
 * - Tri-state interactive handoff lane overlay (`smart` / `xray` / `hidden`),
 *   hover/focus causal spotlight (`Out →` / `In ←` / `Both ⇄`), Living Flight Pill, and Esc dismiss
 */
export type StudioLocalTimeOfDay = "day" | "evening" | "night";

/** Resolves the local clock lighting label so late-night users do not see Daylight studio at 2 AM. */
export function resolveStudioLocalTimeOfDay(
  now: Date = new Date(),
): StudioLocalTimeOfDay {
  const hour = now.getHours();
  if (hour >= 6 && hour < 18) return "day";
  if (hour >= 18 && hour < 22) return "evening";
  return "night";
}

export function StudioMicroOffice({
  agents: rawAgents,
  handoffEdges: rawHandoffEdges,
  lighting,
  onSelectAgent,
  quotaResetAt,
  redact = true,
  reducedMotion,
  selectedActorId,
  tenantId = "",
  visible,
  whip,
}: StudioMicroOfficeProps) {
  const t = useT();
  const gridStageRef = useRef<HTMLDivElement>(null);
  const cardNodesRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [laneMode, setLaneMode] = useState<HandoffLaneMode>("smart");
  const [hoveredActorId, setHoveredActorId] = useState<string | null>(null);
  const [activeLaneIndex, setActiveLaneIndex] = useState<number | null>(null);
  const [measuredStage, setMeasuredStage] =
    useState<MeasuredStageGeometry | null>(null);

  const agents = useMemo(
    () =>
      Array.isArray(rawAgents)
        ? rawAgents.filter(
            (agent): agent is NonNullable<typeof agent> =>
              Boolean(agent) && typeof agent === "object",
          )
        : [],
    [rawAgents],
  );
  const handoffEdges = useMemo(
    () =>
      Array.isArray(rawHandoffEdges)
        ? rawHandoffEdges.filter(
            (edge): edge is NonNullable<typeof edge> =>
              Boolean(edge) && typeof edge === "object",
          )
        : [],
    [rawHandoffEdges],
  );

  const hasWaitingQuotaAgent = agents.some(
    (agent) => agent.state === "waiting_quota",
  );
  const effectiveLighting: StudioLighting =
    lighting === "night_quota_wait" || hasWaitingQuotaAgent
      ? "night_quota_wait"
      : "day";
  const isNightQuota = effectiveLighting === "night_quota_wait";
  const localTimeOfDay = resolveStudioLocalTimeOfDay();
  const lightingLabel = isNightQuota
    ? t(m.lightingNightQuotaLabel)
    : localTimeOfDay === "evening"
      ? t(m.lightingEveningLabel)
      : localTimeOfDay === "night"
        ? t(m.lightingNightLabel)
        : t(m.lightingDayLabel);
  const showMoonIcon = isNightQuota || localTimeOfDay === "night";

  const effectiveQuotaResetAt = useMemo(
    () => resolveEarliestQuotaReset(quotaResetAt, agents),
    [agents, quotaResetAt],
  );

  const actorIds = useMemo(
    () => new Set(agents.map((agent) => agent.actor_id)),
    [agents],
  );

  const visibleHandoffs = useMemo(
    () =>
      handoffEdges.filter(
        (edge) =>
          edge.from_actor_id !== edge.to_actor_id &&
          actorIds.has(edge.from_actor_id) &&
          actorIds.has(edge.to_actor_id),
      ),
    [actorIds, handoffEdges],
  );

  const registerCardNode = useCallback(
    (actorId: string, node: HTMLButtonElement | null) => {
      if (node) {
        cardNodesRef.current.set(actorId, node);
      } else {
        cardNodesRef.current.delete(actorId);
      }
    },
    [],
  );

  const measureCardAnchors = useCallback(() => {
    const container = gridStageRef.current;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    if (containerRect.width <= 0 || containerRect.height <= 0) {
      setMeasuredStage((prev) => (prev === null ? prev : null));
      return;
    }

    const nextRects = new Map<string, MeasuredCardRect>();
    for (const [actorId, node] of cardNodesRef.current) {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;
      nextRects.set(actorId, {
        height: rect.height,
        left: rect.left - containerRect.left,
        top: rect.top - containerRect.top,
        width: rect.width,
      });
    }

    const nextGeometry: MeasuredStageGeometry = {
      height: containerRect.height,
      rects: nextRects,
      width: containerRect.width,
    };
    setMeasuredStage((prev) =>
      sameMeasuredGeometry(prev, nextGeometry) ? prev : nextGeometry,
    );
  }, []);

  const cardLayoutSignature = useMemo(() => {
    let sig = selectedActorId ? "1:" : "0:";
    for (let i = 0; i < agents.length; i++) {
      sig += agents[i]!.actor_id + "\0";
    }
    return sig;
  }, [agents, selectedActorId]);

  useEffect(() => {
    measureCardAnchors();
    const container = gridStageRef.current;
    if (!container) return;

    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        measureCardAnchors();
      });
    };

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(scheduleMeasure);
      observer.observe(container);
      for (const node of cardNodesRef.current.values()) {
        observer.observe(node);
      }
    }
    window.addEventListener("resize", scheduleMeasure);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
    };
  }, [cardLayoutSignature, measureCardAnchors]);

  const fallbackCols = selectedActorId ? 2 : 3;
  const fallbackRows = Math.max(
    1,
    Math.ceil(Math.max(1, agents.length) / fallbackCols),
  );
  const stageWidth = measuredStage?.width ?? FALLBACK_STAGE_WIDTH;
  const stageHeight =
    measuredStage?.height ?? Math.max(240, fallbackRows * FALLBACK_ROW_HEIGHT);

  const anchorsByActor = useMemo(() => {
    const map = new Map<string, HandoffActorAnchor>();
    agents.forEach((agent, index) => {
      const key = resolveAgentAvatarKey({
        actorId: agent.actor_id,
        avatarKey: agent.avatar_key,
        name: agent.display_name,
      });
      const appearance = agentAvatarAppearance(key);
      const measuredRect = measuredStage?.rects.get(agent.actor_id);
      const point = measuredRect
        ? {
            x: measuredRect.left + measuredRect.width * 0.5,
            y: measuredRect.top + measuredRect.height * 0.5,
          }
        : computeGridFallbackPoint(
            index,
            agents.length,
            fallbackCols,
            stageWidth,
            stageHeight,
          );
      map.set(agent.actor_id, {
        accentColor: appearance.color,
        bounds: measuredRect,
        displayName: agent.display_name,
        point,
      });
    });
    return map;
  }, [agents, fallbackCols, measuredStage, stageHeight, stageWidth]);

  const spotlight = useMemo(
    () => classifyHandoffSpotlight(hoveredActorId, visibleHandoffs),
    [hoveredActorId, visibleHandoffs],
  );
  const spotlightActive = Boolean(
    hoveredActorId &&
    spotlight.connectedEdgeIndices.size > 0 &&
    laneMode !== "hidden",
  );

  // Esc or clicking empty studio floor clears spotlight and closes any open Living Flight Pill.
  useEffect(() => {
    if (hoveredActorId === null && activeLaneIndex === null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event)) return;
      if (event.key === "Escape" && !event.defaultPrevented) {
        setHoveredActorId(null);
        setActiveLaneIndex(null);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest(
          ".live-studio-desk, .live-studio-desk-whip-btn, .live-studio-handoff-hit, .live-studio-lane-midpoint-btn, .live-studio-flight-pill, .live-studio-lane-toggle",
        )
      ) {
        return;
      }
      setHoveredActorId(null);
      setActiveLaneIndex(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [activeLaneIndex, hoveredActorId]);

  const counts = useMemo(() => {
    let working = 0;
    let lookAround = 0;
    let needsYou = 0;
    let error = 0;
    let done = 0;
    for (const agent of agents) {
      if (agent.state === "working") working += 1;
      else if (agent.state === "look_around") lookAround += 1;
      else if (agent.state === "needs_you") needsYou += 1;
      else if (agent.state === "error") error += 1;
      else if (agent.state === "done") done += 1;
    }
    return { done, error, lookAround, needsYou, working };
  }, [agents]);

  return (
    <section
      aria-label={t(m.tabFloor)}
      className="live-studio-floor"
      data-lane-mode={laneMode}
      data-lighting={effectiveLighting}
      data-testid="live-studio-floor"
      data-whip-mode={whip?.whipMode ? "true" : "false"}
    >
      {/* Top studio bar: lighting mode, quota countdown, active status pills, handoff lane toggle, and Supervisor Whip */}
      <div
        className="relative z-10 mb-14 flex flex-wrap items-center justify-between gap-3 rounded-t-xl border-b border-border bg-app-surface px-5 py-3"
        data-testid="live-studio-top-bar"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium ${
              isNightQuota
                ? "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
                : "border-border bg-app-surface-soft text-app-muted"
            }`}
          >
            <Icon icon={showMoonIcon ? Moon02Icon : Sun01Icon} size={13} />
            <span>{lightingLabel}</span>
          </span>

          {isNightQuota ? (
            <QuotaWallCountdownBadge
              resetAt={effectiveQuotaResetAt}
              visible={visible}
            />
          ) : null}

          {whip?.whipMode ? (
            <span
              className="live-studio-whip-mode-hint"
              data-testid="studio-whip-mode-hint"
            >
              {t(m.whipModeHint)}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-app-muted tabular-nums">
          {counts.working > 0 ||
          counts.lookAround > 0 ||
          counts.needsYou > 0 ||
          counts.error > 0 ||
          counts.done > 0 ? (
            <div
              className="inline-flex max-w-full flex-wrap items-center gap-x-2.5 gap-y-1 rounded-lg border border-border bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-ink"
              data-testid="live-studio-status-summary"
            >
              {counts.working > 0 ? (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-app-info"
                  />
                  <span>
                    {t(m.activeCountLabel, { count: counts.working })}
                  </span>
                </span>
              ) : null}
              {counts.lookAround > 0 ? (
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-app-info/70"
                  />
                  <span>
                    {t(m.lookAroundCountLabel, { count: counts.lookAround })}
                  </span>
                </span>
              ) : null}
              {counts.needsYou > 0 ? (
                <span className="inline-flex items-center gap-1.5 text-(--app-status-warning-text)">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-app-warning"
                  />
                  <span>
                    {t(m.needsYouCountLabel, { count: counts.needsYou })}
                  </span>
                </span>
              ) : null}
              {counts.error > 0 ? (
                <span className="inline-flex items-center gap-1.5 text-(--app-status-danger-text)">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-app-danger"
                  />
                  <span>{t(m.errorCountLabel, { count: counts.error })}</span>
                </span>
              ) : null}
              {counts.done > 0 ? (
                <span className="inline-flex items-center gap-1.5 text-(--app-status-success-text)">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full bg-app-success"
                  />
                  <span>{t(m.doneCountLabel, { count: counts.done })}</span>
                </span>
              ) : null}
            </div>
          ) : null}

          {visibleHandoffs.length > 0 ? (
            <button
              aria-label={t(m.laneToggleAria, {
                count: visibleHandoffs.length,
                mode: laneModeLabel(laneMode, t),
              })}
              className="live-studio-lane-toggle"
              data-lane-mode={laneMode}
              data-testid="handoff-lane-mode-toggle"
              onClick={() => {
                setActiveLaneIndex(null);
                setLaneMode((prev) => cycleHandoffLaneMode(prev));
              }}
              type="button"
            >
              <Icon icon={Route01Icon} size={13} />
              <span>
                {t(m.handoffArcCountLabel, { count: visibleHandoffs.length })} ·{" "}
                {laneModeLabel(laneMode, t)}
              </span>
            </button>
          ) : null}

          {whip ? (
            <div className="inline-flex items-center gap-1.5">
              <button
                aria-label={t(
                  whip.whipMode ? m.whipModePutDownAria : m.whipModePickUpAria,
                )}
                aria-pressed={whip.whipMode}
                className="live-studio-whip-toggle"
                data-active={whip.whipMode ? "true" : "false"}
                data-testid="studio-whip-mode-toggle"
                data-voice-risk="never"
                onClick={whip.toggleWhipMode}
                type="button"
              >
                <WhipIcon size={15} />
                <span>
                  {t(whip.whipMode ? m.whipModePutDown : m.whipModePickUp)}
                </span>
              </button>

              <button
                aria-label={t(
                  whip.soundEnabled ? m.whipSoundOnAria : m.whipSoundOffAria,
                )}
                aria-pressed={whip.soundEnabled}
                className="live-studio-whip-sound-btn"
                data-testid="studio-whip-sound-toggle"
                data-voice-risk="never"
                onClick={whip.toggleSound}
                title={t(
                  whip.soundEnabled ? m.whipSoundOnAria : m.whipSoundOffAria,
                )}
                type="button"
              >
                <Icon
                  icon={whip.soundEnabled ? VolumeHighIcon : VolumeOffIcon}
                  size={15}
                />
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {/* Full-roster responsive workstation card grid + native-themed interactive handoff overlay */}
      <div className="relative px-5 pb-5" ref={gridStageRef}>
        <div
          className={`relative z-10 grid grid-cols-1 gap-3.5 sm:grid-cols-2 ${
            selectedActorId ? "2xl:grid-cols-3" : "lg:grid-cols-3"
          }`}
          data-testid="studio-desk-grid"
        >
          {agents.map((agent) => {
            const isFocused = hoveredActorId === agent.actor_id;
            const spotlightRole = spotlightActive
              ? spotlight.rolesByActor.get(agent.actor_id)
              : undefined;
            const spotlightState: SpotlightCardState = !spotlightActive
              ? "normal"
              : isFocused
                ? "active"
                : spotlightRole
                  ? "connected"
                  : "dimmed";

            return (
              <StudioAgentDeskCard
                agent={agent}
                cardRef={(node) => registerCardNode(agent.actor_id, node)}
                key={agent.actor_id}
                onSelect={onSelectAgent}
                onSpotlightEnter={() => setHoveredActorId(agent.actor_id)}
                onSpotlightLeave={() =>
                  setHoveredActorId((cur) =>
                    cur === agent.actor_id ? null : cur,
                  )
                }
                onWhip={whip?.whipAgent}
                reducedMotion={reducedMotion}
                selected={selectedActorId === agent.actor_id}
                spotlightRole={spotlightRole}
                spotlightState={spotlightState}
                visible={visible}
                whipEffect={whip?.effectsByActor[agent.actor_id]}
                whipMode={Boolean(whip?.whipMode)}
                whipNowMs={whip?.nowMs ?? 0}
              />
            );
          })}
        </div>

        <StudioHandoffOverlay
          activeLaneIndex={activeLaneIndex}
          anchorsByActor={anchorsByActor}
          connectedEdgeIndices={spotlight.connectedEdgeIndices}
          edges={visibleHandoffs}
          laneMode={laneMode}
          onActiveLaneChange={setActiveLaneIndex}
          redact={redact}
          reducedMotion={reducedMotion}
          spotlightActive={spotlightActive}
          stageHeight={stageHeight}
          stageWidth={stageWidth}
          tenantId={tenantId}
          visible={visible}
        />
      </div>
    </section>
  );
}

interface StudioAgentDeskCardProps {
  readonly agent: LiveStudioAgentEntry;
  readonly cardRef: (node: HTMLButtonElement | null) => void;
  readonly onSelect: (agent: LiveStudioAgentEntry) => void;
  readonly onSpotlightEnter: () => void;
  readonly onSpotlightLeave: () => void;
  readonly onWhip?: (agent: LiveStudioAgentEntry) => void;
  readonly reducedMotion: boolean;
  readonly selected: boolean;
  readonly spotlightRole?: HandoffSpotlightRole;
  readonly spotlightState: SpotlightCardState;
  readonly visible: boolean;
  readonly whipEffect?: WhipDeskEffect;
  readonly whipMode: boolean;
  readonly whipNowMs: number;
}

function StudioAgentDeskCard({
  agent,
  cardRef,
  onSelect,
  onSpotlightEnter,
  onSpotlightLeave,
  onWhip,
  reducedMotion,
  selected,
  spotlightRole,
  spotlightState,
  visible,
  whipEffect,
  whipMode,
  whipNowMs,
}: StudioAgentDeskCardProps) {
  const t = useT();
  const avatarKey = resolveAgentAvatarKey({
    actorId: agent.actor_id,
    avatarKey: agent.avatar_key,
    name: agent.display_name,
  });
  const appearance = agentAvatarAppearance(avatarKey);
  const label = stateLabel(agent.state, t);
  const isOverdrive = Boolean(
    whipEffect && whipEffect.overdriveUntil > whipNowMs,
  );
  const cooldownSec =
    whipEffect && whipEffect.cooldownUntil > whipNowMs
      ? Math.ceil((whipEffect.cooldownUntil - whipNowMs) / 1000)
      : 0;
  const impactActive = Boolean(whipEffect?.impactActive);
  const comboCount = whipEffect?.comboCount ?? 0;
  const hasQuickWhip = Boolean(!whipMode && onWhip);

  const shouldAnimateAvatar =
    visible &&
    !reducedMotion &&
    (agent.state === "working" || agent.state === "look_around" || isOverdrive);
  const showMonitorSmoke = agent.state === "error" && agent.error_streak >= 3;
  const showConfetti = agent.state === "done" && !reducedMotion;
  const showDeskContextArc =
    (agent.state === "working" || agent.compacting) &&
    agent.context_occupancy_pct != null &&
    Number.isFinite(agent.context_occupancy_pct);
  const deskOccupancyPct = showDeskContextArc
    ? Math.max(0, Math.min(100, agent.context_occupancy_pct!))
    : null;
  const deskOccupancyStroke =
    deskOccupancyPct == null
      ? undefined
      : deskOccupancyPct >= 85
        ? "var(--telemetry-bad)"
        : deskOccupancyPct >= 65
          ? "var(--telemetry-warn)"
          : "hsl(var(--town-muted-foreground) / 0.6)";
  const deskArcRadius = 26;
  const deskArcCircumference = 2 * Math.PI * deskArcRadius;
  const deskArcDashOffset =
    deskOccupancyPct != null
      ? deskArcCircumference * (1 - deskOccupancyPct / 100)
      : deskArcCircumference;
  const deskArcLabel =
    deskOccupancyPct != null
      ? agent.context_window
        ? t(m.deskContextOccupancyWithWindowAria, {
            percent: String(Math.round(deskOccupancyPct)),
            window: formatCompactTokens(agent.context_window),
          })
        : t(m.deskContextOccupancyAria, {
            percent: String(Math.round(deskOccupancyPct)),
          })
      : undefined;

  const hoverTitle =
    agent.state === "idle"
      ? agent.role
        ? t(m.deskIdleHover, { role: agent.role })
        : t(m.deskIdleNoRole)
      : (agent.activity_label ?? label);

  return (
    <div
      className="live-studio-desk-wrap group/desk relative min-w-0"
      data-whip-active={
        impactActive || Boolean(whipEffect?.bubbleText) ? "true" : "false"
      }
      onMouseEnter={onSpotlightEnter}
      onMouseLeave={onSpotlightLeave}
    >
      <button
        aria-label={
          whipMode
            ? t(m.whipDeskCardWhipAria, {
                name: agent.display_name,
                state: label,
              })
            : t(m.deskCardAria, { name: agent.display_name, state: label })
        }
        aria-pressed={whipMode ? undefined : selected}
        className={`live-studio-desk group flex h-full min-w-0 w-full cursor-pointer flex-col gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          hasQuickWhip && agent.state !== "idle" ? "px-4 pt-4 pb-12" : "p-4"
        } ${selected ? "ring-2 ring-ring" : ""}`}
        data-actor-id={agent.actor_id}
        data-compacting={agent.compacting ? "true" : "false"}
        data-has-quick-whip={hasQuickWhip ? "true" : "false"}
        data-motion-family={appearance.motion}
        data-overdrive={isOverdrive ? "true" : "false"}
        data-selected={selected ? "true" : "false"}
        data-spotlight={spotlightState}
        data-state={agent.state}
        data-testid={`studio-desk-${agent.actor_id}`}
        data-voice-risk={whipMode ? "never" : "confirm"}
        data-whipped={impactActive ? "true" : "false"}
        onBlur={(event) => {
          if (
            !event.currentTarget.parentElement?.contains(event.relatedTarget)
          ) {
            onSpotlightLeave();
          }
        }}
        onClick={() => (whipMode && onWhip ? onWhip(agent) : onSelect(agent))}
        onFocus={onSpotlightEnter}
        onMouseEnter={onSpotlightEnter}
        ref={cardRef}
        title={hoverTitle}
        type="button"
      >
        <div className="flex min-w-0 items-start justify-between gap-3">
          {/* Character workstation avatar zone */}
          <div
            className={`relative flex min-w-0 flex-1 items-center gap-3 ${
              agent.state === "look_around" && !reducedMotion
                ? "live-studio-patrol-actor"
                : ""
            }`}
            data-patrol={agent.state === "look_around" ? "true" : undefined}
          >
            <div className="relative size-12 shrink-0">
              {deskOccupancyPct != null && deskOccupancyStroke ? (
                <svg
                  aria-label={deskArcLabel}
                  className="pointer-events-none absolute -inset-1 size-14 -rotate-90 overflow-visible"
                  data-occupancy-pct={String(Math.round(deskOccupancyPct))}
                  data-testid={`studio-desk-context-arc-${agent.actor_id}`}
                  role="img"
                  viewBox="0 0 56 56"
                >
                  <title>{deskArcLabel}</title>
                  <circle
                    cx={28}
                    cy={28}
                    fill="none"
                    r={deskArcRadius}
                    stroke="var(--telemetry-track)"
                    strokeWidth={2}
                  />
                  <circle
                    cx={28}
                    cy={28}
                    fill="none"
                    r={deskArcRadius}
                    stroke={deskOccupancyStroke}
                    strokeDasharray={deskArcCircumference}
                    strokeDashoffset={deskArcDashOffset}
                    strokeLinecap="round"
                    strokeWidth={2}
                  />
                </svg>
              ) : null}
              <AgentAvatarPortrait
                animate={shouldAnimateAvatar}
                avatarKey={avatarKey}
                cheer={
                  (agent.state === "done" && !reducedMotion ? 1 : 0) +
                  (whipEffect?.crackSeq ?? 0)
                }
              />

              {/* Idle static zZ glyph */}
              {agent.state === "idle" ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -top-1.5 -right-1.5 rounded-full border border-border bg-app-surface px-1 text-2xs font-medium text-app-muted"
                  data-testid="idle-zz-badge"
                >
                  zZ
                </span>
              ) : null}

              {/* Single non-looping "!" visual pop on entering working */}
              {agent.state === "working" ? (
                <span
                  aria-hidden="true"
                  className="live-studio-working-cue pointer-events-none absolute -top-2 -right-1.5 inline-flex size-4 items-center justify-center rounded-full bg-app-info text-2xs font-bold text-primary-foreground"
                  data-testid="working-cue-pop"
                  key={`${agent.actor_id}-${agent.updated_at ?? "working"}`}
                >
                  !
                </span>
              ) : null}

              {/* Look Around detective magnifying glass badge */}
              {agent.state === "look_around" ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -right-1.5 -bottom-1.5 inline-flex size-5 items-center justify-center rounded-full border border-border bg-app-surface text-app-info shadow-sm"
                  data-testid="look-around-badge"
                >
                  <Icon icon={Search01Icon} size={11} />
                </span>
              ) : null}

              {/* Restrained 1.4s done confetti burst */}
              {showConfetti ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-1/2 top-0"
                  data-testid="done-confetti"
                >
                  {CONFETTI_DOT_IDS.map((dotId) => (
                    <span className="live-studio-confetti-dot" key={dotId} />
                  ))}
                </span>
              ) : null}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-app-ink">
                  {agent.display_name}
                </span>
                {deskOccupancyPct != null && deskOccupancyPct >= 65 ? (
                  <span
                    className="shrink-0 font-mono text-[10.5px] font-medium tabular-nums"
                    data-testid={`studio-desk-context-pct-${agent.actor_id}`}
                    style={{ color: deskOccupancyStroke }}
                  >
                    {Math.round(deskOccupancyPct)}%
                  </span>
                ) : null}
              </div>
              {agent.role ? (
                <p className="truncate text-xs text-app-muted">{agent.role}</p>
              ) : null}
            </div>
          </div>

          {/* Right status badge / sign / spotlight direction role badge */}
          <div className="flex shrink-0 flex-col items-end gap-1">
            {spotlightRole ? (
              <span
                className="live-studio-role-badge"
                data-role={spotlightRole}
                data-testid={`spotlight-role-${agent.actor_id}`}
              >
                {roleBadgeText(spotlightRole, t)}
              </span>
            ) : null}

            {agent.state === "needs_you" ? (
              <span
                className="live-studio-sign-badge inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-semibold shadow-sm"
                data-testid="needs-you-sign"
              >
                <Icon icon={Alert02Icon} size={12} />
                <span>{t(m.needsYouSignLabel)}</span>
              </span>
            ) : (
              <StatusPill tone={statePillTone(agent.state)}>
                <span className="inline-flex items-center gap-1">
                  {agent.state === "done" ? (
                    <Icon icon={CheckmarkCircle02Icon} size={11} />
                  ) : null}
                  {agent.state === "waiting_quota" ? (
                    <Icon icon={Moon02Icon} size={11} />
                  ) : null}
                  <span>{label}</span>
                </span>
              </StatusPill>
            )}

            {agent.state === "error" && agent.error_streak > 0 ? (
              <span className="text-2xs font-medium text-(--app-status-danger-text) tabular-nums">
                {t(m.errorStreakBadge, { count: agent.error_streak })}
              </span>
            ) : null}
          </div>
        </div>

        {/* State-specific workstation strip */}
        {agent.state === "working" ? (
          <div className="space-y-1.5">
            {agent.activity_label ? (
              <p className="truncate text-xs text-app-body">
                {agent.activity_label}
              </p>
            ) : null}
            <div className="live-studio-working-bar" aria-hidden="true">
              <div className="live-studio-working-bar-fill" />
            </div>
          </div>
        ) : null}

        {agent.state === "look_around" ? (
          <p className="truncate text-xs text-app-muted">
            {agent.activity_label || t(m.lookAroundPatrolLabel)}
          </p>
        ) : null}

        {agent.state === "needs_you" ? (
          <div className="flex min-w-0 flex-col">
            {agent.activity_label ? (
              <p className="line-clamp-2 text-xs leading-relaxed text-app-body">
                {agent.activity_label}
              </p>
            ) : null}
            <div
              className={`flex items-center gap-1 text-xs font-medium text-app-ink ${
                agent.activity_label ? "mt-1.5" : ""
              }`}
            >
              <span>{t(m.needsYouClickHint)}</span>
              <Icon
                aria-hidden="true"
                className="shrink-0 text-app-muted transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none"
                icon={ArrowRight01Icon}
                size={13}
              />
            </div>
          </div>
        ) : null}

        {agent.state === "waiting_quota" ? (
          <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-app-muted tabular-nums">
            <span className="min-w-0 flex-1 truncate">
              {agent.activity_label || t(m.lightingNightQuotaLabel)}
            </span>
            <QuotaDeskCountdownLabel
              resetAt={agent.quota_reset_at}
              visible={visible}
            />
          </div>
        ) : null}

        {agent.state === "error" ? (
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 flex-1 truncate text-xs text-(--app-status-danger-text)">
              {agent.activity_label || t(m.stateError)}
            </p>
            {showMonitorSmoke && !reducedMotion ? (
              <svg
                aria-label={t(m.errorSmokeAria)}
                className="h-7 w-9 shrink-0 overflow-visible"
                data-testid="monitor-smoke"
                role="img"
                viewBox="0 0 36 28"
              >
                <circle
                  className="live-studio-smoke-puff"
                  cx="14"
                  cy="11"
                  r="3"
                />
                <circle
                  className="live-studio-smoke-puff"
                  cx="20"
                  cy="9"
                  r="3.5"
                />
                <circle
                  className="live-studio-smoke-puff"
                  cx="17"
                  cy="12"
                  r="2.5"
                />
                <rect
                  className="fill-app-surface-soft stroke-app-danger"
                  height="10"
                  rx="2"
                  strokeWidth="1.2"
                  width="16"
                  x="10"
                  y="15"
                />
                <line
                  className="stroke-app-muted"
                  strokeWidth="1.2"
                  x1="14"
                  x2="22"
                  y1="27"
                  y2="27"
                />
              </svg>
            ) : showMonitorSmoke && reducedMotion ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-1.5 py-0.5 text-2xs font-medium text-(--app-status-danger-text)"
                data-testid="monitor-smoke-static-warning"
              >
                <Icon icon={Alert02Icon} size={11} />
                <span>
                  {t(m.errorStreakBadge, { count: agent.error_streak })}
                </span>
              </span>
            ) : null}
          </div>
        ) : null}

        {agent.state === "done" ? (
          <p className="truncate text-xs text-app-success">
            {agent.activity_label || t(m.doneCalmLabel)}
          </p>
        ) : null}

        {agent.state === "idle" ? (
          <p className="truncate text-xs text-app-muted">
            {agent.activity_label || t(m.deskIdleNoRole)}
          </p>
        ) : null}

        {/* Overdrive turbo strip & real nudge feedback */}
        {isOverdrive || whipEffect?.deliveryBadge || cooldownSec > 0 ? (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5 text-2xs tabular-nums">
              {isOverdrive ? (
                <span
                  className="live-studio-overdrive-badge"
                  data-testid="studio-overdrive-badge"
                >
                  <span>
                    {comboCount > 1
                      ? t(m.whipOverdriveComboBadge, { count: comboCount })
                      : t(m.whipOverdriveBadge)}
                  </span>
                </span>
              ) : null}

              {whipEffect?.deliveryBadge ? (
                <span
                  className="rounded-full border border-border bg-app-surface-soft px-2 py-0.5 font-medium text-app-body"
                  data-testid="studio-whip-delivery-badge"
                >
                  {whipEffect.deliveryBadge}
                </span>
              ) : null}

              {cooldownSec > 0 ? (
                <span className="text-app-muted">
                  {t(m.whipCooldownTag, { seconds: cooldownSec })}
                </span>
              ) : null}
            </div>

            {isOverdrive && agent.state !== "working" ? (
              <div aria-hidden="true" className="live-studio-working-bar">
                <div className="live-studio-working-bar-fill" />
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Context compaction robot vacuum easter egg */}
        {agent.compacting ? (
          reducedMotion ? (
            <div
              className="inline-flex items-center gap-1.5 self-start rounded-full border border-border bg-app-surface-soft px-2.5 py-0.5 text-2xs font-medium text-app-muted"
              data-testid="compacting-static-pill"
            >
              <span>{t(m.compactingBadge)}</span>
            </div>
          ) : (
            <div
              aria-label={t(m.robotVacuumAria)}
              className="live-studio-vacuum-track flex items-center justify-between px-2.5"
              data-testid="robot-vacuum"
              role="img"
            >
              <svg
                aria-hidden="true"
                className="live-studio-vacuum-bot h-4 w-5 text-app-ink"
                viewBox="0 0 24 18"
              >
                <ellipse cx="12" cy="11" fill="currentColor" rx="9" ry="5" />
                <circle className="fill-app-info" cx="12" cy="9" r="2" />
              </svg>
              <span className="ml-auto text-2xs font-medium text-app-muted">
                {t(m.compactingBadge)}
              </span>
            </div>
          )
        ) : null}
      </button>

      {/* Floating comic speech bubble on whipped card */}
      {whipEffect?.bubbleText ? (
        <div
          className="live-studio-whip-bubble"
          data-testid={`studio-whip-bubble-${agent.actor_id}`}
          data-tone={whipEffect.bubbleTone}
          role="status"
        >
          {whipEffect.bubbleText}
        </div>
      ) : null}

      {/* Sweeping SVG lash + impact spark + crack stamp overlay */}
      {impactActive && whipEffect ? (
        <WhipCrackOverlay
          crackLabel={t(m.whipCrackStamp)}
          crackSeq={whipEffect.crackSeq}
          reducedMotion={reducedMotion}
        />
      ) : null}

      {/* Normal-mode sibling quick-whip hover/focus/touch button (never nested inside desk button) */}
      {hasQuickWhip && onWhip ? (
        <button
          aria-label={
            cooldownSec > 0
              ? t(m.whipDeskQuickCooldownAria, {
                  name: agent.display_name,
                  seconds: cooldownSec,
                })
              : t(m.whipDeskQuickAria, { name: agent.display_name })
          }
          className="live-studio-desk-whip-btn absolute right-2.5 bottom-1.5 z-20 opacity-0 group-hover/desk:opacity-100 group-focus-within/desk:opacity-100 focus-visible:opacity-100"
          data-testid={`studio-desk-whip-${agent.actor_id}`}
          data-voice-risk="never"
          onBlur={(event) => {
            if (
              !event.currentTarget.parentElement?.contains(event.relatedTarget)
            ) {
              onSpotlightLeave();
            }
          }}
          onClick={() => onWhip(agent)}
          onFocus={onSpotlightEnter}
          type="button"
        >
          <WhipIcon size={13} />
          <span>
            {cooldownSec > 0 ? `${cooldownSec}s` : t(m.whipDeskQuickLabel)}
          </span>
        </button>
      ) : null}
    </div>
  );
}
