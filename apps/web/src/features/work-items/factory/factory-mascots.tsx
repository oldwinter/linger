import { useId, type CSSProperties } from "react";

import { mascotBodyPath } from "./factory-mascot-dom";
import type { FactoryMascotPersona } from "./factory-model";

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Brand identity tile mark aligned with DESIGN.md Section 2.4. */
export function FactoryBrandMarkSvg() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height="18"
      viewBox="0 0 24 24"
      width="18"
    >
      <path
        d="M7.2 5.4V15.6C7.2 17.5 8.7 19 10.6 19H17.4"
        stroke="var(--lx-brand-stroke)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2.7"
      />
      <circle cx="16.5" cy="8.2" fill="var(--lx-brand-orb)" r="3.1" />
    </svg>
  );
}

/** Miniature laptop prop perched beside actively working mascots. */
export function FactoryMiniLaptopSvg() {
  return (
    <svg
      aria-hidden="true"
      className="lx-mini-laptop"
      fill="none"
      viewBox="0 0 20 15"
    >
      <rect
        fill="var(--lx-laptop-body)"
        height="9"
        rx="1.8"
        stroke="var(--lx-laptop-rim)"
        strokeWidth="1.2"
        width="14"
        x="3"
        y="2"
      />
      <path
        d="M6 5.5 H11 M6 8 H13"
        stroke="var(--lx-laptop-code)"
        strokeLinecap="round"
        strokeWidth="1.1"
      />
      <path
        d="M1 12.2 H19"
        stroke="var(--lx-laptop-base)"
        strokeLinecap="round"
        strokeWidth="2"
      />
    </svg>
  );
}

/** Sweeping magnifying-glass loupe prop perched beside reviewing mascots. */
export function FactoryMiniLoupeSvg() {
  return (
    <svg
      aria-hidden="true"
      className="lx-mini-loupe"
      fill="none"
      viewBox="0 0 22 22"
    >
      <circle
        cx="9.5"
        cy="9.5"
        fill="var(--lx-loupe-lens)"
        r="5.5"
        stroke="var(--lx-loupe-rim)"
        strokeWidth="2.1"
      />
      <path
        d="M13.8 13.8 L19 19"
        stroke="var(--lx-loupe-handle)"
        strokeLinecap="round"
        strokeWidth="2.6"
      />
      <path
        d="M7.2 7.5 C8 6.6 9.5 6.4 10.5 6.8"
        stroke="var(--lx-loupe-glint)"
        strokeLinecap="round"
        strokeWidth="1.3"
      />
    </svg>
  );
}

/**
 * Soft-3D SVG mascot whose gradients and details resolve purely from scoped
 * CSS custom properties in `library-surface.css` (`data-mascot-tone`).
 */
