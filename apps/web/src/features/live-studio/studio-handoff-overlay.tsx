import { useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router";

import { useT } from "@/i18n/use-translation";

import {
  brightenCinemaAccent,
  CINEMA_PALETTE,
  computeHandoffHeat,
  computeHandoffLaneGeometry,
  evalQuadBezier,
  evalQuadBezierTangentRad,
  formatHandoffRelativeTime,
  formatPrivacySafeHandoffLabel,
  type HandoffLaneGeometry,
  type HandoffLaneMode,
  type HandoffPoint,
} from "./handoff-lanes";
import { liveStudioMessages as m } from "./live-studio.messages";
import type { LiveStudioHandoffEdge } from "./types";

const STAGE_WIDTH = 1000;
const STAGE_HEIGHT = 560;
const MAX_RENDERED_LANES = 10;

export interface HandoffActorAnchor {
  readonly accentColor: string;
  readonly displayName: string;
  readonly point: HandoffPoint;
}

export interface StudioHandoffOverlayProps {
  readonly activeLaneIndex: number | null;
  readonly anchorsByActor: ReadonlyMap<string, HandoffActorAnchor>;
  readonly connectedEdgeIndices: ReadonlySet<number>;
  readonly edges: readonly LiveStudioHandoffEdge[];
  readonly laneMode: HandoffLaneMode;
  readonly onActiveLaneChange: (index: number | null) => void;
  readonly onFocusActorChange?: (actorId: string | null) => void;
  readonly redact: boolean;
  readonly reducedMotion: boolean;
  readonly spotlightActive: boolean;
  readonly tenantId: string;
  readonly visible: boolean;
}

interface ResolvedLane {
  readonly edge: LiveStudioHandoffEdge;
  readonly edgeIndex: number;
  readonly fromAccent: string;
  readonly fromName: string;
  readonly geo: HandoffLaneGeometry;
  readonly heat: number;
  readonly toAccent: string;
  readonly toName: string;
}

function clampPercent(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function truncateMicroLabel(text: string, maxChars = 10): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

/**
 * Dual-layer 2.5D Luminous Handoff Lanes overlay rendered ABOVE workstations:
 * - Warm wood floor shadow arc (`rgba(0,0,0,0.34)`) + dual-actor aerial gradient glow
 * - Automatic symmetric normal-split twin arches for bidirectional pairs
 * - Tangent-aligned origami paper plane + stardust trail + landing ripple + heat decay
 * - Accessible native `<button>` midpoint hit-targets (>= 36x36px), edge-clamped
 *   X-Ray micro-tags, and dark frosted Living Flight Pill with Room navigation
 */
export function StudioHandoffOverlay({
  activeLaneIndex,
  anchorsByActor,
  connectedEdgeIndices,
  edges,
  laneMode,
  onActiveLaneChange,
  redact,
  reducedMotion,
  spotlightActive,
  tenantId,
  visible,
}: StudioHandoffOverlayProps) {
  const t = useT();
  const idPrefix = useId().replace(/[^a-zA-Z0-9_-]/gu, "");
  const [clockSec, setClockSec] = useState(0);
  const [hoveredLaneIndex, setHoveredLaneIndex] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!visible) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [visible]);

  const resolvedLanes = useMemo<ResolvedLane[]>(() => {
    if (laneMode === "hidden") return [];
    const pairCounts = new Map<string, number>();
    const list: ResolvedLane[] = [];

    edges.slice(0, MAX_RENDERED_LANES).forEach((edge, edgeIndex) => {
      const from = anchorsByActor.get(edge.from_actor_id);
      const to = anchorsByActor.get(edge.to_actor_id);
      if (!from || !to || edge.from_actor_id === edge.to_actor_id) return;

      const directedKey = `${edge.from_actor_id}->${edge.to_actor_id}`;
      const parallelIndex = pairCounts.get(directedKey) ?? 0;
      pairCounts.set(directedKey, parallelIndex + 1);

      const geo = computeHandoffLaneGeometry(from.point, to.point, {
        parallelIndex,
      });

      list.push({
        edge,
        edgeIndex,
        fromAccent: brightenCinemaAccent(from.accentColor),
        fromName: from.displayName,
        geo,
        heat: computeHandoffHeat(edge.occurred_at, nowMs),
        toAccent: brightenCinemaAccent(to.accentColor),
        toName: to.displayName,
      });
    });

    return list;
  }, [anchorsByActor, edges, laneMode, nowMs]);

  const hasAnimatedLiveLanes =
    laneMode !== "hidden" &&
    !reducedMotion &&
    visible &&
    resolvedLanes.some((lane) => lane.edge.kind === "recent_handoff");

  useEffect(() => {
    if (!hasAnimatedLiveLanes) return;
    let lastTs = performance.now();
    // 25fps lightweight interval keeps window.requestAnimationFrame dedicated
    // exclusively to the 60fps timelapse canvas while driving smooth plane flight.
    const timer = window.setInterval(() => {
      const now = performance.now();
      const dt = Math.min(100, Math.max(0, now - lastTs));
      lastTs = now;
      setClockSec((prev) => prev + dt / 1_000);
    }, 40);
    return () => window.clearInterval(timer);
  }, [hasAnimatedLiveLanes]);

  useEffect(() => {
    if (hoveredLaneIndex === null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHoveredLaneIndex(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [hoveredLaneIndex]);

  if (laneMode === "hidden" || resolvedLanes.length === 0) {
    return null;
  }

  const effectiveLaneIndex = activeLaneIndex ?? hoveredLaneIndex;
  const activeLane =
    effectiveLaneIndex !== null
      ? (resolvedLanes.find((lane) => lane.edgeIndex === effectiveLaneIndex) ??
        null)
      : null;

  return (
    <>
      <svg
        aria-hidden="true"
        className="live-studio-handoff-overlay"
        data-lane-mode={laneMode}
        data-reduced-motion={reducedMotion ? "true" : "false"}
        data-testid="handoff-arcs-overlay"
        preserveAspectRatio="none"
        viewBox={`0 0 ${STAGE_WIDTH} ${STAGE_HEIGHT}`}
      >
        <defs>
          {resolvedLanes.map((lane) => (
            <linearGradient
              gradientUnits="userSpaceOnUse"
              id={`${idPrefix}-grad-${lane.edgeIndex}`}
              key={`grad-${lane.edgeIndex}`}
              x1={lane.geo.start.x}
              x2={lane.geo.end.x}
              y1={lane.geo.start.y}
              y2={lane.geo.end.y}
            >
              <stop offset="0%" stopColor={lane.fromAccent} />
              <stop offset="100%" stopColor={lane.toAccent} />
            </linearGradient>
          ))}
        </defs>

        {resolvedLanes.map((lane, visualIdx) => {
          const isLive = lane.edge.kind === "recent_handoff";
          const isSelected = effectiveLaneIndex === lane.edgeIndex;
          const isConnected = connectedEdgeIndices.has(lane.edgeIndex);
          const isDimmed =
            (spotlightActive && !isConnected && !isSelected) ||
            (effectiveLaneIndex !== null && !isSelected);
          const isLowKeyProtocol =
            !isLive && laneMode === "smart" && !isConnected && !isSelected;

          // Stagger initial phase so every live lane starts visibly airborne.
          const speedHz = isSelected ? 0.08 : 0.24 + lane.heat * 0.24;
          const phase =
            (((0.32 + visualIdx * 0.27 + clockSec * speedHz) % 1) + 1) % 1;
          const planePos = evalQuadBezier(
            lane.geo.start,
            lane.geo.control,
            lane.geo.end,
            phase,
          );
          const planeAngleDeg =
            (evalQuadBezierTangentRad(
              lane.geo.start,
              lane.geo.control,
              lane.geo.end,
              phase,
            ) *
              180) /
            Math.PI;
          const floorPlanePos = evalQuadBezier(
            lane.geo.floorStart,
            lane.geo.floorControl,
            lane.geo.floorEnd,
            phase,
          );

          const gradUrl = `url(#${idPrefix}-grad-${lane.edgeIndex})`;
          const laneOpacity = isDimmed
            ? 0.16
            : isLowKeyProtocol
              ? 0.28
              : isSelected
                ? 1
                : isLive
                  ? 0.56 + lane.heat * 0.44
                  : 0.82;

          // Static directional arrowhead position for reduced-motion & protocol clarity
          const arrowT = 0.56;
          const arrowPos = evalQuadBezier(
            lane.geo.start,
            lane.geo.control,
            lane.geo.end,
            arrowT,
          );
          const arrowDeg =
            (evalQuadBezierTangentRad(
              lane.geo.start,
              lane.geo.control,
              lane.geo.end,
              arrowT,
            ) *
              180) /
            Math.PI;

          return (
            <g
              className="live-studio-handoff-lane"
              data-dimmed={isDimmed ? "true" : "false"}
              data-edge-index={lane.edgeIndex}
              data-kind={lane.edge.kind}
              data-testid="handoff-arc"
              key={`${lane.edge.from_actor_id}-${lane.edge.to_actor_id}-${lane.edgeIndex}`}
              opacity={laneOpacity}
            >
              {/* Layer 1: Projected flat shadow arc on the warm wood floor */}
              <path
                d={lane.geo.floorPathD}
                fill="none"
                stroke={CINEMA_PALETTE.floorShadow}
                strokeLinecap="round"
                strokeWidth={isLive || laneMode === "xray" ? 3.5 : 2}
              />

              {/* Layer 2: Soft outer dual-actor glow */}
              {!isLowKeyProtocol ? (
                <path
                  className="live-studio-handoff-glow"
                  d={lane.geo.pathD}
                  stroke={gradUrl}
                  strokeWidth={isSelected ? 7.5 : 5.5}
                />
              ) : null}

              {/* Layer 3: Crisp luminous core arc (copper rail for quiet protocol) */}
              <path
                className="live-studio-handoff-core"
                d={lane.geo.pathD}
                data-kind={lane.edge.kind}
                stroke={
                  isLowKeyProtocol ? CINEMA_PALETTE.protocolCopper : gradUrl
                }
                strokeWidth={isSelected ? 2.8 : isLive ? 2.2 : 1.7}
              />

              {/* Generous magnetic hover/click hit stroke */}
              <path
                className="live-studio-handoff-hit"
                d={lane.geo.pathD}
                onClick={(event) => {
                  event.stopPropagation();
                  onActiveLaneChange(isSelected ? null : lane.edgeIndex);
                }}
                onMouseEnter={() => setHoveredLaneIndex(lane.edgeIndex)}
                onMouseLeave={() => {
                  setHoveredLaneIndex((prev) =>
                    prev === lane.edgeIndex ? null : prev,
                  );
                }}
              />

              {/* Reduced-motion or protocol directional arrowhead */}
              {reducedMotion || !isLive ? (
                <polygon
                  data-testid={`handoff-arrow-${lane.edgeIndex}`}
                  fill={
                    isLowKeyProtocol
                      ? CINEMA_PALETTE.protocolCopper
                      : lane.toAccent
                  }
                  points="7,0 -5,-4.5 -2.5,0 -5,4.5"
                  transform={`translate(${arrowPos.x}, ${arrowPos.y}) rotate(${arrowDeg})`}
                />
              ) : null}

              {/* Live 3-beat choreography: floor plane shadow + stardust tail + origami plane + landing ripple */}
              {isLive && !reducedMotion ? (
                <>
                  <ellipse
                    cx={floorPlanePos.x}
                    cy={floorPlanePos.y}
                    fill={CINEMA_PALETTE.floorShadow}
                    rx={isSelected ? 8 : 6.5}
                    ry={3}
                  />
                  {[0.035, 0.075, 0.115].map((lag, dotIdx) => {
                    const tailT = phase - lag;
                    if (tailT < 0.02) return null;
                    const tailPt = evalQuadBezier(
                      lane.geo.start,
                      lane.geo.control,
                      lane.geo.end,
                      tailT,
                    );
                    return (
                      <circle
                        cx={tailPt.x}
                        cy={tailPt.y}
                        fill={dotIdx === 0 ? lane.toAccent : lane.fromAccent}
                        key={`tail-${dotIdx}`}
                        opacity={0.72 - dotIdx * 0.22}
                        r={2.8 - dotIdx * 0.65}
                      />
                    );
                  })}
                  <g
                    data-testid="handoff-paper-plane"
                    transform={`translate(${planePos.x}, ${planePos.y}) rotate(${planeAngleDeg}) scale(${isSelected ? 1.24 : 1})`}
                  >
                    <polygon
                      fill={CINEMA_PALETTE.textPrimary}
                      points="9,0 -6,-5.2 -3.2,0 -6,5.2"
                      stroke={lane.toAccent}
                      strokeLinejoin="round"
                      strokeWidth="1.1"
                    />
                    <line
                      stroke={lane.fromAccent}
                      strokeWidth="1"
                      x1="-3.2"
                      x2="7.5"
                      y1="0"
                      y2="0"
                    />
                  </g>
                  <circle
                    className="live-studio-ripple-ring"
                    cx={lane.geo.end.x}
                    cy={lane.geo.end.y}
                    r="16"
                    stroke={lane.toAccent}
                  />
                </>
              ) : null}
            </g>
          );
        })}
      </svg>

      {/* Accessible native <button> midpoint hit-targets (>= 36x36px) & edge-clamped X-Ray micro-tags */}
      {resolvedLanes.map((lane) => {
        const isPinned = activeLaneIndex === lane.edgeIndex;
        const isSelected = effectiveLaneIndex === lane.edgeIndex;
        const leftPct = clampPercent(
          (lane.geo.midpoint.x / STAGE_WIDTH) * 100,
          7,
          93,
        );
        const topPct = clampPercent(
          (lane.geo.midpoint.y / STAGE_HEIGHT) * 100,
          14,
          86,
        );
        const ariaLabel = t(m.paperPlaneArcAria, {
          from: lane.fromName,
          to: lane.toName,
        });

        return (
          <button
            aria-expanded={isSelected}
            aria-label={ariaLabel}
            className="live-studio-lane-midpoint-btn"
            data-testid={`handoff-lane-btn-${lane.edgeIndex}`}
            key={`mid-${lane.edgeIndex}`}
            onBlur={(event) => {
              const next = event.relatedTarget as HTMLElement | null;
              if (next?.closest(`[data-flight-pill-for="${lane.edgeIndex}"]`)) {
                return;
              }
              setHoveredLaneIndex((prev) =>
                prev === lane.edgeIndex ? null : prev,
              );
              if (isPinned) {
                onActiveLaneChange(null);
              }
            }}
            onClick={(event) => {
              event.stopPropagation();
              setHoveredLaneIndex(null);
              onActiveLaneChange(isPinned ? null : lane.edgeIndex);
            }}
            onFocus={() => setHoveredLaneIndex(lane.edgeIndex)}
            onMouseEnter={() => setHoveredLaneIndex(lane.edgeIndex)}
            onMouseLeave={() =>
              setHoveredLaneIndex((prev) =>
                prev === lane.edgeIndex ? null : prev,
              )
            }
            style={{ left: `${leftPct}%`, top: `${topPct}%` }}
            type="button"
          >
            {laneMode === "xray" && !isSelected ? (
              <span
                className="live-studio-xray-tag"
                data-testid={`handoff-xray-tag-${lane.edgeIndex}`}
              >
                {truncateMicroLabel(lane.fromName, 5)} →{" "}
                {truncateMicroLabel(lane.toName, 5)}
              </span>
            ) : (
              <span aria-hidden="true" className="sr-only">
                {ariaLabel}
              </span>
            )}
          </button>
        );
      })}

      {/* Living Flight Pill: expands ONLY for the single hovered/focused/selected lane */}
      {activeLane ? (
        <div
          aria-label={t(m.handoffFlightPillRoute, {
            from: activeLane.fromName,
            to: activeLane.toName,
          })}
          className="live-studio-flight-pill"
          data-flight-pill-for={activeLane.edgeIndex}
          data-placement={activeLane.geo.midpoint.y < 165 ? "below" : "above"}
          data-testid="handoff-flight-pill"
          onMouseEnter={() => setHoveredLaneIndex(activeLane.edgeIndex)}
          onMouseLeave={() => {
            setHoveredLaneIndex(null);
          }}
          role="dialog"
          style={{
            left: `${clampPercent((activeLane.geo.midpoint.x / STAGE_WIDTH) * 100, 34, 66)}%`,
            top: `${clampPercent((activeLane.geo.midpoint.y / STAGE_HEIGHT) * 100, 14, 86)}%`,
          }}
        >
          <div className="flex items-center justify-between gap-2 text-xs font-semibold">
            <span className="truncate">
              {t(m.handoffFlightPillRoute, {
                from: activeLane.fromName,
                to: activeLane.toName,
              })}
            </span>
            <span className="shrink-0 text-2xs live-studio-flight-pill-sub">
              {redact
                ? t(m.canvasRedactedBadge)
                : activeLane.edge.kind === "recent_handoff"
                  ? t(m.handoffKindLive)
                  : t(m.handoffKindProtocol)}
            </span>
          </div>
          <p className="mt-1 text-xs leading-snug live-studio-flight-pill-sub">
            {formatPrivacySafeHandoffLabel(activeLane.edge, {
              liveFallback: t(m.handoffKindLive),
              protocolFallback: t(m.handoffKindProtocol),
              redact,
            })}
          </p>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            {(() => {
              const rel = formatHandoffRelativeTime(
                activeLane.edge.occurred_at,
                nowMs,
                {
                  hoursAgo: (count) => t(m.handoffHoursAgo, { count }),
                  justNow: t(m.handoffJustNow),
                  minutesAgo: (count) => t(m.handoffMinutesAgo, { count }),
                },
              );
              return rel ? (
                <span className="text-2xs tabular-nums live-studio-flight-pill-sub">
                  {rel}
                </span>
              ) : (
                <span />
              );
            })()}
            {activeLane.edge.room_id && tenantId ? (
              <Link
                className="live-studio-flight-pill-link"
                data-testid="handoff-flight-pill-room-link"
                to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(activeLane.edge.room_id)}/chat`}
              >
                {t(m.handoffFlightOpenRoom)}
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
