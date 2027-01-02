import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { useT } from "@/i18n/use-translation";

import {
  routeHandoffLaneAroundCards,
  type HandoffObstacleRect,
} from "./handoff-lane-routing";
import {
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

const MAX_RENDERED_LANES = 10;
const PAPER_PLANE_TAIL_LAGS = [0.035, 0.075, 0.115] as const;

function computeFlightPhase(visualIdx: number, lag = 0): number {
  return (((0.32 + visualIdx * 0.27 - lag) % 1) + 1) % 1;
}

function buildQuadBezierKeyframes(
  geo: HandoffLaneGeometry,
  rotate = true,
): Keyframe[] {
  const steps = 16;
  const frames: Keyframe[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = evalQuadBezier(geo.start, geo.control, geo.end, t);
    const deg = rotate
      ? (evalQuadBezierTangentRad(geo.start, geo.control, geo.end, t) * 180) /
        Math.PI
      : 0;
    const rot = rotate ? ` rotate(${deg.toFixed(1)}deg)` : "";
    frames.push({
      transform: `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0) translate(-50%, -50%)${rot}`,
    });
  }
  return frames;
}

/**
 * GPU-composited motion element driven by Web Animations API `transform`
 * keyframes sampled along the quadratic Bézier curve so live paper-plane
 * flights run with zero per-frame Blink layout or main-thread style recalc.
 *
 * Uses a normalized 1-second cycle driven by `playbackRate = speedHz` so
 * 15-second heat decay and selection slowdown adjust speed in place without
 * cancelling/restarting the animation or jumping planes back to start.
 */
function CompositedFlightElement({
  children,
  className,
  geo,
  initialPhase,
  paused,
  rotate,
  speedHz,
  style,
  testId,
}: {
  readonly children?: ReactNode;
  readonly className: string;
  readonly geo: HandoffLaneGeometry;
  readonly initialPhase: number;
  readonly paused: boolean;
  readonly rotate: boolean;
  readonly speedHz: number;
  readonly style?: CSSProperties;
  readonly testId?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const animRef = useRef<Animation | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof el.animate !== "function") return;
    const anim = el.animate(buildQuadBezierKeyframes(geo, rotate), {
      delay: -(initialPhase * 1000),
      duration: 1000,
      easing: "linear",
      iterations: Number.POSITIVE_INFINITY,
    });
    animRef.current = anim;
    return () => {
      anim.cancel();
      animRef.current = null;
    };
  }, [geo, initialPhase, rotate]);

  useEffect(() => {
    const anim = animRef.current;
    if (!anim) return;
    const nextRate = Math.max(0.05, speedHz);
    if (typeof anim.updatePlaybackRate === "function") {
      anim.updatePlaybackRate(nextRate);
    } else {
      anim.playbackRate = nextRate;
    }
  }, [geo, initialPhase, rotate, speedHz]);

  useEffect(() => {
    const anim = animRef.current;
    if (!anim) return;
    if (paused) anim.pause();
    else anim.play();
  }, [geo, initialPhase, paused, rotate]);

  return (
    <div className={className} data-testid={testId} ref={ref} style={style}>
      {children}
    </div>
  );
}

