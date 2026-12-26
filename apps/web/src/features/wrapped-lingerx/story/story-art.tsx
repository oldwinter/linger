import type { CSSProperties } from "react";

import type { WrappedDeviceKind, WrappedModelFamily } from "../wrapped-model";
import type { VectorMark } from "./story-scene";

/** Self-contained monochrome geometric marks for each model family. */
export const FAMILY_MARKS: Readonly<Record<WrappedModelFamily, VectorMark>> = {
  // Local hardware core chip mark
  local: {
    x: 0,
    y: 0,
    w: 24,
    h: 24,
    paths: [
      {
        d: "M7 5H17A2 2 0 0 1 19 7V17A2 2 0 0 1 17 19H7A2 2 0 0 1 5 17V7A2 2 0 0 1 7 5ZM9 9V15H15V9H9Z",
        fillRule: "evenodd",
      },
      {
        d: "M9 1H11V4H9V1ZM13 1H15V4H13V1ZM9 20H11V23H9V20ZM13 20H15V23H13V20ZM1 9H4V11H1V9ZM1 13H4V15H1V13ZM20 9H23V11H20V9ZM20 13H23V15H20V13Z",
      },
    ],
  },
  // Sunburst spark mark
  claude: {
    x: 0,
    y: 0,
    w: 24,
    h: 24,
    paths: [
      {
        d: "M12 1.5L13.7 8.4L19.4 4.6L15.6 10.3L22.5 12L15.6 13.7L19.4 19.4L13.7 15.6L12 22.5L10.3 15.6L4.6 19.4L8.4 13.7L1.5 12L8.4 10.3L4.6 4.6L10.3 8.4L12 1.5Z",
      },
    ],
  },
  // Geometric hex-ring knot
  openai: {
    x: 0,
    y: 0,
    w: 24,
    h: 24,
    paths: [
      {
        d: "M12 2L20.7 7V17L12 22L3.3 17V7L12 2ZM12 5.8L6.6 8.9V15.1L12 18.2L17.4 15.1V8.9L12 5.8Z",
        fillRule: "evenodd",
      },
      {
        d: "M12 8.8L14.8 10.4V13.6L12 15.2L9.2 13.6V10.4L12 8.8Z",
      },
    ],
  },
  // Four-point star
  gemini: {
    x: 0,
    y: 0,
    w: 24,
    h: 24,
    paths: [
      {
        d: "M12 1C12.8 6.8 17.2 11.2 23 12C17.2 12.8 12.8 17.2 12 23C11.2 17.2 6.8 12.8 1 12C6.8 11.2 11.2 6.8 12 1Z",
      },
    ],
  },
  // Orbit dot cluster
  other: {
    x: 0,
    y: 0,
    w: 24,
    h: 24,
    paths: [
      {
        d: "M12 4A8 8 0 1 1 12 20A8 8 0 1 1 12 4ZM12 8A4 4 0 1 0 12 16A4 4 0 1 0 12 8Z",
        fillRule: "evenodd",
      },
    ],
  },
};

export function FamilyLogo({
  family,
  style,
}: {
  readonly family: WrappedModelFamily;
  readonly style?: CSSProperties;
}) {
  const mark = FAMILY_MARKS[family];
  return (
    <svg
      aria-hidden="true"
      fill="currentColor"
      style={{ width: "1em", height: "1em", flex: "none", ...style }}
      viewBox={`${mark.x} ${mark.y} ${mark.w} ${mark.h}`}
    >
      {mark.paths.map((p) => (
        <path d={p.d} fillRule={p.fillRule} key={p.d} />
      ))}
    </svg>
  );
}

/* ==========================================================================
   Engraved Compute / Token Stack Art (inspired by CashStack engraving craft)
   ========================================================================== */

const STACK_ART = {
  paperLight: "#DCF2E4",
  paperMid: "#C3E5D0",
  paperDark: "#9ECBAE",
  leafLight: "#C7E6D3",
  leafMid: "#A5D2B8",
  leafShade: "#86BA9D",
  line: "#134E38",
  ink: "#0B402D",
  sealFill: "#0D4833",
  sealInk: "#ECFAF2",
  bandTop: "#F8EBC9",
  bandFront: "#E4CF9D",
  bandFrontShade: "#D2B87F",
  bandEdge: "#B89A58",
  bandShadow: "rgba(5,30,21,.28)",
  restPaperLight: "#6E8B80",
  restPaperMid: "#59756B",
  restPaperDark: "#455E55",
  restLeafLight: "#5B766C",
  restLeafMid: "#496259",
  restLeafShade: "#3B524A",
  restLine: "#182D26",
  restInk: "#D9EBE4",
  restSealFill: "#203830",
} as const;

