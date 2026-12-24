import { LaptopCheckIcon } from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { LocalModelsView } from "../local-models-queries";
import {
  blockedReason,
  isStandbyNoRoomModel,
  modelFitsCurrentMemory,
  modelFitsPoolCapacity,
  type ModelCardGroup,
  type ModelEntry,
} from "../local-models-rules";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";

export interface ModelLibraryFilterCriteria {
  readonly fitsOnly: boolean;
  readonly visionOnly: boolean;
}

const FIT_FILTER_SESSION_PREFIX = "linger.localModels.fitsOnly.v1:";

/**
 * Reads the persisted per-computer "Fits my computer" filter state for the
 * current browser session, degrading gracefully when sessionStorage is
 * unavailable or restricted.
 */
export function readPersistedFitsOnly(computerId: string): boolean {
  if (!computerId || typeof sessionStorage === "undefined") return false;
  try {
    return (
      sessionStorage.getItem(FIT_FILTER_SESSION_PREFIX + computerId) === "1"
    );
  } catch {
    return false;
  }
}

/**
 * Persists the per-computer "Fits my computer" filter state for the current
 * browser session without affecting other computers.
 */
export function writePersistedFitsOnly(
  computerId: string,
  fitsOnly: boolean,
): void {
  if (!computerId || typeof sessionStorage === "undefined") return;
  try {
    const key = FIT_FILTER_SESSION_PREFIX + computerId;
    if (fitsOnly) {
      sessionStorage.setItem(key, "1");
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore quota or privacy-mode storage errors.
  }
}

/** Clears persisted per-computer fit filter state (single computer or all). */
export function clearPersistedFitsOnly(computerId?: string): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    if (computerId) {
      sessionStorage.removeItem(FIT_FILTER_SESSION_PREFIX + computerId);
      return;
    }
    const keysToRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(FIT_FILTER_SESSION_PREFIX)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors.
  }
}

function normalizeFilterCriteria(
  input: boolean | ModelLibraryFilterCriteria,
): ModelLibraryFilterCriteria {
  return typeof input === "boolean"
    ? { fitsOnly: input, visionOnly: false }
    : input;
}

/**
 * Returns whether one model variant supports image/vision input.
 */
export function isEntryVisionModel(entry: ModelEntry): boolean {
  const { model } = entry;
  if (model.vision) return true;
  return (
    Array.isArray(model.capabilities) && model.capabilities.includes("vision")
  );
}

export type VariantFitLevel = "fits_now" | "tight" | "exceeds";

/**
 * Single canonical hardware-fit classifier shared by the "Fits my computer"
 * filter chip, active-variant pruning, and inline quantization dropdown badges
 * so filter matching and inline badges can never disagree (including when
 * `fits_now: true` co-occurs with `note.code: "NO_ROOM_TO_LOAD"`).
 */
export function evaluateVariantFit(
  view: LocalModelsView,
  entry: ModelEntry,
): VariantFitLevel {
  const { model, status } = entry;
  if (model.fit === "none") return "exceeds";
  if (status === "unavailable" && blockedReason(model) !== "disk") {
    return "exceeds";
  }
  if (model.pool !== undefined && !modelFitsPoolCapacity(view, model)) {
    return "exceeds";
  }
  if (status === "unavailable" || isStandbyNoRoomModel(model)) {
    return "tight";
  }
  if (typeof model.fits_now === "boolean") {
    return model.fits_now ? "fits_now" : "tight";
  }
  if (!modelFitsPoolCapacity(view, model)) return "exceeds";
  if (model.memory_pressure_warning?.level === "high") {
    return "tight";
  }
  // Legacy snapshots without fits_now (#1992 parity): an explicit
  // recommendation counts as fitting now, a MEMORY_INSUFFICIENT report means
  // currently tight, and an already-loaded model always fits.
  if (
    entry.recommendation === "fits_now" ||
    entry.recommendation === "recommended"
  ) {
    return "fits_now";
  }
  if (model.availability?.reason?.code === "MEMORY_INSUFFICIENT") {
    return "tight";
  }
  if (status === "loaded" || modelFitsCurrentMemory(view, model)) {
    return "fits_now";
  }
  return "tight";
}

