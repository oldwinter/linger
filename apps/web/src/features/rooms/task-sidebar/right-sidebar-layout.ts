import type { CSSProperties } from "react";

/**
 * Shared Town Atelier layout and surface tokens for the right sidebar.
 *
 * `.agent-settings-column` pairs with `[scrollbar-gutter:stable_both-edges]`
 * (10px per side from `.workspace-scrollbar`) and `px-1.5` (6px) section insets
 * so every card and section header lands on one 16px horizontal rail and opens
 * with 16px (`pt-4`) breathing room below the sub-tab divider.
 */

/** Standard scrollable tabpanel inside AgentInfoContent (16px top, 24px bottom). */
export const AGENT_INFO_TAB_PANEL_CLASS =
  "agent-settings-column workspace-scrollbar min-h-0 flex-1 overflow-y-auto pt-4 pb-6 [scrollbar-gutter:stable_both-edges]";

/** Scrollable Details tabpanel; leaves bottom padding to sticky footer when present. */
export function agentInfoBasicTabPanelClass(hasFooterActions: boolean): string {
  return `agent-settings-column workspace-scrollbar flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto pt-4 [overflow-anchor:none] [scrollbar-gutter:stable_both-edges] ${hasFooterActions ? "" : "pb-6"}`;
}

/** Shared vertical stack rhythm for multi-section sidebar tab content. */
export const AGENT_INFO_TAB_STACK_CLASS = "flex min-w-0 flex-col gap-5";

/** Outer horizontal inset aligned with SettingsGroup (`px-1.5`) inside `.agent-settings-column`. */
export const AGENT_INFO_SECTION_INSET_CLASS = "px-1.5";

/** Section label row aligned with SettingsGroup's heading + optional count/action slot. */
export const AGENT_INFO_SECTION_HEADER_CLASS =
  "flex min-h-7 items-center gap-1.5 px-1.5 pb-1";

/** Standalone Town card surface matching SettingsGroup in both Light and Dark themes. */
export const AGENT_INFO_CARD_SURFACE_CLASS =
  "rounded-xl bg-app-surface shadow-outline";

/** Interactive card/button surface matching SettingsGroup rows in Details & Tasks. */
export const AGENT_INFO_INTERACTIVE_CARD_CLASS =
  "rounded-xl border border-app-border bg-app-surface transition-colors duration-150 hover:bg-app-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-app-focus";

/**
 * Overflow fade masks for the horizontal Agent Info sub-tab strip.
 * Matches `bg-sidebar/50` composited over `bg-card` across Light, Town Dark,
 * and Pure Black themes without leaving a darker rectangular box over text.
 */
const AGENT_INFO_SUBTAB_SURFACE =
  "color-mix(in srgb, hsl(var(--town-sidebar)) 50%, hsl(var(--town-card)))";
const AGENT_INFO_SUBTAB_SURFACE_90 = `color-mix(in oklab, ${AGENT_INFO_SUBTAB_SURFACE} 90%, transparent)`;

export const AGENT_INFO_SUBTAB_FADE_LEFT_CLASS =
  "absolute inset-y-0 left-0 z-10 flex w-7 items-center justify-start pl-0.5 text-muted-foreground transition-colors hover:text-foreground";

export const AGENT_INFO_SUBTAB_FADE_LEFT_STYLE: CSSProperties = {
  backgroundImage: `linear-gradient(to right, ${AGENT_INFO_SUBTAB_SURFACE}, ${AGENT_INFO_SUBTAB_SURFACE_90}, transparent)`,
};

export const AGENT_INFO_SUBTAB_FADE_RIGHT_CLASS =
  "absolute inset-y-0 right-0 z-10 flex w-7 items-center justify-end pr-0.5 text-muted-foreground transition-colors hover:text-foreground";

export const AGENT_INFO_SUBTAB_FADE_RIGHT_STYLE: CSSProperties = {
  backgroundImage: `linear-gradient(to left, ${AGENT_INFO_SUBTAB_SURFACE}, ${AGENT_INFO_SUBTAB_SURFACE_90}, transparent)`,
};