const STACK_JITTER = [
  0, 0.7, -0.5, 0.4, -0.8, 0.6, -0.3, 0.5, -0.6, 0.3,
] as const;

export function ComputeStackArt({
  id,
  layers,
  badgeSymbol,
  muted = false,
}: {
  readonly id: string;
  readonly layers: number;
  readonly badgeSymbol: string;
  readonly muted?: boolean;
}) {
  const step = 5;
  const faceH = 74;
  const pad = 4;
  const safeLayers = Math.max(2, Math.min(26, layers));
  const stackH = safeLayers * step;
  const totalH = faceH + stackH + pad * 2;
  const line = muted ? STACK_ART.restLine : STACK_ART.line;
  const ink = muted ? STACK_ART.restInk : STACK_ART.ink;
  const sealFill = muted ? STACK_ART.restSealFill : STACK_ART.sealFill;
  const showBand = !muted && safeLayers >= 6;
  const paperGrad = `lxw-stack-paper-${id}`;
  const leafGrad = `lxw-stack-leaf-${id}`;
  const bandGrad = `lxw-stack-band-${id}`;

  return (
    <svg
      aria-hidden="true"
      style={{ display: "block", width: "100%", maxWidth: 248, height: "auto" }}
      viewBox={`0 0 220 ${totalH}`}
    >
      <defs>
        <linearGradient id={paperGrad} x1="0%" x2="100%" y1="0%" y2="100%">
          <stop
            offset="0%"
            stopColor={muted ? STACK_ART.restPaperLight : STACK_ART.paperLight}
          />
          <stop
            offset="55%"
            stopColor={muted ? STACK_ART.restPaperMid : STACK_ART.paperMid}
          />
          <stop
            offset="100%"
            stopColor={muted ? STACK_ART.restPaperDark : STACK_ART.paperDark}
          />
        </linearGradient>
        <linearGradient id={leafGrad} x1="0%" x2="100%" y1="0%" y2="0%">
          <stop
            offset="0%"
            stopColor={muted ? STACK_ART.restLeafShade : STACK_ART.leafShade}
          />
          <stop
            offset="18%"
            stopColor={muted ? STACK_ART.restLeafLight : STACK_ART.leafLight}
          />
          <stop
            offset="82%"
            stopColor={muted ? STACK_ART.restLeafMid : STACK_ART.leafMid}
          />
          <stop
            offset="100%"
            stopColor={muted ? STACK_ART.restLeafShade : STACK_ART.leafShade}
          />
        </linearGradient>
        <linearGradient id={bandGrad} x1="0%" x2="0%" y1="0%" y2="100%">
          <stop offset="0%" stopColor={STACK_ART.bandFront} />
          <stop offset="100%" stopColor={STACK_ART.bandFrontShade} />
        </linearGradient>
      </defs>

      {Array.from({ length: safeLayers }, (_, idx) => {
        const y = pad + stackH - idx * step;
        const dx = STACK_JITTER[idx % STACK_JITTER.length]!;
        return (
          <rect
            fill={`url(#${leafGrad})`}
            height={faceH}
            key={idx}
            rx="7"
            stroke={line}
            strokeOpacity="0.88"
            strokeWidth="1.05"
            width="208"
            x={6 + dx}
            y={y}
          />
        );
      })}

      <g transform={`translate(0, ${pad})`}>
        <rect
          fill={`url(#${paperGrad})`}
          height={faceH}
          rx="7"
          stroke={line}
          strokeWidth="1.6"
          width="208"
          x="6"
          y="0"
        />
        <rect
          fill="none"
          height={faceH - 12}
          rx="4"
          stroke={ink}
          strokeOpacity="0.72"
          strokeWidth="1.4"
          width="196"
          x="12"
          y="6"
        />
        <rect
          fill="none"
          height={faceH - 19}
          rx="2.5"
          stroke={ink}
          strokeOpacity="0.42"
          strokeWidth="0.75"
          width="189"
          x="15.5"
          y="9.5"
        />
        {[22, 27, 32, 37, 42, 47, 52].map((ly) => (
          <line
            key={ly}
            stroke={ink}
            strokeOpacity="0.14"
            strokeWidth="0.55"
            x1="28"
            x2="192"
            y1={ly}
            y2={ly}
          />
        ))}
        {[
          [24, 18],
          [196, 18],
          [24, faceH - 18],
          [196, faceH - 18],
        ].map(([cx, cy]) => (
          <g key={`${cx}-${cy}`}>
            <ellipse
              cx={cx}
              cy={cy}
              fill={muted ? STACK_ART.restPaperLight : STACK_ART.paperLight}
              rx="8.5"
              ry="6"
              stroke={ink}
              strokeOpacity="0.65"
              strokeWidth="1"
            />
            <text
              fill={ink}
              fontFamily="ui-sans-serif, system-ui, sans-serif"
              fontSize="8.5"
              fontWeight="800"
              textAnchor="middle"
              x={cx}
              y={cy! + 3.2}
            >
              {badgeSymbol}
            </text>
          </g>
        ))}
        <circle
          cx="54"
          cy={faceH / 2}
          fill="none"
          r="9"
          stroke={ink}
          strokeDasharray="2 1.5"
          strokeOpacity="0.45"
          strokeWidth="1"
        />
        <circle
          cx="164"
          cy="43"
          fill="none"
          r="7.5"
          stroke={ink}
          strokeOpacity="0.42"
          strokeWidth="1"
        />
        <ellipse
          cx="110"
          cy={faceH / 2}
          fill={muted ? STACK_ART.restPaperLight : STACK_ART.paperLight}
          rx="22"
          ry="18"
          stroke={ink}
          strokeOpacity="0.6"
          strokeWidth="1.2"
        />
        <ellipse cx="110" cy={faceH / 2} fill={sealFill} rx="17" ry="13.5" />
        <text
          fill={STACK_ART.sealInk}
          fontFamily="ui-sans-serif, system-ui, sans-serif"
          fontSize="16"
          fontWeight="800"
          textAnchor="middle"
          x="110"
          y={faceH / 2 + 5.5}
        >
          {badgeSymbol}
        </text>
      </g>

      {showBand ? (
        <g>
          <rect
            fill={STACK_ART.bandShadow}
            height={faceH + stackH}
            rx="2"
            width="42"
            x="89"
            y={pad}
          />
          <rect
            fill={STACK_ART.bandTop}
            height={faceH + 0.5}
            rx="1.5"
            stroke={STACK_ART.bandEdge}
            strokeWidth="1.1"
            width="36"
            x="92"
            y={pad - 0.5}
          />
          <rect
            fill={`url(#${bandGrad})`}
            height={stackH + 0.5}
            rx="1"
            stroke={STACK_ART.bandEdge}
            strokeWidth="1.1"
            width="36"
            x="92"
            y={pad + faceH}
          />
          <line
            stroke={STACK_ART.bandEdge}
            strokeWidth="1.3"
            x1="92.5"
            x2="127.5"
            y1={pad + faceH}
            y2={pad + faceH}
          />
          <text
            fill={STACK_ART.ink}
            fontFamily="ui-sans-serif, system-ui, sans-serif"
            fontSize="14"
            fontWeight="800"
            textAnchor="middle"
            x="110"
            y={pad + faceH / 2 + 5}
          >
            {badgeSymbol}
          </text>
        </g>
      ) : null}
    </svg>
  );
}

