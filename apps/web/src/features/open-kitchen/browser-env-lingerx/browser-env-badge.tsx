// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { getBrowserEnvColorStyle } from "./browser-env-colors";
import { browserEnvMessages as bm } from "./browser-env-lingerx.messages";

export interface BrowserEnvBadgeProps {
  readonly className?: string;
  readonly color?: string;
  readonly envId?: string;
  readonly name?: string;
}

/**
 * Compact color-tagged pill displaying which isolated browser environment an
 * Open Kitchen session or preview window is currently using.
 */
export function BrowserEnvBadge({
  className,
  color,
  envId,
  name,
}: BrowserEnvBadgeProps) {
  const t = useT();
  const isDefault = !envId || envId === "default";
  const label = isDefault ? t(bm.defaultEnvName) : name || envId;
  const swatch = getBrowserEnvColorStyle(isDefault ? "neutral" : color);

  return (
    <span
      className={cn(
        "inline-flex min-w-0 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-app-surface-soft px-2 py-0.5 text-2xs font-medium text-foreground",
        className,
      )}
      data-browser-env-id={envId || "default"}
      data-testid="browser-env-badge"
      style={swatch.badgeStyle}
      title={label}
    >
      <span
        aria-hidden="true"
        className="size-1.5 shrink-0 rounded-full"
        style={swatch.dotStyle}
      />
      <span className="max-w-28 truncate">{label}</span>
    </span>
  );
}
