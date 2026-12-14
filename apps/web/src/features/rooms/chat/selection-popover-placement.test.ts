import { describe, expect, it } from "vitest";

import {
  computeSelectionPopoverPlacement,
  DEFAULT_SELECTION_POPOVER_SIZE,
  readMeasuredPopoverSize,
} from "./selection-popover-placement";

interface RectSpec {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function makeRect({ left, top, width, height }: RectSpec): DOMRect {
  return {
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
    x: left,
    y: top,
    toJSON() {
      return {};
    },
  };
}

function makeRectList(rects: readonly DOMRect[]): DOMRectList {
  const list = [...rects] as unknown as DOMRectList & {
    item: (index: number) => DOMRect | null;
  };
  list.item = (index: number) => rects[index] ?? null;
  return list;
}

function makeRange(
  clientRects: readonly RectSpec[],
  boundingSpec?: RectSpec,
): Range {
  const domRects = clientRects.map(makeRect);
  const bounding = boundingSpec
    ? makeRect(boundingSpec)
    : domRects.length > 0
      ? makeRect({
          height:
            Math.max(...domRects.map((r) => r.bottom)) -
            Math.min(...domRects.map((r) => r.top)),
          left: Math.min(...domRects.map((r) => r.left)),
          top: Math.min(...domRects.map((r) => r.top)),
          width:
            Math.max(...domRects.map((r) => r.right)) -
            Math.min(...domRects.map((r) => r.left)),
        })
      : makeRect({ height: 0, left: 0, top: 0, width: 0 });
  return {
    getBoundingClientRect: () => bounding,
    getClientRects: () => makeRectList(domRects),
  } as unknown as Range;
}

function makeRoot(
  bounds: RectSpec,
  viewport: { readonly width: number; readonly height: number } = {
    width: 1280,
    height: 800,
  },
): HTMLElement {
  return {
    getBoundingClientRect: () => makeRect(bounds),
    ownerDocument: {
      defaultView: {
        innerHeight: viewport.height,
        innerWidth: viewport.width,
      },
    },
  } as unknown as HTMLElement;
}

describe("computeSelectionPopoverPlacement", () => {
  it("floats above a multi-line selection containing taller inline code boxes so following lines stay unobstructed", () => {
    const root = makeRoot({ left: 260, top: 56, width: 760, height: 660 });
    // Line 1: text + inline code (2px taller on top/bottom) + trailing text.
    // Line 2: continuation text.
    const range = makeRange([
      { left: 312, top: 240, width: 90, height: 20 },
      { left: 404, top: 238, width: 170, height: 24 },
      { left: 576, top: 240, width: 160, height: 20 },
      { left: 312, top: 264, width: 410, height: 20 },
    ]);

    const placement = computeSelectionPopoverPlacement({
      popoverSize: { width: 124, height: 34 },
      range,
      root,
    });

    expect(placement).toEqual({
      left: 312,
      side: "top",
      top: 196, // 238 (inline code top) - 34 (height) - 8 (gap)
    });
  });

  it("anchors horizontally to the first line when floating above and to the last line when flipping below", () => {
    const root = makeRoot({ left: 260, top: 56, width: 760, height: 660 });
    // Selection starts mid-line on line 1 (left: 520) and wraps to line 2 (left: 312).
    const aboveRange = makeRange([
      { left: 520, top: 240, width: 200, height: 20 },
      { left: 312, top: 264, width: 320, height: 20 },
    ]);
    expect(
      computeSelectionPopoverPlacement({
        popoverSize: { width: 120, height: 34 },
        range: aboveRange,
        root,
      }),
    ).toEqual({
      left: 520,
      side: "top",
      top: 198,
    });

    // Same wrapped shape near the top edge of the scroll container (top: 80 vs root.top: 56).
    const flippedRange = makeRange([
      { left: 520, top: 80, width: 200, height: 20 },
      { left: 312, top: 104, width: 320, height: 20 },
    ]);
    expect(
      computeSelectionPopoverPlacement({
        popoverSize: { width: 120, height: 34 },
        range: flippedRange,
        root,
      }),
    ).toEqual({
      left: 312,
      side: "bottom",
      top: 132, // 124 (line 2 bottom) + 8 (gap)
    });
  });

  it("flips below when near the scroll container top even if far from viewport top", () => {
    // Scroll container starts below a 100px header/banner.
    const root = makeRoot({ left: 260, top: 100, width: 760, height: 620 });
    // Selection sits at y=120 (plenty of room to viewport top=0, but only 20px below container top=100).
    const range = makeRange([{ left: 320, top: 120, width: 180, height: 20 }]);

    const placement = computeSelectionPopoverPlacement({
      popoverSize: { width: 130, height: 34 },
      range,
      root,
    });

    expect(placement).toEqual({
      left: 320,
      side: "bottom",
      top: 148,
    });
  });

  it("clamps horizontally within both the timeline container and narrow mobile viewports", () => {
    const mobileRoot = makeRoot(
      { left: 0, top: 48, width: 375, height: 680 },
      { width: 375, height: 812 },
    );
    const rightEdgeRange = makeRange([
      { left: 310, top: 220, width: 55, height: 20 },
    ]);

    expect(
      computeSelectionPopoverPlacement({
        popoverSize: { width: 130, height: 48 },
        range: rightEdgeRange,
        root: mobileRoot,
      }),
    ).toEqual({
      left: 237, // 375 - 130 - 8
      side: "top",
      top: 164, // 220 - 48 - 8
    });

    // Selection starting left of container edge clamps to container left + margin.
    const desktopRoot = makeRoot({
      left: 260,
      top: 56,
      width: 700,
      height: 660,
    });
    const leftEdgeRange = makeRange([
      { left: 240, top: 220, width: 120, height: 20 },
    ]);
    expect(
      computeSelectionPopoverPlacement({
        popoverSize: { width: 120, height: 34 },
        range: leftEdgeRange,
        root: desktopRoot,
      }),
    ).toEqual({
      left: 268, // 260 + 8
      side: "top",
      top: 178,
    });
  });

  it("ignores degenerate zero-area client rects and falls back to bounding rect when needed", () => {
    const root = makeRoot({ left: 0, top: 0, width: 1000, height: 700 });
    const withZeroRects = makeRange([
      { left: 0, top: 0, width: 0, height: 0 },
      { left: 120, top: 200, width: 180, height: 20 },
      { left: 300, top: 200, width: 0, height: 20 },
    ]);
    expect(
      computeSelectionPopoverPlacement({
        popoverSize: { width: 120, height: 34 },
        range: withZeroRects,
        root,
      }),
    ).toEqual({
      left: 120,
      side: "top",
      top: 158,
    });

    const fallbackRange = makeRange([], {
      left: 90,
      top: 180,
      width: 140,
      height: 20,
    });
    expect(
      computeSelectionPopoverPlacement({
        popoverSize: { width: 120, height: 34 },
        range: fallbackRange,
        root,
      }),
    ).toEqual({
      left: 90,
      side: "top",
      top: 138,
    });
  });

  it("returns null when scrolled completely outside the timeline or when the range is empty", () => {
    const root = makeRoot({ left: 0, top: 56, width: 1000, height: 600 });
    expect(
      computeSelectionPopoverPlacement({
        range: makeRange([{ left: 100, top: 20, width: 140, height: 20 }]),
        root,
      }),
    ).toBeNull();
    expect(
      computeSelectionPopoverPlacement({
        range: makeRange([{ left: 100, top: 680, width: 140, height: 20 }]),
        root,
      }),
    ).toBeNull();
    expect(
      computeSelectionPopoverPlacement({
        range: makeRange([], { left: 0, top: 0, width: 0, height: 0 }),
        root,
      }),
    ).toBeNull();
  });

  it("clamps oversized selections inside the visible timeline without colliding with headers or composer", () => {
    const root = makeRoot({ left: 260, top: 60, width: 700, height: 500 });
    // Selection spans past both top and bottom of the scroll container.
    const hugeRange = makeRange([
      { left: 300, top: 20, width: 400, height: 620 },
    ]);

    const placement = computeSelectionPopoverPlacement({
      popoverSize: { width: 130, height: 34 },
      range: hugeRange,
      root,
    });

    expect(placement).not.toBeNull();
    expect(placement!.top).toBeGreaterThanOrEqual(68);
    expect(placement!.top + 34).toBeLessThanOrEqual(552);
  });

  it("reads unscaled offset dimensions when available and falls back cleanly in jsdom", () => {
    const zeroSized = { offsetHeight: 0, offsetWidth: 0 } as HTMLElement;
    expect(readMeasuredPopoverSize(zeroSized)).toEqual(
      DEFAULT_SELECTION_POPOVER_SIZE,
    );

    const measured = { offsetHeight: 50, offsetWidth: 136 } as HTMLElement;
    expect(readMeasuredPopoverSize(measured)).toEqual({
      height: 50,
      width: 136,
    });
  });
});