/* ==========================================================================
   Connected Device Vector Art with LED Pixel-Grid Screen (MachineArt)
   ========================================================================== */

interface DeviceShape {
  readonly width: number;
  readonly height: number;
  readonly screen: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly columns: number;
  readonly rows: number;
  readonly body: string;
  readonly accentDot?: {
    readonly cx: number;
    readonly cy: number;
    readonly r: number;
  };
}

const DESKTOP_SHAPE: DeviceShape = {
  width: 260,
  height: 212,
  screen: { x: 13, y: 13, width: 234, height: 139 },
  columns: 12,
  rows: 10,
  body: "M12 0H248A12 12 0 0 1 260 12V158A12 12 0 0 1 248 170H157L162 198H184A7 7 0 0 1 184 212H76A7 7 0 0 1 76 198H98L103 170H12A12 12 0 0 1 0 158V12A12 12 0 0 1 12 0Z",
};

const LAPTOP_SHAPE: DeviceShape = {
  width: 300,
  height: 186,
  screen: { x: 48, y: 12, width: 204, height: 140 },
  columns: 12,
  rows: 10,
  body: "M48 0H252A12 12 0 0 1 264 12V164H300V169A17 17 0 0 1 283 186H17A17 17 0 0 1 0 169V164H36V12A12 12 0 0 1 48 0Z",
};

