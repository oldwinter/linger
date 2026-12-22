import type { Translate } from "@/i18n/language";

import { selectionWatchLingerxMessages as swm } from "./browser-selection-watch.messages";
import { routinesHubMessages as m } from "./routines-page.messages";

export const SELECTED_SELECTOR = "#service-status";
export const UNRELATED_SELECTOR = "#release-note";
export const SELECTED_CURRENT = "Maintenance scheduled";

export interface SelectionWatchPreviewRegion {
  readonly id: string;
  readonly label: string;
  readonly selector: string;
  readonly currentValue: string;
  readonly selectable: boolean;
}

export const DEFAULT_SELECTION_WATCH_PREVIEW_REGIONS: readonly SelectionWatchPreviewRegion[] =
  [
    {
      id: "service-status",
      label: "Service status",
      selector: SELECTED_SELECTOR,
      currentValue: SELECTED_CURRENT,
      selectable: true,
    },
    {
      id: "release-note",
      label: "Release note",
      selector: UNRELATED_SELECTOR,
      currentValue: "Release 2026.12",
      selectable: false,
    },
  ];

export type SelectionWatchRelocateGuidance =
  | {
      readonly kind: "single-confirm";
      readonly regionLabel: string;
    }
  | {
      readonly kind: "single-restore";
      readonly regionLabel: string;
    }
  | {
      readonly kind: "multi-switch";
    }
  | {
      readonly kind: "multi-select";
    }
  | {
      readonly kind: "none";
    };

export function normalizeSelectionWatchSelector(selector: string): string {
  return selector.trim();
}

export function getDistinctSelectableRegions(
  regions: readonly SelectionWatchPreviewRegion[],
): readonly SelectionWatchPreviewRegion[] {
  const seenSelectors = new Set<string>();
  const distinct: SelectionWatchPreviewRegion[] = [];
  for (const region of regions) {
    if (!region.selectable) continue;
    const normalized = normalizeSelectionWatchSelector(region.selector);
    if (!normalized || seenSelectors.has(normalized)) continue;
    seenSelectors.add(normalized);
    distinct.push(
      normalized === region.selector
        ? region
        : { ...region, selector: normalized },
    );
  }
  return distinct;
}

export function resolveSelectionWatchRelocateGuidance(
  regions: readonly SelectionWatchPreviewRegion[],
  activeSelector: string,
): SelectionWatchRelocateGuidance {
  const selectableRegions = getDistinctSelectableRegions(regions);
  if (selectableRegions.length === 0) {
    return { kind: "none" };
  }
  const normalizedActive = normalizeSelectionWatchSelector(activeSelector);
  const hasSelectedRegion =
    normalizedActive.length > 0 &&
    selectableRegions.some(
      (region) =>
        normalizeSelectionWatchSelector(region.selector) === normalizedActive,
    );
  if (selectableRegions.length === 1) {
    const onlyRegion = selectableRegions[0]!;
    return {
      kind: hasSelectedRegion ? "single-confirm" : "single-restore",
      regionLabel: onlyRegion.label,
    };
  }
  return { kind: hasSelectedRegion ? "multi-switch" : "multi-select" };
}

export function formatSelectionWatchRelocateHint(
  guidance: SelectionWatchRelocateGuidance,
  t: Translate,
): string {
  switch (guidance.kind) {
    case "single-confirm":
      return t(swm.relocateHintSingleConfirm, {
        region: guidance.regionLabel,
      });
    case "single-restore":
      return t(swm.relocateHintSingleRestore, {
        region: guidance.regionLabel,
      });
    case "multi-switch":
      return t(m.selectionWatchRelocateHint);
    case "multi-select":
      return t(swm.relocateHintMultiSelect);
    case "none":
      return t(swm.relocateHintNone);
  }
}
