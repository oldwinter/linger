import {
  Alert02Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Moon02Icon,
  Route01Icon,
  Search01Icon,
  Sun01Icon,
} from "@hugeicons/core-free-icons";
import {
  type CSSProperties,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";
import { AgentAvatarPortrait } from "@/features/rooms/members/agent-avatar-portrait";
import { useT } from "@/i18n/use-translation";

import {
  CINEMA_PALETTE,
  classifyHandoffSpotlight,
  computeLiveStageSlots,
  cycleHandoffLaneMode,
  type HandoffLaneMode,
  type HandoffSpotlightRole,
  rankStudioAgents,
  type StudioDeskSlot,
  type StudioLayoutVariant,
} from "./handoff-lanes";
import { liveStudioMessages as m } from "./live-studio.messages";
import { formatQuotaCountdown } from "./queries";
import {
  type HandoffActorAnchor,
  StudioHandoffOverlay,
} from "./studio-handoff-overlay";
import type {
  LiveStudioAgentEntry,
  LiveStudioHandoffEdge,
  StudioAgentState,
  StudioLighting,
} from "./types";

const STAGE_WIDTH = 1000;
const STAGE_HEIGHT = 560;
const CONFETTI_DOT_IDS = ["c1", "c2", "c3", "c4", "c5"] as const;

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
}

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
      className="live-studio-cinema-pill tabular-nums"
      data-testid="quota-wall-countdown"
      data-tone="warning"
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
    <span className="shrink-0 font-semibold tabular-nums">
      {t(m.quotaDeskReset, { countdown })}
    </span>
  );
}

function monitorGlowColor(state: StudioAgentState): string {
  switch (state) {
    case "working":
    case "look_around":
      return CINEMA_PALETTE.stateWorking;
    case "needs_you":
    case "waiting_quota":
      return CINEMA_PALETTE.stateNeedsYou;
    case "error":
      return CINEMA_PALETTE.stateError;
    case "done":
      return CINEMA_PALETTE.stateDone;
    case "idle":
      return CINEMA_PALETTE.stateIdle;
  }
}