export interface HandoffCardBounds {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

export interface HandoffActorAnchor {
  readonly accentColor: string;
  readonly bounds?: HandoffCardBounds;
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
  readonly redact: boolean;
  readonly reducedMotion: boolean;
  readonly spotlightActive: boolean;
  readonly stageHeight: number;
  readonly stageWidth: number;
  readonly tenantId: string;
  readonly visible: boolean;
}

interface ResolvedLaneGeometry {
  readonly edge: LiveStudioHandoffEdge;
  readonly edgeIndex: number;
  readonly fromName: string;
  readonly geo: HandoffLaneGeometry;
  readonly handlePoint: HandoffPoint;
  readonly toName: string;
}

interface ResolvedLane extends ResolvedLaneGeometry {
  readonly heat: number;
}

function clampPercent(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Unicode code-point-safe O(n) truncation so non-BMP Emoji surrogate pairs
 * are never split into lone surrogates.
 */
export function truncateMicroLabel(text: string, maxChars = 10): string {
  const trimmed = text.trim();
  if (maxChars <= 0 || !trimmed) return "";
  const keep = Math.max(1, maxChars - 1);
  let out = "";
  let keptPrefix = "";
  let count = 0;
  for (const ch of trimmed) {
    if (count < keep) {
      keptPrefix += ch;
    }
    count += 1;
    if (count > maxChars) {
      return `${keptPrefix}…`;
    }
    out += ch;
  }
  return out;
}

function resolvePerimeterEndpoints(
  from: HandoffActorAnchor,
  to: HandoffActorAnchor,
): {
  readonly aerialLift: number;
  readonly end: HandoffPoint;
  readonly lateralOffset: number;
  readonly start: HandoffPoint;
} {
  if (!from.bounds || !to.bounds) {
    return {
      aerialLift: 24,
      end: to.point,
      lateralOffset: 24,
      start: from.point,
    };
  }
  const fb = from.bounds;
  const tb = to.bounds;
  const fromCx = fb.left + fb.width * 0.5;
  const fromCy = fb.top + fb.height * 0.5;
  const toCx = tb.left + tb.width * 0.5;
  const toCy = tb.top + tb.height * 0.5;
  const dx = toCx - fromCx;
  const dy = toCy - fromCy;
  const sameRow = Math.abs(dy) < Math.min(fb.height, tb.height) * 0.5;

  if (sameRow) {
    const isLongSpan = Math.abs(dx) > fb.width * 1.35;
    if (isLongSpan) {
      return {
        aerialLift: 46,
        end: { x: toCx, y: tb.top + 3 },
        lateralOffset: 16,
        start: { x: fromCx, y: fb.top + 3 },
      };
    }
    // Adjacent cards on the same row: anchor along their upper borders with
    // enough horizontal span so reciprocal 36x36px handles stay >= 60px apart.
    const inset = Math.min(84, fb.width * 0.28);
    const startX = dx >= 0 ? fb.left + fb.width - inset : fb.left + inset;
    const endX = dx >= 0 ? tb.left + inset : tb.left + tb.width - inset;
    return {
      aerialLift: 16,
      end: { x: endX, y: tb.top + 3 },
      lateralOffset: 24,
      start: { x: startX, y: fb.top + 3 },
    };
  }

  // Different rows: snap to facing bottom/top perimeter edges so arcs and
  // midpoint buttons stay inside the inter-row whitespace corridor.
  const fromAbove = dy > 0;
  const nearSameCol = Math.abs(dx) < Math.min(fb.width, tb.width) * 0.45;
  const fromBias = nearSameCol ? 0.5 : dx > 0 ? 0.78 : 0.22;
  const toBias = nearSameCol ? 0.5 : dx > 0 ? 0.22 : 0.78;
  return {
    aerialLift: nearSameCol ? 6 : 12,
    end: {
      x: tb.left + tb.width * toBias,
      y: fromAbove ? tb.top + 2 : tb.top + tb.height - 2,
    },
    lateralOffset: nearSameCol ? 16 : 20,
    start: {
      x: fb.left + fb.width * fromBias,
      y: fromAbove ? fb.top + fb.height - 2 : fb.top + 2,
    },
  };
}

/**
 * Native-themed interactive handoff overlay layered over the full-roster card grid:
 * - Symmetric normal-split Bézier curves so bidirectional edges never overlap
 * - Adaptive Town Light / Town Dark semantic strokes, origami paper plane, and landing ripple
 * - Accessible native `<button>` midpoint hotspots (>= 36x36px), compact X-Ray micro-tags,
 *   and privacy-redacted Living Flight Pill with Room deep link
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
  stageHeight,
  stageWidth,
  tenantId,
  visible,
}: StudioHandoffOverlayProps) {
  const t = useT();
  const [hoveredLaneIndex, setHoveredLaneIndex] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [pageHidden, setPageHidden] = useState(
    () => typeof document !== "undefined" && document.hidden,
  );

  const safeWidth = Math.max(1, stageWidth);
  const safeHeight = Math.max(1, stageHeight);

  useEffect(() => {
    if (!visible) return;
    let timer: number | undefined;

    const start = () => {
      if (timer !== undefined) return;
      timer = window.setInterval(() => {
        setNowMs(Date.now());
      }, 15_000);
    };

    const stop = () => {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        setNowMs(Date.now());
        start();
      }
    };

    if (!document.hidden) {
      start();
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [visible]);

  // Decouple static Bézier geometry memoization from 15s `nowMs` heat ticks so
  // `geo` references stay stable and WAAPI paper-plane flights never restart.
  const resolvedGeometries = useMemo<ResolvedLaneGeometry[]>(() => {
    if (laneMode === "hidden") return [];
    const slicedEdges = edges.slice(0, MAX_RENDERED_LANES);
    const directedSet = new Set(
      slicedEdges.map((edge) => `${edge.from_actor_id}->${edge.to_actor_id}`),
    );
    const pairCounts = new Map<string, number>();
    const list: ResolvedLaneGeometry[] = [];

    slicedEdges.forEach((edge, edgeIndex) => {
      const from = anchorsByActor.get(edge.from_actor_id);
      const to = anchorsByActor.get(edge.to_actor_id);
      if (!from || !to || edge.from_actor_id === edge.to_actor_id) return;

      const directedKey = `${edge.from_actor_id}->${edge.to_actor_id}`;
      const hasReverse = directedSet.has(
        `${edge.to_actor_id}->${edge.from_actor_id}`,
      );
      const parallelIndex = pairCounts.get(directedKey) ?? 0;
      pairCounts.set(directedKey, parallelIndex + 1);

      const { aerialLift, end, lateralOffset, start } =
        resolvePerimeterEndpoints(from, to);

      const baseGeo = computeHandoffLaneGeometry(start, end, {
        aerialLift,
        anchorOffsetY: 0,
        lateralOffset,
        maxControlY: Math.max(24, safeHeight - 10),
        minControlY: -14,
        parallelIndex,
      });

      const otherCardRects: HandoffObstacleRect[] = [];
      for (const [actorId, anchor] of anchorsByActor) {
        if (
          actorId === edge.from_actor_id ||
          actorId === edge.to_actor_id ||
          !anchor.bounds
        ) {
          continue;
        }
        otherCardRects.push(anchor.bounds);
      }

      const geo = routeHandoffLaneAroundCards(
        baseGeo,
        from.bounds,
        to.bounds,
        otherCardRects,
        safeWidth,
        safeHeight,
        { parallelIndex },
      );

      // Stagger reciprocal pairs (A->B vs B->A) and crossing-diagonal lanes along
      // their curves so 36x36px midpoint buttons & X-Ray tags never overlap.
      const candidateTs = hasReverse
        ? [0.32, 0.24, 0.68, 0.42]
        : [0.5, 0.34, 0.66, 0.26, 0.74];
      const minDx = laneMode === "xray" ? 116 : 44;
      const minDy = 32;
      const hasCollision = (pt: HandoffPoint) =>
        list.some(
          (prev) =>
            Math.abs(prev.handlePoint.x - pt.x) < minDx &&
            Math.abs(prev.handlePoint.y - pt.y) < minDy,
        );
      let handlePoint = evalQuadBezier(
        geo.start,
        geo.control,
        geo.end,
        candidateTs[0]!,
      );
      let resolved = false;
      for (const candidateT of candidateTs) {
        const pt = evalQuadBezier(geo.start, geo.control, geo.end, candidateT);
        if (!hasCollision(pt)) {
          handlePoint = pt;
          resolved = true;
          break;
        }
      }
      if (!resolved) {
        for (const dyOffset of [34, -34, 68, -68]) {
          const shifted = {
            x: handlePoint.x,
            y: Math.max(
              12,
              Math.min(safeHeight - 12, handlePoint.y + dyOffset),
            ),
          };
          if (!hasCollision(shifted)) {
            handlePoint = shifted;
            break;
          }
        }
      }

      list.push({
        edge,
        edgeIndex,
        fromName: from.displayName,
        geo,
        handlePoint,
        toName: to.displayName,
      });
    });

    return list;
  }, [anchorsByActor, edges, laneMode, safeHeight, safeWidth]);

  const resolvedLanes = useMemo<ResolvedLane[]>(
    () =>
      resolvedGeometries.map((lane) => ({
        ...lane,
        heat: computeHandoffHeat(lane.edge.occurred_at, nowMs),
      })),
    [nowMs, resolvedGeometries],
  );

  const hasAnimatedLiveLanes =
    laneMode !== "hidden" &&
    !reducedMotion &&
    visible &&
    resolvedLanes.some((lane) => lane.edge.kind === "recent_handoff");

  const effectiveLaneIndex = activeLaneIndex ?? hoveredLaneIndex;

  useEffect(() => {
    if (!hasAnimatedLiveLanes) return;
    const syncHidden = () => setPageHidden(document.hidden);
    syncHidden();
    document.addEventListener("visibilitychange", syncHidden);
    return () => document.removeEventListener("visibilitychange", syncHidden);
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

  const animationsPaused = !visible || reducedMotion || pageHidden;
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
        data-paused={animationsPaused ? "true" : "false"}
        data-reduced-motion={reducedMotion ? "true" : "false"}
        data-testid="handoff-arcs-overlay"
        preserveAspectRatio="none"
        viewBox={`0 0 ${safeWidth} ${safeHeight}`}
      >
        {resolvedLanes.map((lane) => {
          const isLive = lane.edge.kind === "recent_handoff";
          const isPinned = activeLaneIndex === lane.edgeIndex;
          const isSelected = effectiveLaneIndex === lane.edgeIndex;
          const isConnected = connectedEdgeIndices.has(lane.edgeIndex);
          const isDimmed =
            (spotlightActive && !isConnected && !isSelected) ||
            (effectiveLaneIndex !== null && !isSelected);
          const isLowKeyProtocol =
            !isLive && laneMode === "smart" && !isConnected && !isSelected;
          const isProminent = isSelected || isConnected || laneMode === "xray";

          const laneOpacity = isDimmed
            ? 0.12
            : isLowKeyProtocol
              ? 0.2
              : isSelected
                ? 1
                : isConnected
                  ? 0.94
                  : isLive
                    ? 0.42 + lane.heat * 0.24
                    : 0.68;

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
              data-prominent={isProminent ? "true" : "false"}
              data-selected={isSelected ? "true" : "false"}
              data-testid="handoff-arc"
              key={`${lane.edge.from_actor_id}-${lane.edge.to_actor_id}-${lane.edgeIndex}`}
              opacity={laneOpacity}
            >
              {/* Soft outer halo for highlighted or active live lanes */}
              {!isLowKeyProtocol && (isLive || isSelected || isConnected) ? (
                <path
                  className="live-studio-handoff-glow"
                  d={lane.geo.pathD}
                  data-kind={lane.edge.kind}
                  strokeWidth={isSelected ? 7 : 5}
                />
              ) : null}

