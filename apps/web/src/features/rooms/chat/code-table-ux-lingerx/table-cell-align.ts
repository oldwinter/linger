import type { CSSProperties } from "react";

export type TableCellAlign = "left" | "center" | "right";

/**
 * Normalizes a GFM cell alignment value to the strict horizontal alignment
 * whitelist (`left`, `center`, `right`). Any other value is discarded.
 */
export function normalizeTableCellAlign(
  value: unknown,
): TableCellAlign | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "left" ||
    normalized === "center" ||
    normalized === "right"
  ) {
    return normalized;
  }
  return undefined;
}

/**
 * Extracts only the whitelisted `textAlign` property from a cell's style prop
 * so `remark-gfm` column alignment renders without forwarding arbitrary CSS.
 */
export function pickSafeTableCellStyle(
  style: CSSProperties | undefined,
): CSSProperties | undefined {
  const textAlign = normalizeTableCellAlign(style?.textAlign);
  return textAlign ? { textAlign } : undefined;
}
