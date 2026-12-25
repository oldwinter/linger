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

export type SelectionWatchPageUrlState =
  | { readonly kind: "empty" }
  | { readonly kind: "valid"; readonly url: string }
  | { readonly kind: "invalid" }
  | { readonly kind: "reserved_test_host" };

function isReservedTestHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/u, "");
  return (
    normalized === "test" ||
    normalized.endsWith(".test") ||
    normalized === "invalid" ||
    normalized.endsWith(".invalid")
  );
}

/**
 * Validates and normalizes the user-provided target page URL for a scheduled
 * selection watch. Accepts only explicit `http:` / `https:` URLs and rejects
 * RFC 2606 `.test` / `.invalid` placeholder hosts.
 */
export function resolveSelectionWatchPageUrl(
  rawUrl: string,
): SelectionWatchPageUrlState {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { kind: "empty" };
  if (/\s/u.test(trimmed)) return { kind: "invalid" };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: "invalid" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { kind: "invalid" };
  }
  if (!parsed.hostname) {
    return { kind: "invalid" };
  }
  if (isReservedTestHostname(parsed.hostname)) {
    return { kind: "reserved_test_host" };
  }
  return { kind: "valid", url: parsed.toString() };
}

/**
 * Produces the canonical preview regions list shared by both the panel renderer
 * and the relocate guidance resolver: preserves non-selectable ignored regions
 * as-is, trims selectable selectors (preserving CSS ID case sensitivity), omits
 * blank/whitespace-only selectable selectors, and deduplicates selectable
 * entries by normalized selector (first occurrence wins).
 */
export function resolveSelectionWatchPreviewRegions(
  regions: readonly SelectionWatchPreviewRegion[],
): readonly SelectionWatchPreviewRegion[] {
  const seenSelectableSelectors = new Set<string>();
  const resolved: SelectionWatchPreviewRegion[] = [];
  for (const region of regions) {
    if (!region.selectable) {
      resolved.push(region);
      continue;
    }
    const normalized = normalizeSelectionWatchSelector(region.selector);
    if (!normalized || seenSelectableSelectors.has(normalized)) continue;
    seenSelectableSelectors.add(normalized);
    resolved.push(
      normalized === region.selector
        ? region
        : { ...region, selector: normalized },
    );
  }
  return resolved;
}

export function getDistinctSelectableRegions(
  regions: readonly SelectionWatchPreviewRegion[],
): readonly SelectionWatchPreviewRegion[] {
  return resolveSelectionWatchPreviewRegions(regions).filter(
    (region) => region.selectable,
  );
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
    selectableRegions.some((region) => region.selector === normalizedActive);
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
