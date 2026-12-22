import { LaptopCheckIcon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { LocalModelsView } from "../local-models-queries";
import {
  isStandbyNoRoomModel,
  modelFitsCurrentMemory,
  type ModelCardGroup,
  type ModelEntry,
} from "../local-models-rules";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

/**
 * Returns whether one model variant currently fits this computer's available
 * VRAM/unified memory (`fits_now` takes precedence when reported by the daemon).
 */
export function isEntryFitsComputer(
  entry: ModelEntry,
  view: LocalModelsView,
): boolean {
  const { model, status } = entry;
  if (status === "unavailable" || model.fit === "none") return false;
  if (typeof model.fits_now === "boolean") return model.fits_now;
  return modelFitsCurrentMemory(view, model) && !isStandbyNoRoomModel(model);
}

/**
 * Returns whether a model group has at least one variant that fits this computer
 * right now.
 */
export function isGroupFitsComputer(
  group: ModelCardGroup,
  view: LocalModelsView,
): boolean {
  if (isEntryFitsComputer(group.defaultEntry, view)) return true;
  return group.variants.some((variant) => isEntryFitsComputer(variant, view));
}

/**
 * Picks the displayed variant for a group: honors the user's explicit inline
 * dropdown selection first; otherwise when the "Fits my computer" filter is
 * active and the default variant doesn't fit, promotes the first fitting variant.
 */
export function resolveActiveVariantEntry(
  group: ModelCardGroup,
  selectedVariantId: string | undefined,
  fitsOnly: boolean,
  view: LocalModelsView,
): ModelEntry {
  if (selectedVariantId) {
    const matched = group.variants.find(
      (variant) => variant.model.id === selectedVariantId,
    );
    if (matched) return matched;
  }
  if (fitsOnly && !isEntryFitsComputer(group.defaultEntry, view)) {
    const fitting = group.variants.find((variant) =>
      isEntryFitsComputer(variant, view),
    );
    if (fitting) return fitting;
  }
  return group.defaultEntry;
}

export function FitsComputerFilterChip({
  active,
  count,
  onToggle,
}: {
  readonly active: boolean;
  readonly count: number;
  readonly onToggle: () => void;
}) {
  const t = useT();
  return (
    <button
      aria-pressed={active}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
        active
          ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-app-success shadow-xs"
          : "border-border/60 bg-muted/35 text-muted-foreground hover:text-foreground",
      )}
      data-fits-computer-filter=""
      onClick={onToggle}
      type="button"
    >
      <Icon icon={LaptopCheckIcon} size={13} />
      <span>{t(ux.filterFitsComputer, { count })}</span>
    </button>
  );
}

export function AllModelsQuickFilterBar({
  fitsCount,
  fitsOnly,
  onChangeFitsOnly,
  totalCount,
}: {
  readonly fitsCount: number;
  readonly fitsOnly: boolean;
  readonly onChangeFitsOnly: (next: boolean) => void;
  readonly totalCount: number;
}) {
  const t = useT();
  return (
    <div
      className="mt-4 flex flex-wrap items-center gap-1.5"
      data-local-models-quick-filter=""
      role="group"
    >
      <button
        aria-pressed={!fitsOnly}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium tabular-nums transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          !fitsOnly
            ? "border-border bg-card text-foreground shadow-xs"
            : "border-border/60 bg-muted/35 text-muted-foreground hover:text-foreground",
        )}
        onClick={() => onChangeFitsOnly(false)}
        type="button"
      >
        {t(ux.filterAllModels, { count: totalCount })}
      </button>
      <FitsComputerFilterChip
        active={fitsOnly}
        count={fitsCount}
        onToggle={() => onChangeFitsOnly(!fitsOnly)}
      />
    </div>
  );
}

export function FitsComputerEmptyState({
  onReset,
}: {
  readonly onReset: () => void;
}) {
  const t = useT();
  return (
    <div
      className="mt-4 rounded-2xl border border-border bg-card px-5 py-6 text-center"
      data-fits-empty-state=""
    >
      <p className="text-sm font-medium text-foreground">
        {t(ux.filterFitsEmptyTitle)}
      </p>
      <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
        {t(ux.filterFitsEmptyBody)}
      </p>
      <div className="mt-4">
        <Button onClick={onReset} size="compact" tone="secondary">
          {t(ux.filterFitsEmptyReset)}
        </Button>
      </div>
    </div>
  );
}
