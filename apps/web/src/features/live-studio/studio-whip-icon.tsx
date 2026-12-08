import { memo } from "react";

export interface WhipIconProps {
  readonly className?: string;
  readonly size?: number;
}

/**
 * Hand-crafted iconic leather bullwhip vector: braided grip handle, sweeping
 * S-curve lash, and dynamic tip tassel. Uses currentColor for clean Light/Dark
 * parity while optionally accepting an accent class.
 */
export const WhipIcon = memo(function WhipIcon({
  className = "",
  size = 16,
}: WhipIconProps) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      height={size}
      viewBox="0 0 24 24"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* Braided whip handle */}
      <path
        d="M3.4 20.6L8.2 15.8"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="2.8"
      />
      {/* Handle collar ring */}
      <path
        d="M7.3 14.9L9.1 16.7"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.7"
      />
      {/* Sweeping S-curve leather lash */}
      <path
        d="M8.5 15.5C11.2 12.8 11.4 8.2 8.9 6.3C6.8 4.7 4.7 6.8 6.4 8.8C8.3 11 13.7 10.6 16.8 7.5C18.4 5.9 19.6 4.7 20.6 3.8"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.9"
      />
      {/* Sonic crack micro-sparks at whip tip */}
      <path
        d="M19.8 2.2L20.3 3.4M21.8 4.1L20.7 4.6M21.1 2.5L21.9 1.9"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.4"
      />
    </svg>
  );
});

/**
 * Sweeping SVG lash arc + starburst impact spark + comic crack stamp played
 * directly over a desk card when cracked (~520ms).
 */
export function WhipCrackOverlay({
  crackLabel,
  crackSeq,
  reducedMotion,
}: {
  readonly crackLabel: string;
  readonly crackSeq: number;
  readonly reducedMotion: boolean;
}) {
  if (reducedMotion) {
    return (
      <span
        aria-hidden="true"
        className="live-studio-whip-reduced-flash pointer-events-none absolute inset-0 z-30 rounded-xl"
        data-testid="studio-whip-crack-fx"
        key={crackSeq}
      />
    );
  }

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-30 overflow-visible"
      data-testid="studio-whip-crack-fx"
      key={crackSeq}
    >
      <svg
        className="absolute -top-3 -right-2 h-24 w-36 overflow-visible"
        fill="none"
        viewBox="0 0 144 96"
        xmlns="http://www.w3.org/2000/svg"
      >
        {/* Outer warm glow trail */}
        <path
          className="live-studio-whip-lash-glow"
          d="M138 10C114 4 92 22 78 38C64 54 44 62 24 44C14 35 28 24 44 36C56 45 50 62 34 68"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Crisp leather lash arc */}
        <path
          className="live-studio-whip-lash-core"
          d="M138 10C114 4 92 22 78 38C64 54 44 62 24 44C14 35 28 24 44 36C56 45 50 62 34 68"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* Impact starburst rays at the lash tip */}
        <g className="live-studio-whip-spark" transform="translate(32 68)">
          <line x1="0" x2="0" y1="-13" y2="-6" />
          <line x1="0" x2="0" y1="6" y2="12" />
          <line x1="-13" x2="-6" y1="0" y2="0" />
          <line x1="6" x2="13" y1="0" y2="0" />
          <line x1="-9" x2="-4" y1="-9" y2="-4" />
          <line x1="4" x2="9" y1="4" y2="9" />
          <line x1="9" x2="4" y1="-9" y2="-4" />
          <line x1="-4" x2="-9" y1="4" y2="9" />
          <circle cx="0" cy="0" r="2.8" />
        </g>
      </svg>

      {/* Crisp comic crack stamp */}
      <span className="live-studio-whip-stamp">{crackLabel}</span>
    </div>
  );
}