              {/* Crisp semantic core curve */}
              <path
                className="live-studio-handoff-core"
                d={lane.geo.pathD}
                data-kind={lane.edge.kind}
                data-selected={isSelected ? "true" : "false"}
                strokeWidth={
                  isSelected ? 2.6 : isConnected ? 2.2 : isLive ? 1.9 : 1.5
                }
              />

              {/* Hover-preview / click-lock hit stroke along the perimeter arc */}
              <path
                className="live-studio-handoff-hit"
                d={lane.geo.pathD}
                onClick={(event) => {
                  event.stopPropagation();
                  setHoveredLaneIndex(null);
                  onActiveLaneChange(isPinned ? null : lane.edgeIndex);
                }}
                onMouseEnter={() => setHoveredLaneIndex(lane.edgeIndex)}
                onMouseLeave={() => {
                  setHoveredLaneIndex((prev) =>
                    prev === lane.edgeIndex ? null : prev,
                  );
                }}
              />

              {/* Static directional arrowhead for reduced-motion or protocol links */}
              {reducedMotion || !isLive ? (
                <polygon
                  className="live-studio-handoff-arrow"
                  data-kind={lane.edge.kind}
                  data-prominent={isProminent ? "true" : "false"}
                  data-testid={`handoff-arrow-${lane.edgeIndex}`}
                  points="7,0 -5,-4.5 -2.5,0 -5,4.5"
                  transform={`translate(${arrowPos.x}, ${arrowPos.y}) rotate(${arrowDeg})`}
                />
              ) : null}

