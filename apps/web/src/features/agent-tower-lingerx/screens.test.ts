// @vitest-environment jsdom

import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";

import {
  createScreenAtlas,
  getScreenChannelUvRect,
  mapPlaneGeometryToChannel,
  SCREEN_CHANNELS,
} from "./screens";

describe("shared procedural screen atlas (screens.ts)", () => {
  it("lays out all 8 screen channels into non-overlapping [0, 1] UV cells", () => {
    const rects = SCREEN_CHANNELS.map((ch) => ({
      channel: ch,
      rect: getScreenChannelUvRect(ch),
    }));

    expect(rects).toHaveLength(8);
    for (const { rect } of rects) {
      expect(rect.u0).toBeGreaterThanOrEqual(0);
      expect(rect.u1).toBeLessThanOrEqual(1);
      expect(rect.v0).toBeGreaterThanOrEqual(0);
      expect(rect.v1).toBeLessThanOrEqual(1);
      expect(rect.u1).toBeGreaterThan(rect.u0);
      expect(rect.v1).toBeGreaterThan(rect.v0);
    }

    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]!.rect;
        const b = rects[j]!.rect;
        const overlapsX = a.u0 < b.u1 && b.u0 < a.u1;
        const overlapsY = a.v0 < b.v1 && b.v0 < a.v1;
        expect(overlapsX && overlapsY).toBe(false);
      }
    }
  });

  it("remaps PlaneGeometry UVs into the requested channel cell", () => {
    const geom = new THREE.PlaneGeometry(1, 1);
    mapPlaneGeometryToChannel(geom, "needs_you");
    const rect = getScreenChannelUvRect("needs_you");
    const uv = geom.getAttribute("uv");

    for (let i = 0; i < uv.count; i += 1) {
      expect(uv.getX(i)).toBeGreaterThanOrEqual(rect.u0 - 1e-6);
      expect(uv.getX(i)).toBeLessThanOrEqual(rect.u1 + 1e-6);
      expect(uv.getY(i)).toBeGreaterThanOrEqual(rect.v0 - 1e-6);
      expect(uv.getY(i)).toBeLessThanOrEqual(rect.v1 + 1e-6);
    }
    geom.dispose();
  });

  it("throttles canvas redraws at 12fps live, 6fps ambient, and freezes under reduced motion", () => {
    const mockCtx = {
      arc: vi.fn(),
      beginPath: vi.fn(),
      fill: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
      lineCap: "",
      lineTo: vi.fn(),
      lineWidth: 1,
      moveTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      stroke: vi.fn(),
      strokeRect: vi.fn(),
      strokeStyle: "",
    };
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => mockCtx,
    ) as unknown as typeof origGetContext;

    try {
      const atlas = createScreenAtlas();
      // Live mode: 1/12s (~0.083s) interval
      expect(atlas.update(0.02, "live", false)).toBe(true);
      expect(atlas.update(0.05, "live", false)).toBe(false);
      expect(atlas.update(0.12, "live", false)).toBe(true);

      // Ambient mode: 1/6s (~0.166s) interval
      expect(atlas.update(0.2, "ambient", false)).toBe(false);
      expect(atlas.update(0.32, "ambient", false)).toBe(true);

      // Reduced motion skips redraws after initial paint
      expect(atlas.update(5.0, "live", true)).toBe(false);

      atlas.dispose();
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
    }
  });
});
