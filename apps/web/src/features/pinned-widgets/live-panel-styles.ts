import type { PinnedWidgetSummaryMetric } from "./pinned-widgets-api";

export const LIVE_PANEL_TONE_CLASSES = {
  positive: [
    "border-(--app-status-success-border)",
    "bg-(--app-status-success-surface)",
    "text-(--app-status-success-text)",
  ].join(" "),
  warning: [
    "border-(--app-status-warning-border)",
    "bg-(--app-status-warning-surface)",
    "text-(--app-status-warning-text)",
  ].join(" "),
  danger: [
    "border-(--app-status-danger-border)",
    "bg-(--app-status-danger-surface)",
    "text-(--app-status-danger-text)",
  ].join(" "),
  neutral: "border-border bg-app-surface-soft/70 text-foreground",
} as const;

export function livePanelToneClass(
  tone?: PinnedWidgetSummaryMetric["tone"],
): string {
  return LIVE_PANEL_TONE_CLASSES[tone ?? "neutral"];
}

export const LIVE_PANEL_COMPACT_INPUT_CLASS =
  "h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export const LIVE_PANEL_DIALOG_INPUT_CLASS =
  "h-9 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export const LIVE_PANEL_DANGER_ALERT_CLASS =
  "rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)";

export const LIVE_PANEL_SEGMENTED_GROUP_CLASS =
  "inline-flex items-center rounded-lg border border-border bg-muted/35 p-0.5";

export const LIVE_PANEL_TEMPLATE_CARD_CLASS =
  "flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
