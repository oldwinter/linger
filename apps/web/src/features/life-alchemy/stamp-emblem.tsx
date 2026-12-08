import type { LifeTicketStampKind } from "./queries";

/** Minimal inline woodcut-style postmark emblem rendered via currentColor. */
export function StampEmblem({
  kind,
  size = 44,
  monthCode,
  className = "",
}: {
  kind: LifeTicketStampKind;
  size?: number;
  monthCode?: string;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={`life-alchemy-stamp life-alchemy-stamp--${kind} ${className}`.trim()}
      fill="none"
      height={size}
      viewBox="0 0 56 56"
      width={size}
    >
      <circle
        cx="28"
        cy="28"
        r="25"
        stroke="currentColor"
        strokeDasharray="2.5 2"
        strokeWidth="1.4"
      />
      <circle cx="28" cy="28" r="20.5" stroke="currentColor" strokeWidth="1" />
      <g
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.55"
        transform={monthCode ? "translate(0 -2.6)" : undefined}
      >
        {renderStampGlyph(kind)}
      </g>
      {monthCode ? (
        <text
          fill="currentColor"
          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
          fontSize="5.2"
          fontWeight="600"
          letterSpacing="0.35"
          textAnchor="middle"
          x="28"
          y="40.8"
        >
          {monthCode}
        </text>
      ) : null}
    </svg>
  );
}

function renderStampGlyph(kind: LifeTicketStampKind) {
  switch (kind) {
    case "compass":
      return (
        <>
          <circle cx="28" cy="24.5" r="8.5" />
          <polygon
            fill="currentColor"
            fillOpacity="0.22"
            points="28,18.2 30.8,24.5 28,30.8 25.2,24.5"
          />
          <circle cx="28" cy="24.5" fill="currentColor" r="1.1" />
        </>
      );
    case "lantern":
      return (
        <>
          <path d="M24 16.5h8" />
          <rect height="12.5" rx="4.2" width="10.5" x="22.75" y="18.5" />
          <path d="M28 18.5v12.5" />
          <path d="M24.5 33.2h7" />
          <path d="M18.5 24.5h1.8M35.7 24.5h1.8" />
        </>
      );
    case "sprout":
      return (
        <>
          <path d="M28 33.5V22.5" />
          <path d="M28 26.5c-4.8 0-7.6-2.7-7.6-6.5 3.9 0 6.8 2 7.6 6.5Z" />
          <path d="M28 24.2c4.4 0 7-2.4 7-5.8-3.6 0-6.2 1.8-7 5.8Z" />
          <path d="M22.5 33.5h11" />
        </>
      );
    case "archive":
      return (
        <>
          <rect height="4.2" rx="1" width="16.5" x="19.75" y="17.5" />
          <path d="M21.2 21.7h13.6v9.6a1.4 1.4 0 0 1-1.4 1.4H22.6a1.4 1.4 0 0 1-1.4-1.4v-9.6Z" />
          <path d="M25.4 26.2h5.2" />
        </>
      );
    case "spark":
      return (
        <>
          <path d="M28 15.8l2.1 6.5 6.5 2.1-6.5 2.1-2.1 6.5-2.1-6.5-6.5-2.1 6.5-2.1L28 15.8Z" />
          <circle cx="35.6" cy="18.2" fill="currentColor" r="0.9" />
        </>
      );
    case "paper":
    default:
      return (
        <>
          <path d="M21.5 16.8h9.5l3.5 3.5v12.5h-13V16.8Z" />
          <path d="M31 16.8v3.5h3.5" />
          <path d="M24.2 24h7.2M24.2 27.6h5.4" />
        </>
      );
  }
}
