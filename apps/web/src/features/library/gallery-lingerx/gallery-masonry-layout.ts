// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

export interface MasonryDimensionItem {
  readonly document_version_id: string;
  readonly image_width?: number;
  readonly image_height?: number;
}

export interface MasonryColumnEntry<T extends MasonryDimensionItem> {
  readonly index: number;
  readonly item: T;
  readonly aspectRatio: number;
}

export const GALLERY_MIN_COLUMN_WIDTH = 220;
export const GALLERY_TARGET_COLUMN_WIDTH = 236;
export const GALLERY_COLUMN_GAP = 12;
export const GALLERY_MOBILE_BREAKPOINT = 640;

const MIN_LAYOUT_ASPECT = 0.45;
const MAX_LAYOUT_ASPECT = 2.4;

/**
 * Computes responsive column count for the gallery grid:
 * - Mobile (< 640px): strictly 2 columns so 390px screens remain clean and readable.
 * - Desktop: adaptive ~220-260px columns separated by 12px gaps.
 */
export function computeGalleryColumnCount(
  containerWidth: number,
  gap = GALLERY_COLUMN_GAP,
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return 2;
  }
  if (containerWidth < GALLERY_MOBILE_BREAKPOINT) {
    return 2;
  }
  return Math.max(
    2,
    Math.floor((containerWidth + gap) / (GALLERY_TARGET_COLUMN_WIDTH + gap)),
  );
}

/**
 * Resolves a safe width/height aspect ratio for CLS-free reservation.
 * Prefers server-probed dimensions, then decoded natural dimensions, falling
 * back to 1:1 when neither is known yet.
 */
export function resolveGalleryAspectRatio(
  item: MasonryDimensionItem,
  measured?: { readonly width: number; readonly height: number },
): number {
  const width =
    item.image_width && item.image_width > 0
      ? item.image_width
      : measured?.width;
  const height =
    item.image_height && item.image_height > 0
      ? item.image_height
      : measured?.height;
  if (!width || !height || width <= 0 || height <= 0) {
    return 1;
  }
  const ratio = width / height;
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return 1;
  }
  return Math.min(MAX_LAYOUT_ASPECT, Math.max(MIN_LAYOUT_ASPECT, ratio));
}

/**
 * Distributes items into `columnCount` columns using row-major shortest-column
 * placement (never CSS `columns`). Iterates in chronological order 0..N-1 and
 * places each item into the shortest column, breaking ties left-to-right so
 * top rows stay strictly newest-to-oldest across columns.
 */
export function distributeRowMajorMasonry<T extends MasonryDimensionItem>(
  items: readonly T[],
  columnCount: number,
  measuredById?: ReadonlyMap<
    string,
    { readonly width: number; readonly height: number }
  >,
): readonly (readonly MasonryColumnEntry<T>[])[] {
  const safeCols = Math.max(1, Math.floor(columnCount));
  const columns: MasonryColumnEntry<T>[][] = Array.from(
    { length: safeCols },
    () => [],
  );
  const heights = new Array<number>(safeCols).fill(0);

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const aspectRatio = resolveGalleryAspectRatio(
      item,
      measuredById?.get(item.document_version_id),
    );
    let targetCol = 0;
    let minHeight = heights[0]!;
    for (let col = 1; col < safeCols; col += 1) {
      if (heights[col]! < minHeight - 1e-6) {
        minHeight = heights[col]!;
        targetCol = col;
      }
    }
    columns[targetCol]!.push({ aspectRatio, index, item });
    // Normalized height for a unit-width column plus gap weight.
    heights[targetCol] = heights[targetCol]! + 1 / aspectRatio + 0.06;
  }

  return columns;
}
