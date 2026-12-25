import { useEffect, useId, useRef, useState } from "react";

import { firstUnicodeChar, sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import {
  formatHourLabel,
  formatTimelineLabel,
  redactText,
  weekdayLetters,
  type FlutedShaderConfig,
  type WrappedPeriod,
  type WrappedSummary,
} from "./wrapped-model";
import { FlutedRibbonRenderer, FresnelOrbRenderer } from "./wrapped-shaders";

export function LingerXEmblem({
  size = 20,
  className = "",
}: {
  readonly size?: number;
  readonly className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      height={size}
      viewBox="0 0 28 28"
      width={size}
    >
      <g transform="rotate(45 14 14)">
        <rect
          height="16"
          rx="3"
          stroke="currentColor"
          strokeWidth="2.1"
          width="16"
          x="6"
          y="6"
        />
        <rect
          fill="currentColor"
          height="7.6"
          rx="1.4"
          width="7.6"
          x="10.2"
          y="10.2"
        />
        <path
          d="M14 2.2V5.5M14 22.5V25.8M2.2 14H5.5M22.5 14H25.8"
          stroke="currentColor"
          strokeLinecap="round"
          strokeWidth="1.9"
        />
      </g>
    </svg>
  );
}

function readPrefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
  );
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(readPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(mq.matches);
    update();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    return undefined;
  }, []);

  return reduced;
}

/**
 * Managed WebGL fluted metallic glass canvas mounted ONLY while its act is active
 * (preventing multiple resident WebGL contexts), with fresh-canvas 2D fallback on
 * shader failure and synchronous uniform updates under prefers-reduced-motion.
 */