/**
 * Returns whether one model variant currently fits this computer's available
 * VRAM/unified memory under the canonical `evaluateVariantFit` rule.
 */
export function isEntryFitsComputer(
  entry: ModelEntry,
  view: LocalModelsView,
): boolean {
  return evaluateVariantFit(view, entry) === "fits_now";
}

/**
 * Returns whether a SINGLE variant simultaneously satisfies every active filter
 * (true single-variant intersection: Vision + Fits never combines vision from
 * variant A with fit from variant B).
 */
export function isEntryMatchingFilters(
  entry: ModelEntry,
  filters: ModelLibraryFilterCriteria,
  view: LocalModelsView,
): boolean {
  if (filters.visionOnly && !isEntryVisionModel(entry)) return false;
  if (filters.fitsOnly && !isEntryFitsComputer(entry, view)) return false;
  return true;
}

/**
 * Returns the selectable variants for a model group that simultaneously satisfy
 * every active filter. When "Fits my computer" is active, unfit variants (e.g.
 * oversized Q8_0) are strictly excluded so inline pickers and row actions can
 * never target them.
 */
export function filterGroupVariants(
  group: ModelCardGroup,
  filters: boolean | ModelLibraryFilterCriteria,
  view: LocalModelsView,
): readonly ModelEntry[] {
  const criteria = normalizeFilterCriteria(filters);
  if (!criteria.fitsOnly && !criteria.visionOnly) return group.variants;
  return group.variants.filter((variant) =>
    isEntryMatchingFilters(variant, criteria, view),
  );
}

/**
 * Convenience wrapper filtering variants for the hardware-fit chip alone.
 */
export function filterGroupVariantsForFit(
  group: ModelCardGroup,
  fitsOnly: boolean,
  view: LocalModelsView,
): readonly ModelEntry[] {
  return filterGroupVariants(group, { fitsOnly, visionOnly: false }, view);
}

/**
 * Returns whether a model group has at least one SINGLE variant matching every
 * active filter criterion simultaneously.
 */
export function isGroupMatchingFilters(
  group: ModelCardGroup,
  filters: ModelLibraryFilterCriteria,
  view: LocalModelsView,
): boolean {
  if (!filters.fitsOnly && !filters.visionOnly) return true;
  return filterGroupVariants(group, filters, view).length > 0;
}

/**
 * Returns whether a model group has at least one variant that fits this computer
 * right now.
 */
export function isGroupFitsComputer(
  group: ModelCardGroup,
  view: LocalModelsView,
): boolean {
  return isGroupMatchingFilters(
    group,
    { fitsOnly: true, visionOnly: false },
    view,
  );
}

/**
 * Picks the displayed variant for a group:
 * - Honors the user's explicit inline dropdown selection ONLY if that variant
 *   is still eligible under every active filter (never returns an unfit variant
 *   when `fitsOnly` is active).
 * - Otherwise when a filter is active and the default variant doesn't satisfy
 *   the filter, promotes the first eligible variant.
 */
export interface ActiveVariantResolution {
  /** True only when the Fits filter automatically substituted a fitting sibling for the default/unfit pick. */
  readonly autoSwitchedForFit: boolean;
  readonly entry: ModelEntry;
}

/**
 * Resolves the active variant plus whether the "Fits my computer" filter
 * automatically substituted it (`#1992` parity): an explicit user selection
 * is never reported as automatic, and the badge shows only for automatic fit
 * substitutions under `fitsOnly`.
 */
