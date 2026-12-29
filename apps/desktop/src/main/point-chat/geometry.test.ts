import { describe, expect, it } from "vitest";

import {
  POINT_CHAT_ANCHOR_GAP,
  POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_COMPACT_WIDTH,
  POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
  POINT_CHAT_CARD_EXPANDED_WIDTH,
  POINT_CHAT_EDGE_MARGIN,
  POINT_CHAT_SHADOW_INSET,
  buildPointCardWindowOptions,
  buildPointOverlayWindowOptions,
  computeAnchoredCardBounds,
  computeMorphedCardBounds,
  matchesRegionDisplay,
  pointChatCardShadowInset,
  pointChatCardSurface,
  selectTargetDisplay,
} from "./geometry.js";

const WORK_AREA = { x: 0, y: 25, width: 1440, height: 875 };

describe("point-chat geometry", () => {
  it("requires an exact display and a fully contained crop, including negative origins", () => {
    const bounds = { x: -1280, y: -100, width: 1280, height: 800 };
    const display = { id: 7, bounds, workArea: bounds, scaleFactor: 2 };
    expect(matchesRegionDisplay(display, bounds, [display])).toBe(true);
    const invalid = { ...display, scaleFactor: Infinity };
    expect(matchesRegionDisplay(invalid, bounds, [invalid])).toBe(false);
    for (const delta of [
      { x: -1281 },
      { y: -101 },
      { width: 1281 },
      { height: 801 },
      { width: 0 },
    ]) {
      expect(
        matchesRegionDisplay(display, { ...bounds, ...delta }, [display]),
      ).toBe(false);
    }
    expect(matchesRegionDisplay(display, bounds, [{ ...display, id: 8 }])).toBe(
      false,
    );
    expect(
      matchesRegionDisplay(display, bounds, [
        { ...display, workArea: WORK_AREA },
      ]),
    ).toBe(true);
  });

  it("anchors compact composer 12 DIP below target and centers horizontally", () => {
    const res = computeAnchoredCardBounds({
      target: { x: 500, y: 200, width: 200, height: 60 },
      workArea: WORK_AREA,
      stage: "composer",
    });

    expect(res.placement).toBe("below");
    expect(res.visibleBounds.y).toBe(200 + 60 + POINT_CHAT_ANCHOR_GAP);
    expect(res.visibleBounds.width).toBe(POINT_CHAT_CARD_COMPACT_WIDTH);
    expect(res.visibleBounds.height).toBe(
      POINT_CHAT_CARD_COMPACT_DEFAULT_HEIGHT,
    );
    expect(res.visibleBounds.x).toBe(
      Math.round(500 + (200 - POINT_CHAT_CARD_COMPACT_WIDTH) / 2),
    );
  });

  it("clamps horizontally when target sits near the left or right screen edge", () => {
    const leftEdge = computeAnchoredCardBounds({
      target: { x: 4, y: 120, width: 40, height: 32 },
      workArea: WORK_AREA,
      stage: "composer",
    });
    expect(leftEdge.placement).toBe("below");
    expect(leftEdge.visibleBounds.x).toBe(WORK_AREA.x + POINT_CHAT_EDGE_MARGIN);

    const rightEdge = computeAnchoredCardBounds({
      target: { x: 1400, y: 120, width: 32, height: 32 },
      workArea: WORK_AREA,
      stage: "composer",
    });
    expect(rightEdge.placement).toBe("below");
    expect(rightEdge.visibleBounds.x + rightEdge.visibleBounds.width).toBe(
      WORK_AREA.x + WORK_AREA.width - POINT_CHAT_EDGE_MARGIN,
    );
  });

  it("flips above target when placing below would overflow the workArea bottom", () => {
    const res = computeAnchoredCardBounds({
      target: { x: 500, y: 780, width: 200, height: 80 },
      workArea: WORK_AREA,
      stage: "composer",
    });

    expect(res.placement).toBe("above");
    expect(res.visibleBounds.y + res.visibleBounds.height).toBe(
      780 - POINT_CHAT_ANCHOR_GAP,
    );
  });

  it("places side-adjacent or inside-bottom-right when target covers >75% of screen height", () => {
    const tallLeft = computeAnchoredCardBounds({
      target: { x: 40, y: 40, width: 500, height: 760 },
      workArea: WORK_AREA,
      stage: "composer",
    });
    expect(tallLeft.placement).toBe("right");
    expect(tallLeft.visibleBounds.x).toBe(40 + 500 + POINT_CHAT_ANCHOR_GAP);

    const tallRight = computeAnchoredCardBounds({
      target: { x: 900, y: 40, width: 500, height: 760 },
      workArea: WORK_AREA,
      stage: "composer",
    });
    expect(tallRight.placement).toBe("left");
    expect(tallRight.visibleBounds.x + tallRight.visibleBounds.width).toBe(
      900 - POINT_CHAT_ANCHOR_GAP,
    );

    const fullScreenWindow = computeAnchoredCardBounds({
      target: { x: 0, y: 25, width: 1440, height: 875 },
      workArea: WORK_AREA,
      stage: "composer",
    });
    expect(fullScreenWindow.placement).toBe("inside-bottom-right");
    expect(
      fullScreenWindow.visibleBounds.x + fullScreenWindow.visibleBounds.width,
    ).toBe(WORK_AREA.x + WORK_AREA.width - POINT_CHAT_EDGE_MARGIN);
    expect(
      fullScreenWindow.visibleBounds.y + fullScreenWindow.visibleBounds.height,
    ).toBe(WORK_AREA.y + WORK_AREA.height - POINT_CHAT_EDGE_MARGIN);
  });

  it("keeps top edge fixed when morphing below-anchored compact card to expanded chat card", () => {
    const initial = computeAnchoredCardBounds({
      target: { x: 500, y: 120, width: 200, height: 50 },
      workArea: WORK_AREA,
      stage: "composer",
    });
    expect(initial.placement).toBe("below");

    const expanded = computeMorphedCardBounds({
      currentBounds: initial.bounds,
      placement: initial.placement,
      targetWidth: POINT_CHAT_CARD_EXPANDED_WIDTH,
      targetHeight: POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
      stage: "chat",
      workArea: WORK_AREA,
    });

    expect(expanded.visibleBounds.y).toBe(initial.visibleBounds.y);
    expect(expanded.visibleBounds.width).toBe(POINT_CHAT_CARD_EXPANDED_WIDTH);
    expect(expanded.visibleBounds.height).toBe(
      POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
    );
  });

  it("keeps bottom edge fixed when morphing above-anchored compact card to expanded chat card", () => {
    const initial = computeAnchoredCardBounds({
      target: { x: 500, y: 780, width: 200, height: 80 },
      workArea: WORK_AREA,
      stage: "composer",
    });
    expect(initial.placement).toBe("above");
    const initialBottom =
      initial.visibleBounds.y + initial.visibleBounds.height;

    const expanded = computeMorphedCardBounds({
      currentBounds: initial.bounds,
      placement: initial.placement,
      targetWidth: POINT_CHAT_CARD_EXPANDED_WIDTH,
      targetHeight: POINT_CHAT_CARD_EXPANDED_DEFAULT_HEIGHT,
      stage: "chat",
      workArea: WORK_AREA,
    });

    expect(expanded.visibleBounds.y + expanded.visibleBounds.height).toBe(
      initialBottom,
    );
    expect(expanded.visibleBounds.y).toBeGreaterThanOrEqual(
      WORK_AREA.y + POINT_CHAT_EDGE_MARGIN,
    );
  });

  it("accounts for Windows shadow inset on both anchoring and morphing", () => {
    const inset = pointChatCardShadowInset("win32");
    expect(inset).toBe(POINT_CHAT_SHADOW_INSET);
    expect(pointChatCardSurface("win32")).toBe("translucent");
    expect(pointChatCardSurface("darwin")).toBe("vibrant");
    expect(pointChatCardSurface("linux")).toBe("solid");

    const anchored = computeAnchoredCardBounds({
      target: { x: 400, y: 200, width: 120, height: 40 },
      workArea: WORK_AREA,
      stage: "composer",
      shadowInset: inset,
    });
    expect(anchored.bounds.width).toBe(
      anchored.visibleBounds.width + inset * 2,
    );
    expect(anchored.bounds.height).toBe(
      anchored.visibleBounds.height + inset * 2,
    );
    expect(anchored.bounds.x).toBe(anchored.visibleBounds.x - inset);
    expect(anchored.bounds.y).toBe(anchored.visibleBounds.y - inset);
  });

  it("builds non-activating macOS panel options without fullscreen for overlay and card", () => {
    const macOverlay = buildPointOverlayWindowOptions("darwin", {
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
    });
    expect(macOverlay.type).toBe("panel");
    expect(macOverlay.fullscreen).toBeUndefined();
    expect(macOverlay.fullscreenable).toBe(false);
    expect(macOverlay.transparent).toBe(true);
    expect(macOverlay.hasShadow).toBe(false);

    const macCard = buildPointCardWindowOptions(
      "darwin",
      { x: 100, y: 100, width: 424, height: 148 },
      "#ffffff",
    );
    expect(macCard.type).toBe("panel");
    expect(macCard.vibrancy).toBe("under-window");
    expect(macCard.transparent).toBe(true);

    const winCard = buildPointCardWindowOptions(
      "win32",
      { x: 100, y: 100, width: 456, height: 180 },
      "#ffffff",
    );
    expect(winCard.transparent).toBe(true);
    expect(winCard.hasShadow).toBe(false);
    expect(winCard.thickFrame).toBe(false);

    const linuxCard = buildPointCardWindowOptions(
      "linux",
      { x: 100, y: 100, width: 424, height: 148 },
      "#07080a",
    );
    expect(linuxCard.transparent).toBe(false);
    expect(linuxCard.backgroundColor).toBe("#07080a");
  });

  it("selects the target display on multi-monitor setups with negative coordinates", () => {
    const displays = [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 25, width: 1440, height: 875 },
        scaleFactor: 2,
      },
      {
        id: 2,
        bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
        workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
        scaleFactor: 1,
      },
    ];
    const picked = selectTargetDisplay(
      { x: -800, y: 300, width: 240, height: 90 },
      displays,
    );
    expect(picked?.id).toBe(2);
  });
});