export function FlutedCanvas({
  config,
  active,
  className = "",
  onRendererReady,
}: {
  readonly config: FlutedShaderConfig;
  readonly active: boolean;
  readonly className?: string;
  readonly onRendererReady?: (renderer: FlutedRibbonRenderer | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<FlutedRibbonRenderer | null>(null);
  const configRef = useRef<FlutedShaderConfig>(config);
  const callbackRef = useRef(onRendererReady);
  const [force2D, setForce2D] = useState(false);
  const reduceMotion = usePrefersReducedMotion();

  useEffect(() => {
    callbackRef.current = onRendererReady;
  }, [onRendererReady]);

  useEffect(() => {
    configRef.current = config;
    rendererRef.current?.setConfig(config, reduceMotion);
  }, [config, reduceMotion]);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new FlutedRibbonRenderer(canvas, configRef.current, {
      force2D,
      onFallback2DNeeded: () => setForce2D(true),
    });
    if (renderer.needs2DFallback()) {
      renderer.dispose();
      setForce2D(true);
      return;
    }

    rendererRef.current = renderer;
    callbackRef.current?.(renderer);
    renderer.render(reduceMotion ? 0 : 0.016);

    const handleMove = (event: PointerEvent) => {
      if (reduceMotion) return;
      if (window.innerWidth > 0 && window.innerHeight > 0) {
        renderer.setMouse(
          event.clientX / window.innerWidth,
          event.clientY / window.innerHeight,
        );
      }
    };
    window.addEventListener("pointermove", handleMove, { passive: true });

    let rafId = 0;
    if (!reduceMotion) {
      let last = performance.now();
      const tick = (now: number) => {
        const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
        last = now;
        renderer.render(dt);
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("pointermove", handleMove);
      callbackRef.current?.(null);
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [active, force2D, reduceMotion]);

  if (!active) return null;

  return (
    <canvas
      aria-hidden="true"
      className={className}
      key={force2D ? "2d" : "webgl"}
      ref={canvasRef}
    />
  );
}

/**
 * Managed WebGL 3D liquid-obsidian Fresnel orb canvas for Act 4 Phase A synthesis.
 * Mounted strictly while active and torn down immediately once revealed or hidden.
 */
export function FresnelOrbCanvas({
  active,
  pulseSeq,
  morph,
  className = "",
}: {
  readonly active: boolean;
  readonly pulseSeq: number;
  readonly morph: number;
  readonly className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<FresnelOrbRenderer | null>(null);
  const morphRef = useRef(morph);
  const [force2D, setForce2D] = useState(false);
  const reduceMotion = usePrefersReducedMotion();

  useEffect(() => {
    morphRef.current = morph;
    rendererRef.current?.setMorph(morph, reduceMotion);
  }, [morph, reduceMotion]);

  useEffect(() => {
    if (pulseSeq > 0) {
      rendererRef.current?.triggerPulse();
      if (reduceMotion) {
        rendererRef.current?.render(0);
      }
    }
  }, [pulseSeq, reduceMotion]);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new FresnelOrbRenderer(canvas, {
      force2D,
      onFallback2DNeeded: () => setForce2D(true),
    });
    if (renderer.needs2DFallback()) {
      renderer.dispose();
      setForce2D(true);
      return;
    }

    rendererRef.current = renderer;
    renderer.setMorph(morphRef.current, false);
    renderer.render(reduceMotion ? 0 : 0.016);

    let rafId = 0;
    if (!reduceMotion) {
      let last = performance.now();
      const tick = (now: number) => {
        const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
        last = now;
        renderer.render(dt);
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [active, force2D, reduceMotion]);

  if (!active) return null;

  return (
    <canvas
      aria-hidden="true"
      className={className}
      key={force2D ? "2d" : "webgl"}
      ref={canvasRef}
    />
  );
}

interface Particle {
  x: number;
  y: number;
  vy: number;
  vx: number;
  size: number;
  alpha: number;
  phase: number;
}

export function RisingStardustCanvas({
  colorRgb,
  count = 44,
  active,
}: {
  readonly colorRgb: string;
  readonly count?: number;
  readonly active: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const makeParticle = (randomY: boolean): Particle => ({
      x: 0.18 + Math.random() * 0.64,
      y: randomY ? Math.random() : 0.76 + Math.random() * 0.22,
      vy: 0.08 + Math.random() * 0.14,
      vx: (Math.random() - 0.5) * 0.025,
      size: 0.75 + Math.random() * 1.5,
      alpha: 0.24 + Math.random() * 0.65,
      phase: Math.random() * Math.PI * 2,
    });

    const particles = Array.from({ length: count }, () => makeParticle(true));
    let rafId = 0;
    let last = performance.now();
    let elapsed = 0;

    const drawFrame = (dt: number) => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(2, Math.floor((rect.width || 280) * dpr));
      const h = Math.max(2, Math.floor((rect.height || 260) * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      elapsed += dt;
      ctx.clearRect(0, 0, w, h);
      for (const p of particles) {
        p.y -= p.vy * dt;
        p.x += (p.vx + Math.sin(elapsed * 1.3 + p.phase) * 0.01) * dt;
        if (p.y < -0.05) {
          Object.assign(p, makeParticle(false));
        }
        const fade = Math.sin(Math.min(1, Math.max(0, p.y / 0.85)) * Math.PI);
        const twinkle = 0.65 + 0.35 * Math.sin(elapsed * 3.5 + p.phase);
        const a = p.alpha * fade * twinkle;
        if (a <= 0.01) continue;
        ctx.fillStyle = `rgba(${colorRgb}, ${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, p.size * (w / 320), 0, Math.PI * 2);
        ctx.fill();
      }
    };

    if (reduceMotion) {
      drawFrame(0);
      return;
    }

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      drawFrame(dt);
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [active, colorRgb, count]);

  return (
    <canvas
      aria-hidden="true"
      className="lxw-particle-canvas"
      ref={canvasRef}
    />
  );
}

export function LaunchpadKeycapVisual({
  compact = false,
}: {
  readonly compact?: boolean;
}) {
  return (
    <div
      aria-hidden="true"
      className={`lxw-obj-launchpad ${compact ? "is-compact" : ""}`}
    >
      <div className="lxw-obj-launchpad-streaks" />
      <div className="lxw-obj-launchpad-cap">
        <div className="lxw-obj-launchpad-ring">
          <div className="lxw-obj-launchpad-mark">
            <LingerXEmblem size={compact ? 14 : 22} />
          </div>
          <span className="lxw-obj-launchpad-word">lingerx</span>
        </div>
      </div>
    </div>
  );
}

export function AfterHoursKeycapsVisual({
  compact = false,
}: {
  readonly compact?: boolean;
}) {
  return (
    <div
      aria-hidden="true"
      className={`lxw-obj-keycaps ${compact ? "is-compact" : ""}`}
    >
      <div className="lxw-mech-key k-back-top">
        <span>23</span>
      </div>
      <div className="lxw-mech-key k-back-right">
        <span>07</span>
      </div>
      <div className="lxw-mech-key k-back-bottom">
        <span>☾</span>
      </div>
      <div className="lxw-mech-key k-hero">
        <LingerXEmblem size={compact ? 14 : 20} />
      </div>
      <div className="lxw-mech-key k-side">
        <span>24h</span>
      </div>
    </div>
  );
}

export function ObsidianFolderVisual({
  active,
  accent = "crimson",
  compact = false,
}: {
  readonly active: boolean;
  readonly accent?: "crimson" | "emerald";
  readonly compact?: boolean;
}) {
  const uid = useId().replace(/:/gu, "");
  const isEmerald = accent === "emerald";
  const rimMid = isEmerald
    ? "rgba(52, 211, 153, 0.78)"
    : "rgba(255, 112, 96, 0.74)";
  const rimEdge = isEmerald
    ? "rgba(16, 185, 129, 0.2)"
    : "rgba(255, 120, 100, 0.18)";
  const backTop = isEmerald ? "#11332a" : "#35191a";
  const particleRgb = isEmerald ? "52, 211, 153" : "255, 118, 102";

  return (
    <div
      aria-hidden="true"
      className={`lxw-obj-folder-stage ${compact ? "is-compact" : ""} ${isEmerald ? "is-emerald" : ""}`}
    >
      <div className="lxw-obj-folder-glow" />
      <RisingStardustCanvas active={active} colorRgb={particleRgb} count={46} />
      <svg className="lxw-obj-folder-svg" fill="none" viewBox="0 0 280 210">
        <defs>
          <linearGradient
            gradientUnits="userSpaceOnUse"
            id={`fldBack_${uid}`}
            x1="140"
            x2="140"
            y1="22"
            y2="178"
          >
            <stop offset="0%" stopColor={backTop} />
            <stop offset="30%" stopColor="#19191d" />
            <stop offset="100%" stopColor="#09090b" />
          </linearGradient>
          <linearGradient
            gradientUnits="userSpaceOnUse"
            id={`fldFront_${uid}`}
            x1="40"
            x2="245"
            y1="54"
            y2="195"
          >
            <stop offset="0%" stopColor="#2b2b31" />
            <stop offset="28%" stopColor="#17171b" />
            <stop offset="72%" stopColor="#0e0e11" />
            <stop offset="100%" stopColor="#070709" />
          </linearGradient>
          <linearGradient
            gradientUnits="userSpaceOnUse"
            id={`fldRim_${uid}`}
            x1="34"
            x2="246"
            y1="58"
            y2="58"
          >
            <stop offset="0%" stopColor={rimEdge} />
            <stop offset="50%" stopColor={rimMid} />
            <stop offset="100%" stopColor={rimEdge} />
          </linearGradient>
          <radialGradient cx="50%" cy="50%" id={`fldFloor_${uid}`} r="50%">
            <stop offset="0%" stopColor="rgba(0,0,0,0.85)" />
            <stop offset="100%" stopColor="rgba(0,0,0,0)" />
          </radialGradient>
        </defs>
        <ellipse
          cx="140"
          cy="192"
          fill={`url(#fldFloor_${uid})`}
          rx="108"
          ry="14"
        />
        <path
          d="M40 42C40 34 46 28 54 28H102C109 28 114 31 118 37L125 46H226C234 46 240 52 240 60V168C240 176 234 182 226 182H54C46 182 40 176 40 168V42Z"
          fill={`url(#fldBack_${uid})`}
          stroke={rimEdge}
          strokeWidth="1.2"
        />
        <rect
          fill={isEmerald ? "rgba(16,185,129,0.22)" : "rgba(255,88,70,0.18)"}
          height="12"
          rx="4"
          width="182"
          x="49"
          y="54"
        />
        <rect
          fill={`url(#fldFront_${uid})`}
          height="126"
          rx="14"
          stroke="rgba(255,255,255,0.08)"
          strokeWidth="1"
          width="212"
          x="34"
          y="60"
        />
        <line
          stroke={`url(#fldRim_${uid})`}
          strokeLinecap="round"
          strokeWidth="1.8"
          x1="46"
          x2="234"
          y1="60.8"
          y2="60.8"
        />
        <g opacity="0.52" transform="translate(140 124) rotate(45)">
          <rect
            fill="#070709"
            height="42"
            rx="7"
            stroke="rgba(255,255,255,0.06)"
            strokeWidth="1.4"
            width="42"
            x="-21"
            y="-21"
          />
          <rect fill="#131317" height="18" rx="3" width="18" x="-9" y="-9" />
          <path
            d="M0 -30V-22M0 22V30M-30 0H-22M22 0H30"
            stroke="#08080a"
            strokeLinecap="round"
            strokeWidth="4"
          />
        </g>
      </svg>
    </div>
  );
}

const MASKED_HOURLY_DOT_COUNTS = [
  5, 7, 6, 8, 9, 7, 6, 8, 10, 9, 7, 8, 9, 7, 6, 8, 10, 9, 8, 7, 6, 8, 7, 5,
] as const;

export function HourlyDotMatrixChart({
  hourlyActivity,
  locale,
  privacy,
  onHoverTick,
}: {
  readonly hourlyActivity: readonly number[];
  readonly locale: string;
  readonly privacy: boolean;
  readonly onHoverTick?: () => void;
}) {
  const [hovered, setHovered] = useState<{
    hour: number;
    value: number;
  } | null>(null);
  const rows = 20;
  const maxVal = Math.max(...hourlyActivity, 1);
  const yTicks = [
    maxVal,
    Math.round(maxVal * 0.66),
    Math.round(maxVal * 0.33),
    0,
  ];
  const visibleHover = privacy ? null : hovered;

  return (
    <div
      className="lxw-dot-matrix-wrap"
      data-privacy-masked={privacy ? "true" : undefined}
    >
      <div aria-hidden="true" className="lxw-dot-matrix-yaxis">
        {yTicks.map((tick, idx) => (
          <span key={idx}>{privacy ? "·" : tick}</span>
        ))}
      </div>
      <div className="lxw-dot-matrix-plot">
        {visibleHover ? (
          <div
            className="lxw-chart-tooltip"
            style={{
              left: `${Math.min(88, Math.max(12, ((visibleHover.hour + 0.5) / 24) * 100))}%`,
            }}
          >
            {formatHourLabel(visibleHover.hour, locale)} ·{" "}
            {redactText(String(visibleHover.value), false)}
          </div>
        ) : null}
        <div className="lxw-dot-matrix-grid">
          {hourlyActivity.map((val, hourIdx) => {
            const activeCount = privacy
              ? (MASKED_HOURLY_DOT_COUNTS[
                  hourIdx % MASKED_HOURLY_DOT_COUNTS.length
                ] ?? 6)
              : val > 0
                ? Math.max(1, Math.round((val / maxVal) * rows))
                : 0;
            const isPeakCol = !privacy && val > 0 && val === maxVal;
            return (
              <div
                className="lxw-dot-col"
                key={hourIdx}
                onMouseEnter={() => {
                  if (privacy) return;
                  setHovered({ hour: hourIdx, value: val });
                  onHoverTick?.();
                }}
                onMouseLeave={() => setHovered(null)}
              >
                {Array.from({ length: rows }, (_, rowIdx) => {
                  const rFromBottom = rows - 1 - rowIdx;
                  const isLit = rFromBottom < activeCount;
                  const isPeakDot =
                    !privacy &&
                    isLit &&
                    isPeakCol &&
                    rFromBottom >= activeCount - 2;
                  return (
                    <span
                      className={`lxw-dot ${isLit ? (privacy ? "is-lit is-masked" : "is-lit") : ""} ${isPeakDot ? "is-peak" : ""}`}
                      key={rowIdx}
                      style={
                        isLit
                          ? ({
                              "--dot-delay": `${hourIdx * 14 + rFromBottom * 8}ms`,
                            } as React.CSSProperties)
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            );
          })}
        </div>
        <div aria-hidden="true" className="lxw-dot-matrix-xaxis">
          <span>{privacy ? "••:••" : "00:00"}</span>
          <span>{privacy ? "••:••" : "12:00"}</span>
          <span>{privacy ? "••:••" : "23:00"}</span>
        </div>
      </div>
    </div>
  );
}

export function WeekdayKeyboardMatrix({
  weekday,
  privacy = false,
}: {
  readonly weekday: number;
  readonly privacy?: boolean;
}) {
  const letters = privacy ? ["•", "•", "•"] : weekdayLetters(weekday);
  const totalCols = 11;
  const totalRows = 5;
  const midRow = 2;
  const startCol = 4;

  const cells: Array<{
    key: string;
    char: string;
    lit: boolean;
    order: number;
  }> = [];
  for (let r = 0; r < totalRows; r++) {
    for (let c = 0; c < totalCols; c++) {
      const lit =
        r === midRow && c >= startCol && c < startCol + letters.length;
      cells.push({
        key: `${r}_${c}`,
        char: lit ? letters[c - startCol]! : "",
        lit,
        order: lit ? c - startCol : 0,
      });
    }
  }

  return (
    <div aria-hidden="true" className="lxw-obj-kb-matrix">
      <div className="lxw-kb-grid">
        {cells.map((cell) => (
          <div
            className={`lxw-kb-cell ${cell.lit ? "is-lit" : ""}`}
            key={cell.key}
            style={
              cell.lit
                ? ({ "--kb-i": cell.order } as React.CSSProperties)
                : undefined
            }
          >
            {cell.char}
          </div>
        ))}
      </div>
    </div>
  );
}

const AGENT_COLORS = [
  "linear-gradient(145deg, #d946ef, #701a75)",
  "linear-gradient(145deg, #ff5545, #7f1d1d)",
  "linear-gradient(145deg, #10b981, #064e3b)",
  "linear-gradient(145deg, #3b82f6, #1e3a8a)",
  "linear-gradient(145deg, #f59e0b, #78350f)",
  "linear-gradient(145deg, #8b5cf6, #3b0764)",
];

export function agentInitials(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  if (parts.length === 0) return "A";
  if (parts.length === 1) {
    return sliceUnicodeCodePoints(parts[0]!, 2).toUpperCase() || "A";
  }
  return (
    `${firstUnicodeChar(parts[0]!)}${firstUnicodeChar(parts[1]!)}`.toUpperCase() ||
    "A"
  );
}

export function AgentBokehOrbit({
  agents,
  privacy,
}: {
  readonly agents: WrappedSummary["crew"]["topAgents"];
  readonly privacy: boolean;
}) {
  const slots = [
    { cls: "b-center", size: 70 },
    { cls: "b-tl", size: 50 },
    { cls: "b-tr", size: 52 },
    { cls: "b-bl", size: 46 },
    { cls: "b-br", size: 48 },
  ];

  const items =
    agents.length > 0
      ? agents.slice(0, 5)
      : [{ id: "am", name: "AM", role: "anotherme", count: 0 }];

  return (
    <div aria-hidden="true" className="lxw-obj-bokeh">
      <div className="lxw-obj-bokeh-rays" />
      {slots.map((slot, idx) => {
        const ag = items[idx];
        if (!ag) return null;
        return (
          <div className={`lxw-bokeh-item ${slot.cls}`} key={ag.id}>
            <span
              className="lxw-agent-orb-tile"
              style={{
                width: `${slot.size}px`,
                height: `${slot.size}px`,
                background: AGENT_COLORS[idx % AGENT_COLORS.length],
              }}
            >
              <span className={privacy ? "lxw-sensitive" : ""}>
                {privacy ? "••" : agentInitials(ag.name)}
              </span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

const MASKED_TIMELINE_BAR_PCTS = [
  38, 46, 42, 52, 48, 40, 50, 44, 54, 46, 42, 48,
] as const;

export function TimelineBarChart({
  labels,
  counts,
  peakIndex,
  period,
  locale,
  privacy,
  onHoverTick,
}: {
  readonly labels: readonly string[];
  readonly counts: readonly number[];
  readonly peakIndex: number;
  readonly period: WrappedPeriod;
  readonly locale: string;
  readonly privacy: boolean;
  readonly onHoverTick?: () => void;
}) {
  const [hovered, setHovered] = useState<{
    index: number;
    label: string;
    value: number;
  } | null>(null);
  const maxVal = Math.max(...counts, 1);
  const visibleHover = privacy ? null : hovered;

  return (
    <div
      className="lxw-month-chart"
      data-privacy-masked={privacy ? "true" : undefined}
    >
      {visibleHover ? (
        <div
          className="lxw-chart-tooltip is-orchid"
          style={{
            left: `${Math.min(88, Math.max(12, ((visibleHover.index + 0.5) / Math.max(counts.length, 1)) * 100))}%`,
          }}
        >
          {visibleHover.label} · {redactText(String(visibleHover.value), false)}
        </div>
      ) : null}
      <div className="lxw-month-bars">
        {counts.map((val, idx) => {
          const pct = privacy
            ? (MASKED_TIMELINE_BAR_PCTS[
                idx % MASKED_TIMELINE_BAR_PCTS.length
              ] ?? 44)
            : val > 0
              ? Math.max(6, Math.round((val / maxVal) * 100))
              : 3;
          const displayLabel = privacy
            ? "••"
            : formatTimelineLabel(
                labels[idx] ?? String(idx + 1),
                period,
                locale,
              );
          const showTickLabel =
            period === "year" ||
            idx === 0 ||
            idx === Math.floor(counts.length / 2) ||
            idx === counts.length - 1;
          return (
            <div
              className={`lxw-month-col ${!privacy && idx === peakIndex && val > 0 ? "is-peak" : ""}`}
              key={idx}
              onMouseEnter={() => {
                if (privacy) return;
                setHovered({ index: idx, label: displayLabel, value: val });
                onHoverTick?.();
              }}
              onMouseLeave={() => setHovered(null)}
            >
              <div className="lxw-month-bar-track">
                <div
                  className={`lxw-month-bar-fill ${privacy ? "is-masked" : ""}`}
                  style={
                    {
                      "--bar-h": `${pct}%`,
                      "--bar-delay": `${idx * 24}ms`,
                    } as React.CSSProperties
                  }
                />
              </div>
              <span
                className={`lxw-month-label ${privacy ? "lxw-sensitive" : ""}`}
              >
                {showTickLabel ? displayLabel : ""}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ObsidianNotebookVisual({
  active,
  compact = false,
}: {
  readonly active: boolean;
  readonly compact?: boolean;
}) {
  const uid = useId().replace(/:/gu, "");
  return (
    <div
      aria-hidden="true"
      className={`lxw-obj-notebook-stage ${compact ? "is-compact" : ""}`}
    >
      <div className="lxw-obj-notebook-beam" />
      <RisingStardustCanvas
        active={active}
        colorRgb="232, 121, 249"
        count={36}
      />
      <svg className="lxw-obj-notebook-svg" fill="none" viewBox="0 0 210 220">
        <defs>
          <linearGradient
            gradientUnits="userSpaceOnUse"
            id={`nbCover_${uid}`}
            x1="56"
            x2="164"
            y1="22"
            y2="188"
          >
            <stop offset="0%" stopColor="#35353c" />
            <stop offset="35%" stopColor="#19191f" />
            <stop offset="100%" stopColor="#0b0b0e" />
          </linearGradient>
          <linearGradient
            gradientUnits="userSpaceOnUse"
            id={`nbSpine_${uid}`}
            x1="158"
            x2="148"
            y1="26"
            y2="196"
          >
            <stop offset="0%" stopColor="#f0abfc" />
            <stop offset="45%" stopColor="#d946ef" />
            <stop offset="100%" stopColor="#6d28d9" />
          </linearGradient>
        </defs>
        <g transform="rotate(9 105 110)">
          <ellipse cx="104" cy="204" fill="rgba(0,0,0,0.72)" rx="58" ry="8" />
          <rect
            fill="#0d0d11"
            height="162"
            rx="7"
            stroke={`url(#nbSpine_${uid})`}
            strokeWidth="1.6"
            width="102"
            x="64"
            y="22"
          />
          <rect fill="#18181f" height="156" rx="5" width="100" x="60" y="26" />
          <rect
            fill="#111116"
            height="160"
            opacity="0.85"
            width="6"
            x="148"
            y="24"
          />
          <rect
            fill={`url(#nbCover_${uid})`}
            height="164"
            rx="7"
            stroke="rgba(255,255,255,0.14)"
            strokeWidth="1"
            width="102"
            x="52"
            y="20"
          />
          <line
            stroke="rgba(255,255,255,0.08)"
            strokeWidth="1.2"
            x1="62"
            x2="62"
            y1="21"
            y2="183"
          />
          <line
            stroke="rgba(255,255,255,0.34)"
            strokeLinecap="round"
            strokeWidth="1.2"
            x1="56"
            x2="150"
            y1="20.6"
            y2="20.6"
          />
        </g>
      </svg>
    </div>
  );
}

export function LocalPurityDotBar({
  ratio,
  hasData,
  privacy = false,
}: {
  readonly ratio: number;
  readonly hasData: boolean;
  readonly privacy?: boolean;
}) {
  const totalDots = 24;
  const filled = privacy
    ? 12
    : hasData
      ? Math.round(Math.min(1, Math.max(0, ratio)) * totalDots)
      : 0;

  return (
    <div
      aria-hidden="true"
      className="lxw-purity-dot-bar"
      data-privacy-masked={privacy ? "true" : undefined}
    >
      {Array.from({ length: totalDots }, (_, idx) => {
        const isLocal = idx < filled;
        const dotState = privacy
          ? isLocal
            ? "is-masked"
            : ""
          : isLocal
            ? "is-local"
            : hasData
              ? "is-cloud"
              : "";
        return (
          <span
            className={`lxw-purity-dot ${dotState}`}
            key={idx}
            style={{ "--dot-i": idx } as React.CSSProperties}
          />
        );
      })}
    </div>
  );
}

export function LiveAnalogClock({
  peakHour,
  privacy = false,
}: {
  readonly peakHour: number;
  readonly privacy?: boolean;
}) {
  const uid = useId().replace(/:/gu, "");
  const hourAngle = privacy ? 0 : ((peakHour % 12) / 12) * 360;
  const ticks = Array.from({ length: 60 }, (_, idx) => idx);

  return (
    <div
      aria-hidden="true"
      className={`lxw-obj-clock ${privacy ? "is-masked" : ""}`}
      data-hour-angle={hourAngle}
    >
      <svg fill="none" viewBox="0 0 200 200">
        <defs>
          <radialGradient cx="42%" cy="32%" id={`clkFace_${uid}`} r="68%">
            <stop offset="0%" stopColor="#303038" />
            <stop offset="55%" stopColor="#141418" />
            <stop offset="100%" stopColor="#070709" />
          </radialGradient>
        </defs>
        <circle
          cx="100"
          cy="100"
          fill={`url(#clkFace_${uid})`}
          r="92"
          stroke="rgba(255,255,255,0.16)"
          strokeWidth="2"
        />
        <circle
          cx="100"
          cy="100"
          r="88"
          stroke="rgba(255,255,255,0.06)"
          strokeWidth="1"
        />
        {ticks.map((i) => {
          const isMajor = i % 5 === 0;
          return (
            <line
              key={i}
              stroke={
                isMajor ? "rgba(255,255,255,0.45)" : "rgba(255,255,255,0.16)"
              }
              strokeWidth={isMajor ? 1.8 : 1}
              transform={`rotate(${i * 6} 100 100)`}
              x1="100"
              x2="100"
              y1={isMajor ? 14 : 17}
              y2={isMajor ? 24 : 21}
            />
          );
        })}
        {/* Hour hand accurately pointing to user's real peakHour */}
        <line
          stroke="#f4f4f7"
          strokeLinecap="round"
          strokeWidth="3.4"
          transform={`rotate(${hourAngle} 100 100)`}
          x1="100"
          x2="100"
          y1="100"
          y2="52"
        />
        {/* Minute hand at :00 */}
        <line
          stroke="#a1a1aa"
          strokeLinecap="round"
          strokeWidth="2.2"
          x1="100"
          x2="100"
          y1="100"
          y2="34"
        />
        <line
          className="lxw-clock-sec-hand"
          stroke="rgba(255,99,99,0.78)"
          strokeLinecap="round"
          strokeWidth="1.2"
          x1="100"
          x2="100"
          y1="112"
          y2="30"
        />
        <circle
          cx="100"
          cy="100"
          fill="#d4d4d8"
          r="4.5"
          stroke="#09090b"
          strokeWidth="1.5"
        />
      </svg>
    </div>
  );
}

export function MechanicalStopwatchVisual({
  paceText,
  privacy,
}: {
  readonly paceText: string;
  readonly privacy: boolean;
}) {
  const uid = useId().replace(/:/gu, "");
  return (
    <div aria-hidden="true" className="lxw-obj-stopwatch">
      <svg fill="none" viewBox="0 0 140 160">
        <defs>
          <radialGradient cx="38%" cy="32%" id={`swBody_${uid}`} r="68%">
            <stop offset="0%" stopColor="#3c3c44" />
            <stop offset="55%" stopColor="#19191f" />
            <stop offset="100%" stopColor="#09090c" />
          </radialGradient>
        </defs>
        <rect
          fill="#2c2c34"
          height="16"
          rx="4"
          stroke="rgba(255,255,255,0.18)"
          strokeWidth="1"
          width="18"
          x="61"
          y="12"
        />
        <rect fill="#23232a" height="10" rx="3" width="30" x="55" y="25" />
        <rect
          fill="#2a2a32"
          height="10"
          rx="3"
          stroke="rgba(255,255,255,0.14)"
          strokeWidth="1"
          transform="rotate(35 98 34)"
          width="14"
          x="98"
          y="34"
        />
        <circle
          cx="70"
          cy="92"
          fill={`url(#swBody_${uid})`}
          r="52"
          stroke="rgba(255,255,255,0.16)"
          strokeWidth="1.6"
        />
        <circle
          cx="70"
          cy="92"
          fill="#101014"
          r="42"
          stroke="rgba(255,255,255,0.08)"
          strokeWidth="1.2"
        />
        <rect
          fill="#070709"
          height="24"
          rx="5"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth="1"
          width="54"
          x="43"
          y="79"
        />
        <text
          className={privacy ? "lxw-sensitive" : ""}
          fill="#d4d4dc"
          fontFamily="ui-monospace,SFMono-Regular,monospace"
          fontSize="12.5"
          letterSpacing="1.2"
          textAnchor="middle"
          x="70"
          y="96"
        >
          {privacy ? "••.•" : paceText}
        </text>
      </svg>
    </div>
  );
}