export function FactoryMascotSvg({
  blinkDelaySec = 0,
  lookX = 0,
  lookY = 0,
  persona,
  size = 40,
}: {
  blinkDelaySec?: number;
  lookX?: number;
  lookY?: number;
  persona: FactoryMascotPersona;
  size?: number;
}) {
  const reactId = useId();
  const gradId = `lx-grad-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const px = clamp(lookX, -2.2, 2.2);
  const py = clamp(lookY, -1.8, 1.8);
  const bodyPath = mascotBodyPath(persona.shape);
  const eyeStyle = {
    "--blink-delay": `${blinkDelaySec.toFixed(2)}s`,
  } as CSSProperties;

  return (
    <svg
      aria-hidden="true"
      className="lx-mascot-svg"
      data-dark-eyes={persona.darkEyes ? "true" : undefined}
      data-mascot-tone={persona.tone}
      fill="none"
      height={size}
      viewBox="0 0 64 64"
      width={size}
    >
      <defs>
        <radialGradient cx="35%" cy="28%" id={gradId} r="72%">
          <stop offset="0%" stopColor="var(--lx-mascot-light)" />
          <stop offset="56%" stopColor="var(--lx-mascot-main)" />
          <stop offset="100%" stopColor="var(--lx-mascot-dark)" />
        </radialGradient>
      </defs>
      <ellipse
        cx="32"
        cy="57.5"
        fill="var(--lx-mascot-shadow)"
        rx="15"
        ry="3.2"
      />
      {bodyPath ? (
        <path d={bodyPath} fill={`url(#${gradId})`} />
      ) : (
        <rect
          fill={`url(#${gradId})`}
          height="40"
          rx="14"
          width="44"
          x="10"
          y="14"
        />
      )}
      <ellipse
        cx="25"
        cy="22"
        fill="var(--lx-mascot-specular)"
        rx="7"
        ry="3.6"
        transform="rotate(-18 25 22)"
      />
      {persona.acc === "crown" ? (
        <path
          d="M22 15 L24 6 L31 11 L35 5 L39 11 L45 7 L43 16 Z"
          fill="var(--lx-acc-crown)"
          stroke="var(--lx-acc-crown-stroke)"
          strokeLinejoin="round"
          strokeWidth="1.2"
        />
      ) : null}
      {persona.acc === "cap" ? (
        <>
          <path
            d="M17 21 C20 11 42 11 47 19 L55 21 C56 22 55 24 52 24 L17 22 Z"
            fill="var(--lx-acc-cap)"
          />
          <path
            d="M22 15 C28 11 38 11 43 16"
            fill="none"
            stroke="var(--lx-acc-cap-hi)"
            strokeLinecap="round"
            strokeWidth="2"
          />
        </>
      ) : null}
      {persona.acc === "bow" ? (
        <>
          <path
            d="M25 13 C20 8 16 14 22 17 Z M39 13 C44 8 48 14 42 17 Z"
            fill="var(--lx-acc-bow)"
          />
          <circle cx="32" cy="14.5" fill="var(--lx-acc-bow-dot)" r="3" />
        </>
      ) : null}
      {persona.acc === "leaf" ? (
        <path
          d="M32 12 C32 6 39 4 43 6 C41 11 36 13 32 12 Z"
          fill="var(--lx-acc-leaf)"
        />
      ) : null}
      {persona.acc === "antenna" ? (
        <>
          <path
            d="M32 13 L32 6"
            stroke="var(--lx-mascot-dark)"
            strokeLinecap="round"
            strokeWidth="2.4"
          />
          <circle cx="32" cy="5.5" fill="var(--lx-mascot-light)" r="3.2" />
        </>
      ) : null}
      {persona.acc === "halo" ? (
        <ellipse
          cx="32"
          cy="8.5"
          fill="none"
          rx="11"
          ry="3.2"
          stroke="var(--lx-acc-halo)"
          strokeWidth="2.2"
        />
      ) : null}
      {persona.acc === "tuft" ? (
        <path
          d="M28 12 L31 5 L35 11 L39 7 L37 14"
          fill="none"
          stroke="var(--lx-acc-tuft)"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2.5"
        />
      ) : null}
      {persona.acc === "shades" ? (
        <g transform={`translate(${px * 0.7}, ${py * 0.6})`}>
          <rect
            fill="var(--lx-acc-shades)"
            height="9.5"
            rx="3.2"
            width="14"
            x="16"
            y="27"
          />
          <rect
            fill="var(--lx-acc-shades)"
            height="9.5"
            rx="3.2"
            width="14"
            x="34"
            y="27"
          />
          <path
            d="M30 30.5 L34 30.5"
            stroke="var(--lx-acc-shades)"
            strokeWidth="2.4"
          />
          <path
            d="M19 30 L24 30"
            stroke="var(--lx-acc-shades-glint)"
            strokeLinecap="round"
            strokeWidth="1.6"
          />
          <path
            d="M37 30 L42 30"
            stroke="var(--lx-acc-shades-glint)"
            strokeLinecap="round"
            strokeWidth="1.6"
          />
        </g>
      ) : persona.acc === "glasses" ? (
        <g className="lx-eye-group" style={eyeStyle}>
          <circle
            cx={25 + px}
            cy={33 + py}
            fill="var(--lx-acc-glasses-lens)"
            r="4.5"
            stroke="var(--lx-acc-glasses-rim)"
            strokeWidth="2"
          />
          <circle
            cx={39 + px}
            cy={33 + py}
            fill="var(--lx-acc-glasses-lens)"
            r="4.5"
            stroke="var(--lx-acc-glasses-rim)"
            strokeWidth="2"
          />
          <path
            d="M29.5 33 L34.5 33"
            stroke="var(--lx-acc-glasses-rim)"
            strokeWidth="1.8"
          />
          <ellipse
            cx={25 + px}
            cy={33 + py}
            fill="var(--lx-mascot-eye)"
            rx="1.6"
            ry="2.2"
          />
          <ellipse
            cx={39 + px}
            cy={33 + py}
            fill="var(--lx-mascot-eye)"
            rx="1.6"
            ry="2.2"
          />
        </g>
      ) : (
        <g className="lx-eye-group" style={eyeStyle}>
          <ellipse
            cx={25.5 + px}
            cy={33 + py}
            fill="var(--lx-mascot-eye)"
            rx="3.1"
            ry="4.4"
          />
          <ellipse
            cx={38.5 + px}
            cy={33 + py}
            fill="var(--lx-mascot-eye)"
            rx="3.1"
            ry="4.4"
          />
          <circle
            cx={26.2 + px * 1.15}
            cy={32 + py * 1.1}
            fill="var(--lx-mascot-pupil)"
            r="1.2"
          />
          <circle
            cx={39.2 + px * 1.15}
            cy={32 + py * 1.1}
            fill="var(--lx-mascot-pupil)"
            r="1.2"
          />
        </g>
      )}
    </svg>
  );
}
