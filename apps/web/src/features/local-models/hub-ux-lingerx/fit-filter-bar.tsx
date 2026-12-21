import { CpuIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsHubUxMessages as m } from "./hub-ux.messages";

export interface FitFilterBarProps {
  /** Optional sibling filter controls (e.g. All / Vision only) placed beside the fit toggle. */
  readonly leading?: ReactNode;
  readonly matchCount: number;
  readonly onToggleFitsOnly: (next: boolean) => void;
  readonly fitsOnly: boolean;
}

/**
 * Raycast-inspired segmented capsule bar hosting the one-click
 * "Fits my computer (N)" hardware compatibility filter alongside optional
 * orthogonal filters such as "Vision only".
 */
export function FitFilterBar({
  fitsOnly,
  leading,
  matchCount,
  onToggleFitsOnly,
}: FitFilterBarProps) {
  const t = useT();

  return (
    <div
      aria-label={t(m.fitFilterGroupAria)}
      className="mt-4 flex flex-wrap items-center justify-between gap-2"
      data-fit-filter-bar=""
      role="group"
    >
      <div className="flex flex-wrap items-center gap-1.5 [&>[data-chat-vision-filter]]:mt-0">
        {leading}
        <button
          aria-pressed={fitsOnly}
          className={cn(
            "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium tabular-nums transition-[color,background-color,border-color,box-shadow] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
            fitsOnly
              ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success shadow-2xs"
              : "border-border/60 bg-muted/35 text-muted-foreground hover:border-border hover:bg-muted/60 hover:text-foreground",
          )}
          data-fits-only-active={fitsOnly ? "true" : "false"}
          data-fits-only-filter=""
          onClick={() => onToggleFitsOnly(!fitsOnly)}
          type="button"
        >
          {fitsOnly ? (
            <Icon className="shrink-0" icon={Tick02Icon} size={13} />
          ) : (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-app-success/75"
            />
          )}
          <span>{t(m.fitFilterToggleWithCount, { count: matchCount })}</span>
        </button>
      </div>
      {fitsOnly ? (
        <span
          className="text-[11px] text-muted-foreground"
          data-fits-only-hint=""
        >
          {t(m.fitFilterActiveHint)}
        </span>
      ) : null}
    </div>
  );
}

export interface HubFilterEmptyStateProps {
  readonly combinedWithVision: boolean;
  readonly onClearFilters: () => void;
}

/**
 * Calm recovery card displayed when active hardware-fit (or combined vision +
 * fit) filters narrow the chat model catalog to zero items.
 */
export function HubFilterEmptyState({
  combinedWithVision,
  onClearFilters,
}: HubFilterEmptyStateProps) {
  const t = useT();

  return (
    <div
      className="mt-4 flex flex-col items-center rounded-2xl border border-border bg-card px-5 py-8 text-center"
      data-hub-filter-empty=""
      role="status"
    >
      <span className="flex size-10 items-center justify-center rounded-xl bg-muted/65 text-muted-foreground">
        <Icon icon={CpuIcon} size={18} />
      </span>
      <p className="mt-3 text-sm font-medium text-foreground">
        {t(
          combinedWithVision
            ? m.fitFilterEmptyCombinedTitle
            : m.fitFilterEmptyTitle,
        )}
      </p>
      <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
        {t(
          combinedWithVision
            ? m.fitFilterEmptyCombinedBody
            : m.fitFilterEmptyBody,
        )}
      </p>
      <div className="mt-4">
        <Button
          data-hub-filter-clear=""
          onClick={onClearFilters}
          size="compact"
          tone="secondary"
        >
          {t(m.fitFilterClearButton)}
        </Button>
      </div>
    </div>
  );
}
