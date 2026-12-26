// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import { describe, expect, it } from "vitest";

import {
  computeGalleryColumnCount,
  distributeRowMajorMasonry,
  resolveGalleryAspectRatio,
} from "./gallery-masonry-layout";

describe("gallery-masonry-layout", () => {
  it("uses 2 columns on mobile viewports and scales adaptively on desktop", () => {
    expect(computeGalleryColumnCount(390)).toBe(2);
    expect(computeGalleryColumnCount(639)).toBe(2);
    expect(computeGalleryColumnCount(640)).toBe(2);
    expect(computeGalleryColumnCount(750)).toBe(3);
    expect(computeGalleryColumnCount(980)).toBe(4);
    expect(computeGalleryColumnCount(1240)).toBe(5);
  });

  it("resolves aspect ratio from server dimensions, measured fallback, and safe clamping", () => {
    expect(
      resolveGalleryAspectRatio({
        document_version_id: "v1",
        image_height: 600,
        image_width: 1200,
      }),
    ).toBe(2);
    expect(
      resolveGalleryAspectRatio(
        { document_version_id: "v2" },
        { height: 800, width: 600 },
      ),
    ).toBeCloseTo(0.75, 4);
    expect(resolveGalleryAspectRatio({ document_version_id: "v3" })).toBe(1);
    expect(
      resolveGalleryAspectRatio({
        document_version_id: "v4",
        image_height: 100,
        image_width: 1000,
      }),
    ).toBe(2.4);
    expect(
      resolveGalleryAspectRatio({
        document_version_id: "v5",
        image_height: 1000,
        image_width: 100,
      }),
    ).toBe(0.45);
  });

  it("distributes items in row-major newest-first order rather than column-major CSS columns", () => {
    const items = Array.from({ length: 65 }, (_, index) => ({
      document_version_id: `ver_${index}`,
      image_height: index % 3 === 0 ? 900 : 600,
      image_width: index % 2 === 0 ? 800 : 600,
    }));

    const columns = distributeRowMajorMasonry(items, 4);
    expect(columns).toHaveLength(4);

    // First row fills columns 0, 1, 2, 3 left-to-right in strict newest-first order.
    expect(columns.map((col) => col[0]?.index)).toEqual([0, 1, 2, 3]);

    // Every item 0..64 appears exactly once and each column is strictly increasing in chronological index.
    const seen = new Set<number>();
    for (const column of columns) {
      for (let pos = 0; pos < column.length; pos += 1) {
        const entry = column[pos]!;
        expect(seen.has(entry.index)).toBe(false);
        seen.add(entry.index);
        if (pos > 0) {
          expect(entry.index).toBeGreaterThan(column[pos - 1]!.index);
        }
      }
    }
    expect(seen.size).toBe(65);
  });
});
