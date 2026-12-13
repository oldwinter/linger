import type { CSSProperties } from "react";

/**
 * Shared token-based styles for Crew surfaces. Keeping bespoke color-mix
 * gradients and semantic jade accents in inline styles inside the lazy Crew
 * chunk preserves Town Light / Town Dark parity while keeping Initial CSS at
 * 0 bytes of added Tailwind utility weight.
 */
export const CREW_HERO_SURFACE_STYLE: CSSProperties = {
  background:
    "linear-gradient(120deg, color-mix(in srgb, var(--town-lake-700) 9%, var(--app-surface)), color-mix(in srgb, var(--app-brand-amber) 9%, var(--app-surface)))",
  borderColor:
    "color-mix(in srgb, var(--town-lake-700) 20%, var(--app-border))",
};

export const CREW_CARD_SURFACE_STYLE: CSSProperties = {
  background:
    "linear-gradient(120deg, color-mix(in srgb, var(--town-lake-700) 8%, var(--app-surface)), color-mix(in srgb, var(--app-brand-amber) 7%, var(--app-surface)))",
  borderColor:
    "color-mix(in srgb, var(--town-lake-700) 22%, var(--app-border))",
};

export const CREW_JADE_TEXT_STYLE: CSSProperties = {
  color: "var(--town-lake-700)",
};

export const CREW_JADE_DOT_STYLE: CSSProperties = {
  backgroundColor: "var(--town-lake-700)",
};

export const CREW_JADE_ACTIVE_TAB_STYLE: CSSProperties = {
  backgroundColor:
    "color-mix(in srgb, var(--town-lake-700) 10%, var(--app-surface))",
  boxShadow:
    "inset 0 0 0 1px color-mix(in srgb, var(--town-lake-700) 28%, transparent)",
  color: "var(--town-lake-700)",
};

export const CREW_JADE_BADGE_STYLE: CSSProperties = {
  backgroundColor: "color-mix(in srgb, var(--town-lake-700) 11%, transparent)",
  color: "var(--town-lake-700)",
};

export const CREW_JADE_NODE_STYLE: CSSProperties = {
  borderColor: "color-mix(in srgb, var(--town-lake-700) 32%, transparent)",
  color: "var(--town-lake-700)",
};

export const CREW_JADE_DIVIDER_STYLE: CSSProperties = {
  borderColor: "color-mix(in srgb, var(--town-lake-700) 18%, transparent)",
};

export const CREW_JADE_NOTICE_STYLE: CSSProperties = {
  borderLeftColor: "var(--town-lake-700)",
};

export const CREW_DISCLOSURE_TOGGLE_CLASS =
  "-ml-1.5 inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none";

export const CREW_TEXT_INPUT_CLASS =
  "w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export const CREW_WARNING_BANNER_CLASS =
  "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) p-3 text-xs text-foreground";

export const CREW_PETAL_SELECTED_STYLE: CSSProperties = {
  fill: "color-mix(in srgb, var(--town-lake-700) 22%, var(--app-surface))",
  stroke: "var(--town-lake-700)",
  strokeWidth: 2,
};

export const CREW_PETAL_OBSERVED_STYLE: CSSProperties = {
  fill: "color-mix(in srgb, var(--app-brand-amber) 12%, var(--app-surface))",
  stroke: "color-mix(in srgb, var(--app-border) 90%, transparent)",
  strokeWidth: 1.4,
};

export const CREW_PETAL_INSUFFICIENT_STYLE: CSSProperties = {
  fill: "var(--app-surface)",
  stroke: "color-mix(in srgb, var(--app-border) 85%, transparent)",
  strokeDasharray: "3 3",
  strokeWidth: 1.2,
};

export const CREW_AREA_CHIP_SELECTED_STYLE: CSSProperties = {
  backgroundColor:
    "color-mix(in srgb, var(--town-lake-700) 11%, var(--app-surface))",
  borderColor: "color-mix(in srgb, var(--town-lake-700) 48%, transparent)",
};