              {/* Target landing ripple (0-layout SVG transform animation) */}
              {isLive && !reducedMotion ? (
                <circle
                  className="live-studio-ripple-ring"
                  cx={lane.geo.end.x}
                  cy={lane.geo.end.y}
                  r="14"
                />
              ) : null}
            </g>
          );
        })}
      </svg>

      {/* Compositor-threaded HTML flight layer for live paper planes + trail
          dots: uses transform-only Web Animations along the exact Bézier path
          so flying planes never trigger Blink layout or style recalcs. */}
      {!reducedMotion &&
      resolvedLanes.some((lane) => lane.edge.kind === "recent_handoff") ? (
        <div
          aria-hidden="true"
          className="live-studio-handoff-flight-layer"
          data-paused={animationsPaused ? "true" : "false"}
        >
          {resolvedLanes.map((lane, visualIdx) => {
            if (lane.edge.kind !== "recent_handoff") return null;
            const isSelected = effectiveLaneIndex === lane.edgeIndex;
            const isConnected = connectedEdgeIndices.has(lane.edgeIndex);
            const isDimmed =
              (spotlightActive && !isConnected && !isSelected) ||
              (effectiveLaneIndex !== null && !isSelected);
            const speedHz = isSelected ? 0.08 : 0.24 + lane.heat * 0.22;
            const planePhase = computeFlightPhase(visualIdx);
            const laneOpacity = isDimmed
              ? 0.12
              : isSelected
                ? 1
                : isConnected
                  ? 0.94
                  : 0.42 + lane.heat * 0.24;
            const laneKey = `${lane.edge.from_actor_id}-${lane.edge.to_actor_id}-${lane.edgeIndex}`;

            return (
              <div key={`flight-${laneKey}`} style={{ opacity: laneOpacity }}>
                {PAPER_PLANE_TAIL_LAGS.map((lag, dotIdx) => {
                  const tailPhase = computeFlightPhase(visualIdx, lag);
                  const diameter = (2.5 - dotIdx * 0.55) * 2;
                  return (
                    <CompositedFlightElement
                      className="live-studio-handoff-tail live-studio-paper-plane-motion"
                      geo={lane.geo}
                      initialPhase={tailPhase}
                      key={`tail-${dotIdx}`}
                      paused={animationsPaused}
                      rotate={false}
                      speedHz={speedHz}
                      style={{
                        height: `${diameter}px`,
                        opacity: 0.68 - dotIdx * 0.2,
                        width: `${diameter}px`,
                      }}
                    />
                  );
                })}
                <CompositedFlightElement
                  className="live-studio-paper-plane-motion live-studio-paper-plane-node"
                  geo={lane.geo}
                  initialPhase={planePhase}
                  paused={animationsPaused}
                  rotate
                  speedHz={speedHz}
                  testId="handoff-paper-plane"
                >
                  <svg
                    aria-hidden="true"
                    className="overflow-visible"
                    height="14"
                    style={{
                      transform: isSelected ? "scale(1.2)" : undefined,
                      transition: "transform 160ms var(--ease-town)",
                    }}
                    viewBox="-9.5 -7 19 14"
                    width="19"
                  >
                    <polygon
                      className="live-studio-paper-plane-wing"
                      points="9,0 -6,-5.2 -3.2,0 -6,5.2"
                      strokeLinejoin="round"
                    />
                    <line
                      className="live-studio-paper-plane-fold"
                      x1="-3.2"
                      x2="7.5"
                      y1="0"
                      y2="0"
                    />
                  </svg>
                </CompositedFlightElement>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Accessible native <button> midpoint hotspots (>= 36x36px) & X-Ray micro-tags,
          each paired with its Living Flight Pill inside a shared focus container so
          Tabbing or clicking into "Open Room" keeps the pill mounted on every lane. */}
      {resolvedLanes.map((lane) => {
        const isLive = lane.edge.kind === "recent_handoff";
        const isPinned = activeLaneIndex === lane.edgeIndex;
        const isSelected = effectiveLaneIndex === lane.edgeIndex;
        const isConnected = connectedEdgeIndices.has(lane.edgeIndex);
        const isDimmed =
          (spotlightActive && !isConnected && !isSelected) ||
          (effectiveLaneIndex !== null && !isSelected);
        const isLowKeyProtocol =
          !isLive && laneMode === "smart" && !isConnected && !isSelected;
        const showFlightPill = activeLane?.edgeIndex === lane.edgeIndex;

        const leftPct = clampPercent(
          (lane.handlePoint.x / safeWidth) * 100,
          5,
          95,
        );
        const topPct = clampPercent(
          (lane.handlePoint.y / safeHeight) * 100,
          2,
          94,
        );
        const ariaLabel = t(m.paperPlaneArcAria, {
          from: lane.fromName,
          to: lane.toName,
        });

        return (
          <div
            data-handoff-lane-group={lane.edgeIndex}
            key={`mid-${lane.edgeIndex}`}
            onBlur={(event) => {
              const next = event.relatedTarget as Node | null;
              if (next && event.currentTarget.contains(next)) {
                return;
              }
              setHoveredLaneIndex((prev) =>
                prev === lane.edgeIndex ? null : prev,
              );
              if (isPinned) {
                onActiveLaneChange(null);
              }
            }}
          >
            <button
              aria-expanded={isSelected}
              aria-label={ariaLabel}
              className="live-studio-lane-midpoint-btn"
              data-dimmed={isDimmed ? "true" : "false"}
              data-testid={`handoff-lane-btn-${lane.edgeIndex}`}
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
                <>
                  <span
                    aria-hidden="true"
                    className="live-studio-lane-midpoint-dot"
                    data-active={isSelected || isConnected ? "true" : "false"}
                    data-kind={lane.edge.kind}
                    data-quiet={isLowKeyProtocol || isDimmed ? "true" : "false"}
                  />
                  <span aria-hidden="true" className="sr-only">
                    {ariaLabel}
                  </span>
                </>
              )}
            </button>

            {showFlightPill ? (
              <div
                aria-label={t(m.handoffFlightPillRoute, {
                  from: lane.fromName,
                  to: lane.toName,
                })}
                className="live-studio-flight-pill"
                data-flight-pill-for={lane.edgeIndex}
                data-placement={
                  lane.handlePoint.y < Math.min(165, safeHeight * 0.34)
                    ? "below"
                    : "above"
                }
                data-testid="handoff-flight-pill"
                onMouseEnter={() => setHoveredLaneIndex(lane.edgeIndex)}
                onMouseLeave={() => {
                  setHoveredLaneIndex((prev) =>
                    prev === lane.edgeIndex ? null : prev,
                  );
                }}
                role="dialog"
                style={{
                  left: `${clampPercent((lane.handlePoint.x / safeWidth) * 100, 16, 84)}%`,
                  top: `${clampPercent((lane.handlePoint.y / safeHeight) * 100, 4, 90)}%`,
                }}
                tabIndex={-1}
              >
                <div className="flex items-center justify-between gap-2 text-xs font-semibold text-app-ink">
                  <span className="truncate">
                    {t(m.handoffFlightPillRoute, {
                      from: lane.fromName,
                      to: lane.toName,
                    })}
                  </span>
                  <span className="live-studio-flight-pill-badge shrink-0 text-2xs font-medium">
                    {redact
                      ? t(m.canvasRedactedBadge)
                      : lane.edge.kind === "recent_handoff"
                        ? t(m.handoffKindLive)
                        : t(m.handoffKindProtocol)}
                  </span>
                </div>
                <p className="live-studio-flight-pill-sub mt-1 text-xs leading-snug">
                  {formatPrivacySafeHandoffLabel(lane.edge, {
                    liveFallback: t(m.handoffKindLive),
                    protocolFallback: t(m.handoffKindProtocol),
                    redact,
                  })}
                </p>
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  {(() => {
                    const rel = formatHandoffRelativeTime(
                      lane.edge.occurred_at,
                      nowMs,
                      {
                        hoursAgo: (count) => t(m.handoffHoursAgo, { count }),
                        justNow: t(m.handoffJustNow),
                        minutesAgo: (count) =>
                          t(m.handoffMinutesAgo, { count }),
                      },
                    );
                    return rel ? (
                      <span className="live-studio-flight-pill-sub text-2xs tabular-nums">
                        {rel}
                      </span>
                    ) : (
                      <span />
                    );
                  })()}
                  {lane.edge.room_id && tenantId ? (
                    <Link
                      className="live-studio-flight-pill-link"
                      data-testid="handoff-flight-pill-room-link"
                      to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(lane.edge.room_id)}/chat`}
                    >
                      {t(m.handoffFlightOpenRoom)}
                    </Link>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}