export function resolveActiveVariantResolution(
  group: ModelCardGroup,
  selectedVariantId: string | undefined,
  filters: boolean | ModelLibraryFilterCriteria,
  view: LocalModelsView,
): ActiveVariantResolution {
  const criteria = normalizeFilterCriteria(filters);
  const eligibleVariants = filterGroupVariants(group, criteria, view);
  if (selectedVariantId) {
    const matched = eligibleVariants.find(
      (variant) => variant.model.id === selectedVariantId,
    );
    if (matched) {
      return { autoSwitchedForFit: false, entry: matched };
    }
  }
  if (criteria.fitsOnly || criteria.visionOnly) {
    if (isEntryMatchingFilters(group.defaultEntry, criteria, view)) {
      return { autoSwitchedForFit: false, entry: group.defaultEntry };
    }
    if (eligibleVariants[0]) {
      return {
        autoSwitchedForFit:
          criteria.fitsOnly &&
          visionScopedBaselineId(group, criteria, view) !==
            eligibleVariants[0].model.id,
        entry: eligibleVariants[0],
      };
    }
  }
  return { autoSwitchedForFit: false, entry: group.defaultEntry };
}

/**
 * The entry that would be selected under the same Vision criterion with
 * `fitsOnly` disabled: the group default when it passes Vision, else the
 * first Vision-eligible variant. The "Auto-matched size" badge is honest
 * only when the Fits filter itself disqualifies this Vision-scoped baseline
 * and promotes a different eligible variant — a Vision-only promotion must
 * never be mislabeled as a fit-driven switch, in either toggle order.
 */
function visionScopedBaselineId(
  group: ModelCardGroup,
  criteria: ModelLibraryFilterCriteria,
  view: LocalModelsView,
): string {
  const visionOnly: ModelLibraryFilterCriteria = {
    fitsOnly: false,
    visionOnly: criteria.visionOnly,
  };
  if (isEntryMatchingFilters(group.defaultEntry, visionOnly, view)) {
    return group.defaultEntry.model.id;
  }
  const scoped = filterGroupVariants(group, visionOnly, view);
  return scoped[0]?.model.id ?? group.defaultEntry.model.id;
}

export function resolveActiveVariantEntry(
  group: ModelCardGroup,
  selectedVariantId: string | undefined,
  filters: boolean | ModelLibraryFilterCriteria,
  view: LocalModelsView,
): ModelEntry {
  return resolveActiveVariantResolution(group, selectedVariantId, filters, view)
    .entry;
}

/**
 * Drops stale or disqualified selected variant overrides (e.g. when a snapshot
 * refresh removes a variant, flips a variant to unfit, or toggles filters).
 */
export function pruneSelectedVariantsByGroup(
  selected: Readonly<Record<string, string>>,
  groups: readonly ModelCardGroup[],
  filters: boolean | ModelLibraryFilterCriteria,
  view: LocalModelsView,
): Record<string, string> {
  const criteria = normalizeFilterCriteria(filters);
  const byKey = new Map<string, ModelCardGroup>();
  for (const group of groups) {
    byKey.set(group.key, group);
  }
  const next: Record<string, string> = {};
  for (const [groupKey, modelId] of Object.entries(selected)) {
    const group = byKey.get(groupKey);
    if (!group) continue;
    const eligible = filterGroupVariants(group, criteria, view);
    if (eligible.some((variant) => variant.model.id === modelId)) {
      next[groupKey] = modelId;
    }
  }
  return next;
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
  combinedWithVision = false,
  onReset,
}: {
  readonly combinedWithVision?: boolean;
  readonly onReset: () => void;
}) {
  const t = useT();
  return (
    <div
      className="mt-4 rounded-2xl border border-border bg-card px-5 py-6 text-center"
      data-fits-empty-state=""
    >
      <p className="text-sm font-medium text-foreground">
        {t(
          combinedWithVision
            ? ux.filterFitsVisionEmptyTitle
            : ux.filterFitsEmptyTitle,
        )}
      </p>
      <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-muted-foreground">
        {t(
          combinedWithVision
            ? ux.filterFitsVisionEmptyBody
            : ux.filterFitsEmptyBody,
        )}
      </p>
      <div className="mt-4">
        <Button onClick={onReset} size="compact" tone="secondary">
          {t(ux.filterFitsEmptyReset)}
        </Button>
      </div>
    </div>
  );
}