/** 2.5D architectural room backdrop (panoramic windows, timber walls, wood planks, 3D desks, vacuum). */
function StudioArchitectureSvg({
  compacting,
  isNightQuota,
  layoutVariant,
  reducedMotion,
  seated,
  slots,
}: {
  readonly compacting: boolean;
  readonly isNightQuota: boolean;
  readonly layoutVariant: StudioLayoutVariant;
  readonly reducedMotion: boolean;
  readonly seated: readonly LiveStudioAgentEntry[];
  readonly slots: readonly StudioDeskSlot[];
}) {
  const svgId = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const isLoft = layoutVariant === "compact-loft";

  return (
    <svg
      aria-hidden="true"
      className="live-studio-stage-arch pointer-events-none absolute inset-0 h-full w-full"
      preserveAspectRatio="none"
      viewBox={`0 0 ${STAGE_WIDTH} ${STAGE_HEIGHT}`}
    >
      <defs>
        <linearGradient id={`${svgId}-wall`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={CINEMA_PALETTE.wallUpper} />
          <stop offset="100%" stopColor={CINEMA_PALETTE.wallLower} />
        </linearGradient>
        <linearGradient id={`${svgId}-floor`} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={CINEMA_PALETTE.woodFloorPlank} />
          <stop offset="100%" stopColor={CINEMA_PALETTE.woodFloor} />
        </linearGradient>
        <linearGradient id={`${svgId}-sky`} x1="0" x2="0" y1="0" y2="1">
          <stop
            offset="0%"
            stopColor={
              isNightQuota
                ? CINEMA_PALETTE.nightSkyTop
                : CINEMA_PALETTE.daySkyTop
            }
          />
          <stop
            offset="62%"
            stopColor={
              isNightQuota
                ? CINEMA_PALETTE.nightSkyMid
                : CINEMA_PALETTE.daySkyMid
            }
          />
          <stop
            offset="100%"
            stopColor={
              isNightQuota
                ? CINEMA_PALETTE.nightSkyHorizon
                : CINEMA_PALETTE.daySkyHorizon
            }
          />
        </linearGradient>
        <linearGradient id={`${svgId}-beam`} x1="0" x2="1" y1="0" y2="1">
          <stop offset="0%" stopColor={CINEMA_PALETTE.dawnBeam} />
          <stop offset="100%" stopColor="rgba(245, 184, 76, 0)" />
        </linearGradient>
        <radialGradient id={`${svgId}-lamp`} cx="50%" cy="40%" r="55%">
          <stop offset="0%" stopColor="rgba(245, 184, 76, 0.32)" />
          <stop offset="100%" stopColor="rgba(245, 184, 76, 0)" />
        </radialGradient>
      </defs>

      {/* Back timber wall + baseboard trim */}
      <rect
        fill={`url(#${svgId}-wall)`}
        height="162"
        width="1000"
        x="0"
        y="0"
      />
      <rect
        fill={CINEMA_PALETTE.wallTrim}
        height="8"
        width="1000"
        x="0"
        y="156"
      />

      {/* Panoramic twin windows (compact-loft) or wide studio window (open-studio) */}
      {isLoft ? (
        <>
          <g>
            <rect
              fill={`url(#${svgId}-sky)`}
              height="108"
              rx="6"
              stroke={CINEMA_PALETTE.windowFrame}
              strokeWidth="6"
              width="255"
              x="160"
              y="26"
            />
            <line
              stroke={CINEMA_PALETTE.windowFrame}
              strokeWidth="4"
              x1="288"
              x2="288"
              y1="26"
              y2="134"
            />
            <line
              stroke={CINEMA_PALETTE.windowFrame}
              strokeWidth="3"
              x1="160"
              x2="415"
              y1="82"
              y2="82"
            />
          </g>
          <g>
            <rect
              fill={`url(#${svgId}-sky)`}
              height="108"
              rx="6"
              stroke={CINEMA_PALETTE.windowFrame}
              strokeWidth="6"
              width="255"
              x="585"
              y="26"
            />
            <line
              stroke={CINEMA_PALETTE.windowFrame}
              strokeWidth="4"
              x1="712"
              x2="712"
              y1="26"
              y2="134"
            />
            <line
              stroke={CINEMA_PALETTE.windowFrame}
              strokeWidth="3"
              x1="585"
              x2="840"
              y1="82"
              y2="82"
            />
          </g>
        </>
      ) : (
        <g>
          <rect
            fill={`url(#${svgId}-sky)`}
            height="106"
            rx="6"
            stroke={CINEMA_PALETTE.windowFrame}
            strokeWidth="6"
            width="676"
            x="162"
            y="24"
          />
          {[330, 500, 670].map((mx) => (
            <line
              key={mx}
              stroke={CINEMA_PALETTE.windowFrame}
              strokeWidth="4"
              x1={mx}
              x2={mx}
              y1="24"
              y2="130"
            />
          ))}
          <line
            stroke={CINEMA_PALETTE.windowFrame}
            strokeWidth="3"
            x1="162"
            x2="838"
            y1="80"
            y2="80"
          />
        </g>
      )}

      {/* Night stars & crescent moon during quota cooldown */}
      {isNightQuota ? (
        <g>
          <circle cx="242" cy="54" fill="#F8F5EE" opacity="0.9" r="9" />
          <circle cx="246" cy="51" fill={CINEMA_PALETTE.nightSkyTop} r="8" />
          {[
            [196, 48],
            [314, 44],
            [368, 60],
            [452, 42],
            [624, 52],
            [742, 44],
            [794, 62],
          ].map(([sx, sy], idx) => (
            <circle
              className="live-studio-star"
              cx={sx}
              cy={sy}
              fill="#FFE5A3"
              key={`star-${idx}`}
              r={idx % 2 === 0 ? 1.8 : 1.2}
            />
          ))}
        </g>
      ) : null}

      {/* Diorama bookshelf (left) + potted plant (right) */}
      <g>
        <rect
          fill={CINEMA_PALETTE.bookshelfWood}
          height="104"
          rx="4"
          stroke={CINEMA_PALETTE.wallTrim}
          strokeWidth="2"
          width="86"
          x="36"
          y="54"
        />
        <rect fill="#5BB8FF" height="18" rx="1" width="9" x="46" y="66" />
        <rect fill="#F5B84C" height="16" rx="1" width="10" x="58" y="68" />
        <rect fill="#6EE08E" height="18" rx="1" width="8" x="71" y="66" />
        <rect fill="#FF7B6B" height="15" rx="1" width="11" x="82" y="69" />
        <line
          stroke={CINEMA_PALETTE.windowFrameHighlight}
          strokeWidth="2.5"
          x1="40"
          x2="118"
          y1="88"
          y2="88"
        />
        <rect fill="#C68B59" height="16" rx="1" width="12" x="48" y="102" />
        <rect fill="#9CA4B8" height="14" rx="1" width="14" x="63" y="104" />
        <line
          stroke={CINEMA_PALETTE.windowFrameHighlight}
          strokeWidth="2.5"
          x1="40"
          x2="118"
          y1="122"
          y2="122"
        />
      </g>
      <g>
        <rect
          fill={CINEMA_PALETTE.plantPot}
          height="32"
          rx="5"
          width="36"
          x="894"
          y="124"
        />
        <ellipse
          cx="902"
          cy="112"
          fill={CINEMA_PALETTE.plantLeaf}
          rx="16"
          ry="11"
          transform="rotate(-24 902 112)"
        />
        <ellipse
          cx="922"
          cy="110"
          fill={CINEMA_PALETTE.plantLeaf}
          rx="15"
          ry="10"
          transform="rotate(20 922 110)"
        />
        <ellipse cx="912" cy="98" fill="#5E8E67" rx="13" ry="15" />
      </g>

      {/* Wall studio clock */}
      <g transform="translate(500, 146)">
        <circle
          cx="0"
          cy="0"
          fill={CINEMA_PALETTE.cardBg}
          r="15"
          stroke={CINEMA_PALETTE.windowFrameHighlight}
          strokeWidth="2.5"
        />
        <line
          stroke={CINEMA_PALETTE.lampWarm}
          strokeLinecap="round"
          strokeWidth="2"
          x1="0"
          x2="0"
          y1="0"
          y2="-8"
        />
        <line
          stroke={CINEMA_PALETTE.textPrimary}
          strokeLinecap="round"
          strokeWidth="1.6"
          x1="0"
          x2="6"
          y1="0"
          y2="2"
        />
      </g>

      {/* 2.5D Warm Wood Floor + perspective plank seams */}
      <rect
        fill={`url(#${svgId}-floor)`}
        height="396"
        width="1000"
        x="0"
        y="164"
      />
      {[212, 268, 330, 398, 472, 536].map((fy) => (
        <line
          key={`row-${fy}`}
          opacity="0.55"
          stroke={CINEMA_PALETTE.woodFloorSeam}
          strokeWidth="1.2"
          x1="0"
          x2="1000"
          y1={fy}
          y2={fy}
        />
      ))}
      {[-120, 40, 200, 360, 500, 640, 800, 960, 1120].map((vx) => (
        <line
          key={`persp-${vx}`}
          opacity="0.28"
          stroke={CINEMA_PALETTE.woodFloorSeam}
          strokeWidth="1"
          x1={500 + (vx - 500) * 0.62}
          x2={vx}
          y1="164"
          y2="560"
        />
      ))}

      {/* Central warm aisle rug (patrol & robot vacuum lane) */}
      <rect
        fill={CINEMA_PALETTE.aisleRug}
        height="52"
        rx="14"
        stroke={CINEMA_PALETTE.aisleRugBorder}
        strokeWidth="1.5"
        width="740"
        x="130"
        y={isLoft ? 446 : 316}
      />

      {/* Daylight 32-deg volumetric golden sunbeam + drifting dust motes */}
      {!isNightQuota ? (
        <g>
          <polygon
            fill={`url(#${svgId}-beam)`}
            points="170,130 480,130 780,560 360,560"
          />
          {!reducedMotion
            ? [
                [340, 220],
                [460, 268],
                [538, 326],
                [418, 390],
                [612, 428],
              ].map(([dx, dy], idx) => (
                <circle
                  className="live-studio-dust-mote"
                  cx={dx}
                  cy={dy}
                  fill={CINEMA_PALETTE.dawnMote}
                  key={`mote-${idx}`}
                  r={idx % 2 === 0 ? 2 : 1.4}
                />
              ))
            : null}
        </g>
      ) : null}

      {/* 3D Extruded Warm-Wood Desks aligned under every seated Agent slot */}
      {slots.map((slot, index) => {
        const agent = seated[index];
        if (!agent) return null;
        const w = Math.round(188 * slot.depthScale);
        const h = Math.round(52 * slot.depthScale);
        const left = slot.x - w / 2;
        const top = slot.y + 20;
        const glow = monitorGlowColor(agent.state);
        const lampActive =
          isNightQuota ||
          agent.state === "working" ||
          agent.state === "needs_you" ||
          agent.state === "look_around";

        return (
          <g key={`desk-geom-${agent.actor_id}`}>
            {/* Floor shadow beneath desk */}
            <ellipse
              cx={slot.x}
              cy={top + h + 16}
              fill="rgba(0, 0, 0, 0.36)"
              rx={w * 0.54}
              ry={12}
            />
            {/* Desk lamp warm ambient pool */}
            {lampActive ? (
              <ellipse
                cx={slot.x}
                cy={slot.y + 24}
                fill={`url(#${svgId}-lamp)`}
                rx={w * 0.65}
                ry={54}
              />
            ) : null}
            {/* Desk legs */}
            <rect
              fill={CINEMA_PALETTE.deskLeg}
              height="24"
              width="8"
              x={left + 12}
              y={top + h - 4}
            />
            <rect
              fill={CINEMA_PALETTE.deskLeg}
              height="24"
              width="8"
              x={left + w - 20}
              y={top + h - 4}
            />
            {/* Desk top surface (trapezoidal 2.5D tabletop) */}
            <polygon
              fill={CINEMA_PALETTE.deskSurface}
              points={`${left + 12},${top} ${left + w - 12},${top} ${left + w},${top + h * 0.72} ${left},${top + h * 0.72}`}
              stroke={CINEMA_PALETTE.deskBevel}
              strokeWidth="1.5"
            />
            {/* Desk front extrusion */}
            <rect
              fill={CINEMA_PALETTE.deskExtrusion}
              height={Math.round(h * 0.34)}
              rx="2"
              width={w}
              x={left}
              y={top + h * 0.7}
            />
            {/* Miniature monitor on left corner of desk */}
            <rect
              fill={CINEMA_PALETTE.monitorBody}
              height="24"
              rx="3"
              stroke={CINEMA_PALETTE.monitorBezel}
              strokeWidth="1.5"
              width="34"
              x={left + 18}
              y={top - 16}
            />
            <rect
              fill={glow}
              height="16"
              opacity={agent.state === "idle" ? 0.28 : 0.78}
              rx="1.5"
              width="28"
              x={left + 21}
              y={top - 12}
            />
            {/* Miniature brass desk lamp on right corner */}
            <line
              stroke={CINEMA_PALETTE.deskBevel}
              strokeWidth="2"
              x1={left + w - 24}
              x2={left + w - 30}
              y1={top + 4}
              y2={top - 16}
            />
            <ellipse
              cx={left + w - 32}
              cy={top - 16}
              fill={
                lampActive ? CINEMA_PALETTE.lampWarm : CINEMA_PALETTE.deskBevel
              }
              rx="7"
              ry="4"
            />
          </g>
        );
      })}

      {/* Floor Robot Vacuum cruising central wood aisle when compacting */}
      {compacting && !reducedMotion ? (
        <g transform={`translate(280, ${isLoft ? 470 : 340})`}>
          <g className="live-studio-floor-vacuum">
            <ellipse cx="0" cy="7" fill="rgba(0,0,0,0.45)" rx="18" ry="6" />
            <ellipse
              cx="0"
              cy="2"
              fill="#2B3142"
              rx="16"
              ry="8"
              stroke="#5BB8FF"
              strokeWidth="1.5"
            />
            <circle cx="0" cy="0" fill="#5BB8FF" r="3" />
            {/* Tiny swept paper specks */}
            <rect
              fill="#F8F5EE"
              height="2.5"
              opacity="0.85"
              width="3"
              x="22"
              y="2"
            />
            <rect
              fill="#F5B84C"
              height="2"
              opacity="0.8"
              width="2.5"
              x="29"
              y="-1"
            />
          </g>
        </g>
      ) : null}
    </svg>
  );
}

/**
 * Live Studio 2.0 Warm Miniature Cinema Stage:
 * - Independent 2.5D diorama shell (Town Light & Town Dark consistent depth)
 * - Adaptive 1-3 Compact Loft / 4-6 Open Studio / >6 Top-6 + Overflow Roster
 * - Real 24 `/agent-avatars/*.webp` three-layer standees + 7-state comedy props
 * - Dual-layer Luminous Handoff Lanes, hover/focus spotlight (`Out -> / In <- / Both <->`),
 *   tri-state toggle, semantic `<button>` hotspots, `Esc` dismiss, and 390px roster strip
 */
export function StudioMicroOffice({
  agents,
  handoffEdges,
  lighting,
  onSelectAgent,
  quotaResetAt,
  redact = true,
  reducedMotion,
  selectedActorId,
  tenantId = "",
  visible,
}: StudioMicroOfficeProps) {
  const t = useT();
  const rosterRef = useRef<HTMLDivElement>(null);
  const [laneMode, setLaneMode] = useState<HandoffLaneMode>("smart");
  const [hoveredActorId, setHoveredActorId] = useState<string | null>(null);
  const [activeLaneIndex, setActiveLaneIndex] = useState<number | null>(null);

  const hasWaitingQuotaAgent = agents.some(
    (agent) => agent.state === "waiting_quota",
  );
  const effectiveLighting: StudioLighting =
    lighting === "night_quota_wait" || hasWaitingQuotaAgent
      ? "night_quota_wait"
      : "day";
  const isNightQuota = effectiveLighting === "night_quota_wait";

  const effectiveQuotaResetAt = useMemo(
    () => resolveEarliestQuotaReset(quotaResetAt, agents),
    [agents, quotaResetAt],
  );

  const { layoutVariant, overflow, seated } = useMemo(
    () => rankStudioAgents(agents),
    [agents],
  );

  const slots = useMemo(
    () => computeLiveStageSlots(seated.length),
    [seated.length],
  );

  const anchorsByActor = useMemo(() => {
    const map = new Map<string, HandoffActorAnchor>();
    seated.forEach((agent, index) => {
      const slot = slots[index];
      if (!slot) return;
      const key = resolveAgentAvatarKey({
        actorId: agent.actor_id,
        avatarKey: agent.avatar_key,
        name: agent.display_name,
      });
      const appearance = agentAvatarAppearance(key);
      map.set(agent.actor_id, {
        accentColor: appearance.color,
        displayName: agent.display_name,
        point: { x: slot.x, y: slot.y },
      });
    });
    return map;
  }, [seated, slots]);

  const visibleHandoffs = useMemo(
    () =>
      handoffEdges.filter(
        (edge) =>
          edge.from_actor_id !== edge.to_actor_id &&
          anchorsByActor.has(edge.from_actor_id) &&
          anchorsByActor.has(edge.to_actor_id),
      ),
    [anchorsByActor, handoffEdges],
  );

  const catchingActors = useMemo(() => {
    const set = new Set<string>();
    if (laneMode === "hidden" || reducedMotion) return set;
    for (const edge of visibleHandoffs) {
      if (edge.kind === "recent_handoff") {
        set.add(edge.to_actor_id);
      }
    }
    return set;
  }, [laneMode, reducedMotion, visibleHandoffs]);

  const spotlight = useMemo(
    () => classifyHandoffSpotlight(hoveredActorId, visibleHandoffs),
    [hoveredActorId, visibleHandoffs],
  );
  const spotlightActive = Boolean(
    hoveredActorId && visibleHandoffs.length > 0 && laneMode !== "hidden",
  );

  // Esc or clicking empty stage floor clears spotlight and closes any open Living Flight Pill.
  useEffect(() => {
    if (hoveredActorId === null && activeLaneIndex === null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHoveredActorId(null);
        setActiveLaneIndex(null);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest(
          ".live-studio-desk-hotspot, .live-studio-lane-midpoint-btn, .live-studio-flight-pill, .live-studio-lane-toggle, .live-studio-overflow-badge",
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

  const anyCompacting = agents.some((agent) => agent.compacting);

  return (
    <section
      aria-label={t(m.tabFloor)}
      className="live-studio-cinema-shell p-3.5 sm:p-5"
      data-layout-variant={layoutVariant}
      data-lighting={effectiveLighting}
      data-testid="live-studio-floor"
    >
      {/* Top frosted cinema bar: lighting mode, quota countdown, status pills, tri-state lane toggle */}
      <div className="live-studio-cinema-bar relative z-10 mb-3.5 flex flex-wrap items-center justify-between gap-2.5 rounded-xl px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className="live-studio-cinema-pill"
            data-tone={isNightQuota ? "warning" : "muted"}
          >
            <Icon icon={isNightQuota ? Moon02Icon : Sun01Icon} size={13} />
            <span>
              {isNightQuota
                ? t(m.lightingNightQuotaLabel)
                : t(m.lightingDayLabel)}
            </span>
          </span>

          {isNightQuota ? (
            <QuotaWallCountdownBadge
              resetAt={effectiveQuotaResetAt}
              visible={visible}
            />
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
          {counts.working > 0 ? (
            <span className="live-studio-cinema-pill" data-tone="info">
              {t(m.activeCountLabel, { count: counts.working })}
            </span>
          ) : null}
          {counts.lookAround > 0 ? (
            <span className="live-studio-cinema-pill" data-tone="info">
              {t(m.lookAroundCountLabel, { count: counts.lookAround })}
            </span>
          ) : null}
          {counts.needsYou > 0 ? (
            <span className="live-studio-cinema-pill" data-tone="warning">
              {t(m.needsYouCountLabel, { count: counts.needsYou })}
            </span>
          ) : null}
          {counts.error > 0 ? (
            <span className="live-studio-cinema-pill" data-tone="danger">
              {t(m.errorCountLabel, { count: counts.error })}
            </span>
          ) : null}
          {counts.done > 0 ? (
            <span className="live-studio-cinema-pill" data-tone="success">
              {t(m.doneCountLabel, { count: counts.done })}
            </span>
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
        </div>
      </div>

      {/* 2.5D Warm Miniature Cinema Stage */}
      <div
        className="live-studio-diorama-viewport"
        data-lane-mode={laneMode}
        data-layout-variant={layoutVariant}
        data-testid="studio-diorama-stage"
      >
        <StudioArchitectureSvg
          compacting={anyCompacting}
          isNightQuota={isNightQuota}
          layoutVariant={layoutVariant}
          reducedMotion={reducedMotion}
          seated={seated}
          slots={slots}
        />

        {/* Window-side overflow +N badge when >6 Agents exist */}
        {overflow.length > 0 ? (
          <button
            aria-label={t(m.studioOverflowAria, { count: overflow.length })}
            className="live-studio-overflow-badge"
            data-testid="studio-overflow-badge"
            onClick={(event) => {
              event.stopPropagation();
              rosterRef.current?.scrollIntoView({
                behavior: reducedMotion ? "auto" : "smooth",
                block: "nearest",
              });
            }}
            type="button"
          >
            <span>{t(m.studioOverflowBadge, { count: overflow.length })}</span>
          </button>
        ) : null}

        {/* Semantic <button> workstation hotspots over every 2.5D desk */}
        {seated.map((agent, index) => {
          const slot = slots[index];
          if (!slot) return null;

          const avatarKey = resolveAgentAvatarKey({
            actorId: agent.actor_id,
            avatarKey: agent.avatar_key,
            name: agent.display_name,
          });
          const appearance = agentAvatarAppearance(avatarKey);
          const label = stateLabel(agent.state, t);
          const isSelected = selectedActorId === agent.actor_id;
          const isFocused = hoveredActorId === agent.actor_id;
          const spotlightRole = spotlight.rolesByActor.get(agent.actor_id);
          const spotlightState = !spotlightActive
            ? "normal"
            : isFocused
              ? "active"
              : spotlightRole
                ? "connected"
                : "dimmed";
          const shouldAnimateAvatar =
            visible &&
            !reducedMotion &&
            (agent.state === "working" || agent.state === "look_around");
          const showMonitorSmoke =
            agent.state === "error" && agent.error_streak >= 3;
          const showConfetti = agent.state === "done" && !reducedMotion;

          const standeeStyle = {
            "--standee-glow": `${appearance.color}66`,
          } as CSSProperties;

          return (
            <button
              aria-label={t(m.deskCardAria, {
                name: agent.display_name,
                state: label,
              })}
              aria-pressed={isSelected}
              className="live-studio-desk-hotspot"
              data-actor-id={agent.actor_id}
              data-catching={
                catchingActors.has(agent.actor_id) ? "true" : "false"
              }
              data-compacting={agent.compacting ? "true" : "false"}
              data-motion-family={appearance.motion}
              data-selected={isSelected ? "true" : "false"}
              data-spotlight={spotlightState}
              data-state={agent.state}
              data-testid={`studio-desk-${agent.actor_id}`}
              data-voice-risk="confirm"
              key={agent.actor_id}
              onBlur={() => {
                if (hoveredActorId === agent.actor_id) {
                  setHoveredActorId(null);
                }
              }}
              onClick={(event) => {
                event.stopPropagation();
                onSelectAgent(agent);
              }}
              onFocus={() => setHoveredActorId(agent.actor_id)}
              onMouseEnter={() => setHoveredActorId(agent.actor_id)}
              onMouseLeave={() => {
                if (hoveredActorId === agent.actor_id) {
                  setHoveredActorId(null);
                }
              }}
              style={{
                left: `${(slot.x / STAGE_WIDTH) * 100}%`,
                top: `${(slot.y / STAGE_HEIGHT) * 100}%`,
              }}
              type="button"
            >
              {/* Top-right floating state/spotlight props (never covering eyes) */}
              <div className="mb-1 flex min-h-5 items-center justify-center gap-1">
                {spotlightActive && spotlightRole ? (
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
                    className="live-studio-sign-badge inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-semibold"
                    data-testid="needs-you-sign"
                  >
                    <Icon icon={Alert02Icon} size={11} />
                    <span>{t(m.needsYouSignLabel)}</span>
                  </span>
                ) : null}

                {agent.state === "done" ? (
                  <span
                    className="live-studio-cinema-pill py-0.5 text-2xs"
                    data-tone="success"
                  >
                    <Icon icon={CheckmarkCircle02Icon} size={11} />
                    <span>{t(m.doneCalmLabel)}</span>
                  </span>
                ) : null}

                {showMonitorSmoke && !reducedMotion ? (
                  <svg
                    aria-label={t(m.errorSmokeAria)}
                    className="h-7 w-10 shrink-0 overflow-visible"
                    data-testid="monitor-smoke"
                    role="img"
                    viewBox="0 0 40 28"
                  >
                    <circle
                      className="live-studio-smoke-puff"
                      cx="14"
                      cy="11"
                      fill="#FFB4A8"
                      r="4.2"
                    />
                    <circle
                      className="live-studio-smoke-puff"
                      cx="22"
                      cy="9"
                      fill="#FF7B6B"
                      r="4.6"
                    />
                    <circle
                      className="live-studio-smoke-puff"
                      cx="18"
                      cy="13"
                      fill="#F8F5EE"
                      r="3.2"
                    />
                    <rect
                      fill={CINEMA_PALETTE.monitorBody}
                      height="10"
                      rx="2"
                      stroke={CINEMA_PALETTE.stateError}
                      strokeWidth="1.6"
                      width="18"
                      x="11"
                      y="16"
                    />
                  </svg>
                ) : showMonitorSmoke && reducedMotion ? (
                  <span
                    className="live-studio-cinema-pill py-0.5 text-2xs"
                    data-testid="monitor-smoke-static-warning"
                    data-tone="danger"
                  >
                    <Icon icon={Alert02Icon} size={11} />
                    <span>
                      {t(m.errorStreakBadge, { count: agent.error_streak })}
                    </span>
                  </span>
                ) : null}
              </div>

              {/* Three-layer real `/agent-avatars/*.webp` standee medallion */}
              <div
                className={`live-studio-standee-wrap ${
                  agent.state === "look_around" && !reducedMotion
                    ? "live-studio-patrol-actor"
                    : ""
                }`}
                data-patrol={agent.state === "look_around" ? "true" : undefined}
              >
                <span
                  aria-hidden="true"
                  className="live-studio-standee-shadow"
                />
                <div
                  className="live-studio-standee-pedestal"
                  style={standeeStyle}
                >
                  <AgentAvatarPortrait
                    animate={shouldAnimateAvatar}
                    avatarKey={avatarKey}
                    cheer={agent.state === "done" && !reducedMotion ? 1 : 0}
                  />
                </div>

                {agent.state === "idle" ? (
                  <span
                    aria-hidden="true"
                    className="live-studio-cinema-pill pointer-events-none absolute -top-1 -right-2 px-1.5 py-0 text-2xs"
                    data-testid="idle-zz-badge"
                    data-tone="muted"
                  >
                    zZ
                  </span>
                ) : null}

                {agent.state === "working" ? (
                  <span
                    aria-hidden="true"
                    className="live-studio-working-cue live-studio-cinema-pill pointer-events-none absolute -top-1.5 -right-1.5 px-1.5 py-0 text-2xs font-bold"
                    data-testid="working-cue-pop"
                    data-tone="info"
                    key={`${agent.actor_id}-${agent.updated_at ?? "working"}`}
                  >
                    !
                  </span>
                ) : null}

                {agent.state === "look_around" ? (
                  <span
                    aria-hidden="true"
                    className="live-studio-cinema-pill pointer-events-none absolute -right-1.5 -bottom-0.5 p-1"
                    data-testid="look-around-badge"
                    data-tone="info"
                  >
                    <Icon icon={Search01Icon} size={11} />
                  </span>
                ) : null}

                {showConfetti ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-1/2 top-0"
                    data-testid="done-confetti"
                    key={`${agent.actor_id}-${agent.updated_at ?? "done"}`}
                  >
                    {CONFETTI_DOT_IDS.map((id) => (
                      <span className="live-studio-confetti-dot" key={id} />
                    ))}
                  </span>
                ) : null}
              </div>

              {/* Frosted dark nameplate tucked on desk apron */}
              <div className="live-studio-desk-plate mx-auto w-full text-left">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="live-studio-state-dot"
                    data-state={agent.state}
                  />
                  <span className="live-studio-desk-name min-w-0 flex-1 truncate">
                    {agent.display_name}
                  </span>
                </div>
                <div className="live-studio-desk-sub mt-0.5 flex min-w-0 items-center justify-between gap-1.5">
                  <span
                    className={`min-w-0 flex-1 truncate ${
                      agent.state === "error"
                        ? "text-(--app-status-danger-text)"
                        : ""
                    }`}
                  >
                    {agent.state === "needs_you"
                      ? agent.activity_label || t(m.needsYouClickHint)
                      : agent.activity_label ||
                        (agent.state === "idle"
                          ? agent.role || t(m.deskIdleNoRole)
                          : label)}
                  </span>
                  {agent.state === "waiting_quota" ? (
                    <QuotaDeskCountdownLabel
                      resetAt={agent.quota_reset_at}
                      visible={visible}
                    />
                  ) : null}
                </div>
                {agent.state === "working" ? (
                  <div className="live-studio-working-bar mt-1.5">
                    <div className="live-studio-working-bar-fill" />
                  </div>
                ) : null}
                {agent.compacting ? (
                  reducedMotion ? (
                    <div
                      className="mt-1 inline-flex items-center gap-1 text-2xs"
                      data-testid="compacting-static-pill"
                    >
                      <span>{t(m.compactingBadge)}</span>
                    </div>
                  ) : (
                    <div
                      aria-label={t(m.robotVacuumAria)}
                      className="mt-1 flex items-center gap-1 text-2xs"
                      data-testid="robot-vacuum"
                      role="img"
                    >
                      <span className="truncate">{t(m.compactingBadge)}</span>
                    </div>
                  )
                ) : null}
              </div>
            </button>
          );
        })}

        {/* Dual-layer Luminous Handoff Lanes rendered ABOVE workstations */}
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
          tenantId={tenantId}
          visible={visible}
        />
      </div>

      {/* Compact accessible workstation roster strip (all Agents, narrow-screen & drawer safe) */}
      <div
        aria-label={t(m.studioRosterAria)}
        className="live-studio-roster-strip mt-3 flex flex-wrap items-center gap-2 rounded-xl px-3 py-2.5"
        data-testid="studio-roster-strip"
        ref={rosterRef}
      >
        {agents.map((agent) => {
          const isSelected = selectedActorId === agent.actor_id;
          const spotlightRole = spotlight.rolesByActor.get(agent.actor_id);
          const spotlightState = !spotlightActive
            ? "normal"
            : hoveredActorId === agent.actor_id
              ? "active"
              : spotlightRole
                ? "connected"
                : "dimmed";
          return (
            <button
              aria-pressed={isSelected}
              className="live-studio-roster-chip"
              data-selected={isSelected ? "true" : "false"}
              data-spotlight={spotlightState}
              data-state={agent.state}
              data-testid={`studio-roster-${agent.actor_id}`}
              key={`roster-${agent.actor_id}`}
              onClick={() => onSelectAgent(agent)}
              onMouseEnter={() => setHoveredActorId(agent.actor_id)}
              onMouseLeave={() => {
                if (hoveredActorId === agent.actor_id) {
                  setHoveredActorId(null);
                }
              }}
              type="button"
            >
              <span
                className="live-studio-state-dot"
                data-state={agent.state}
              />
              <span className="max-w-28 truncate text-xs font-semibold">
                {agent.display_name}
              </span>
              <span className="text-2xs live-studio-flight-pill-sub">
                {stateLabel(agent.state, t)}
              </span>
              {spotlightActive && spotlightRole ? (
                <span
                  className="live-studio-role-badge"
                  data-role={spotlightRole}
                >
                  {roleBadgeText(spotlightRole, t)}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </section>
  );
}