const SERVER_SHAPE: DeviceShape = {
  width: 138,
  height: 212,
  screen: { x: 13, y: 13, width: 112, height: 150 },
  columns: 6,
  rows: 9,
  body: "M12 0H126A12 12 0 0 1 138 12V194A12 12 0 0 1 126 206H122V212H104V206H34V212H16V206H12A12 12 0 0 1 0 194V12A12 12 0 0 1 12 0Z",
  accentDot: { cx: 113, cy: 184, r: 6.5 },
};

const MOBILE_SHAPE: DeviceShape = {
  width: 114,
  height: 212,
  screen: { x: 11, y: 18, width: 92, height: 164 },
  columns: 6,
  rows: 10,
  body: "M18 0H96A18 18 0 0 1 114 18V194A18 18 0 0 1 96 212H18A18 18 0 0 1 0 194V18A18 18 0 0 1 18 0Z",
  accentDot: { cx: 57, cy: 196, r: 5.5 },
};

const DEVICE_SHAPES: Readonly<Record<WrappedDeviceKind, DeviceShape>> = {
  desktop: DESKTOP_SHAPE,
  laptop: LAPTOP_SHAPE,
  server: SERVER_SHAPE,
  mobile: MOBILE_SHAPE,
};

export function deviceAspect(kind: WrappedDeviceKind): number {
  const s = DEVICE_SHAPES[kind];
  return s.width / s.height;
}

export function DevicePixelArt({
  kind,
  lit,
  height,
  delayMs,
}: {
  readonly kind: WrappedDeviceKind;
  readonly lit: number;
  readonly height: number;
  readonly delayMs: number;
}) {
  const shape = DEVICE_SHAPES[kind];
  const { width, height: tall, screen, columns, rows, body, accentDot } = shape;
  const cells = columns * rows;
  const clamped = Math.max(0, Math.min(1, lit));
  const litCells =
    clamped >= 0.995
      ? cells
      : Math.min(
          cells - 1,
          Math.max(clamped > 0 ? 1 : 0, Math.round(clamped * cells)),
        );
  const cw = screen.width / columns;
  const ch = screen.height / rows;
  const safeH = Math.max(36, height);

  return (
    <svg
      aria-hidden="true"
      height={safeH}
      style={{ flex: "none", maxWidth: "100%" }}
      viewBox={`0 0 ${width} ${tall}`}
      width={(safeH * width) / tall}
    >
      <path d={body} fill="var(--lxw-h-ink)" />
      <rect
        fill="var(--lxw-h-bg)"
        height={screen.height}
        rx="3"
        width={screen.width}
        x={screen.x}
        y={screen.y}
      />
      {Array.from({ length: cells }, (_, index) => {
        const row = Math.floor(index / columns);
        const col = index % columns;
        const x = screen.x + col * cw + 1.2;
        const y = screen.y + screen.height - (row + 1) * ch + 1.2;
        const isLit = index < litCells;
        return (
          <rect
            className={isLit ? "lxw-h-lit" : undefined}
            fill={isLit ? "var(--lxw-h-accent)" : "var(--lxw-h-ink)"}
            height={Math.max(1, ch - 2.4)}
            key={index}
            opacity={isLit ? undefined : 0.16}
            rx="1.5"
            style={
              isLit
                ? ({ "--d": `${delayMs + row * 55}ms` } as CSSProperties)
                : undefined
            }
            width={Math.max(1, cw - 2.4)}
            x={x}
            y={y}
          />
        );
      })}
      {accentDot ? (
        <circle
          cx={accentDot.cx}
          cy={accentDot.cy}
          fill="var(--lxw-h-bg)"
          r={accentDot.r}
        />
      ) : null}
    </svg>
  );
}
