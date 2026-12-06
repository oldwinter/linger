// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import { encodeGif89a } from "./gif-encoder";
import { exportTimelapseGif } from "./timelapse-exporter";
import { readTimelapseThemePalette } from "./timelapse-palette";
import {
  buildTimelapseMetricItems,
  createSampleTimelapseData,
  getTimelapseEventDisplayText,
  renderTimelapseFrame,
} from "./timelapse-renderer";

function makeSolidFrame(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

describe("pure-TS GIF89a encoder and timelapse renderer", () => {
  it("emits a compliant GIF89a header, dimensions, NETSCAPE2.0 loop, GCE, LZW stream, and 0x3B trailer", () => {
    const width = 16;
    const height = 12;
    const bytes = encodeGif89a({
      frames: [
        { delayMs: 120, rgba: makeSolidFrame(width, height, 248, 247, 242) },
        { delayMs: 200, rgba: makeSolidFrame(width, height, 30, 30, 27) },
      ],
      height,
      loopCount: 0,
      width,
    });

    // Header magic: "GIF89a"
    const header = String.fromCharCode(...bytes.slice(0, 6));
    expect(header).toBe("GIF89a");

    // Logical screen width & height (little-endian uint16)
    expect(bytes[6]! | (bytes[7]! << 8)).toBe(width);
    expect(bytes[8]! | (bytes[9]! << 8)).toBe(height);
    // Global color table flag + 256 colors (0xF7)
    expect(bytes[10]).toBe(0xf7);

    // NETSCAPE2.0 application extension starts right after 13-byte header+LSD + 768-byte GCT
    const netscapeOffset = 13 + 768;
    expect(bytes[netscapeOffset]).toBe(0x21);
    expect(bytes[netscapeOffset + 1]).toBe(0xff);
    const appId = String.fromCharCode(
      ...bytes.slice(netscapeOffset + 3, netscapeOffset + 14),
    );
    expect(appId).toBe("NETSCAPE2.0");

    // First Graphic Control Extension immediately follows the 19-byte Netscape block
    const gceOffset = netscapeOffset + 19;
    expect(bytes[gceOffset]).toBe(0x21);
    expect(bytes[gceOffset + 1]).toBe(0xf9);
    expect(bytes[gceOffset + 2]).toBe(0x04);
    // 120ms -> 12 centiseconds
    expect(bytes[gceOffset + 4]! | (bytes[gceOffset + 5]! << 8)).toBe(12);

    // First Image Descriptor immediately follows 8-byte GCE
    const descOffset = gceOffset + 8;
    expect(bytes[descOffset]).toBe(0x2c);
    expect(bytes[descOffset + 5]! | (bytes[descOffset + 6]! << 8)).toBe(width);
    expect(bytes[descOffset + 7]! | (bytes[descOffset + 8]! << 8)).toBe(height);
    // LZW minimum code size = 8
    expect(bytes[descOffset + 10]).toBe(8);

    // Ends with GIF trailer byte 0x3B
    expect(bytes.at(-1)).toBe(0x3b);
  });

  it("hides zero-value metrics and never formats $0.00 for local_savings_usd", () => {
    const formatters = {
      completedItems: (count: number) => `${count} tasks done`,
      localSavings: (amount: string) => `$${amount} local saved`,
      lookAroundSweeps: (count: number) => `${count} sweeps`,
      mergedPrs: (count: number) => `${count} PRs merged`,
      quotaWaits: (count: number) => `${count} quota pauses`,
    };

    const zeroSummary = buildTimelapseMetricItems(
      {
        active_duration_sec: 3600,
        completed_work_items: 2,
        local_savings_usd: 0,
        look_around_sweeps: 0,
        merged_prs: 0,
        quota_waits: 0,
      },
      formatters,
    );
    expect(zeroSummary).toEqual([
      { id: "completed_work_items", text: "2 tasks done" },
    ]);
    expect(zeroSummary.map((item) => item.text).join(" ")).not.toContain(
      "$0.00",
    );

    const positiveSummary = buildTimelapseMetricItems(
      {
        active_duration_sec: 7200,
        completed_work_items: 3,
        local_savings_usd: 4.25,
        look_around_sweeps: 1,
        merged_prs: 2,
        quota_waits: 1,
      },
      formatters,
    );
    expect(positiveSummary.map((item) => item.text)).toEqual([
      "3 tasks done",
      "2 PRs merged",
      "1 sweeps",
      "$4.25 local saved",
      "1 quota pauses",
    ]);
  });

  it("enforces redacted_label over raw label while redact=true during canvas rendering", () => {
    const data = createSampleTimelapseData();
    data.events = [
      {
        actor_id: "actor-1",
        avatar_key: "figure:fox:356B70",
        display_name: "Fox",
        event_kind: "working",
        id: "ev-secret",
        label: "Fixed billing bug in acme-corp/secret-repo",
        occurred_at: data.window_start,
        redacted_label: "Resolved backend build issue",
      },
    ];
    expect(getTimelapseEventDisplayText(data.events[0]!, true)).toBe(
      "Resolved backend build issue",
    );
    expect(getTimelapseEventDisplayText(data.events[0]!, false)).toBe(
      "Fixed billing bug in acme-corp/secret-repo",
    );

    const drawnTexts: string[] = [];
    const ctx = createMockCanvasContext(drawnTexts);
    renderTimelapseFrame(ctx, {
      aspectRatio: "16:9",
      data,
      height: 540,
      labels: {
        activeWindow: "2h 10m active",
        brandMark: "LingerX",
        dawnTitle: "Morning handoff ready",
        idleReplayNote: "Standing by",
        metrics: [],
        redactedBadge: "Redacted",
        titleNight: "While you slept",
      },
      palette: readTimelapseThemePalette(),
      progress: 0.5,
      redact: true,
      width: 960,
    });

    expect(drawnTexts.join(" ")).toContain("Resolved backend build issue");
    expect(drawnTexts.join(" ")).not.toContain("acme-corp/secret-repo");
  });

  it("exports an animated GIF89a Blob with 0%-100% progress callbacks", async () => {
    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    const mockCtx = createMockCanvasContext([]);
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => mockCtx,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    try {
      const progressValues: number[] = [];
      const blob = await exportTimelapseGif({
        aspectRatio: "16:9",
        data: createSampleTimelapseData(),
        labels: {
          activeWindow: "4h 12m active",
          brandMark: "LingerX",
          dawnTitle: "Morning handoff ready",
          idleReplayNote: "Standing by",
          metrics: [{ id: "completed_work_items", text: "4 tasks done" }],
          redactedBadge: "Redacted",
          titleNight: "While you slept",
        },
        onProgress: (percent) => progressValues.push(percent),
        palette: readTimelapseThemePalette(),
        redact: true,
      });

      expect(blob.type).toBe("image/gif");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      expect(String.fromCharCode(...bytes.slice(0, 6))).toBe("GIF89a");
      expect(bytes.at(-1)).toBe(0x3b);
      expect(progressValues.at(-1)).toBe(100);
      expect(progressValues.some((value) => value > 0 && value < 100)).toBe(
        true,
      );
    } finally {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
    }
  });
});

function createMockCanvasContext(
  drawnTexts: string[],
): CanvasRenderingContext2D {
  return {
    arc: vi.fn(),
    beginPath: vi.fn(),
    clearRect: vi.fn(),
    closePath: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: "",
    fillText: vi.fn((text: string) => {
      drawnTexts.push(text);
    }),
    font: "",
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4).fill(180),
      height: h,
      width: w,
    })),
    globalAlpha: 1,
    lineCap: "butt",
    lineTo: vi.fn(),
    lineWidth: 1,
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    moveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
    setLineDash: vi.fn(),
    stroke: vi.fn(),
    strokeStyle: "",
    textAlign: "left",
    textBaseline: "top",
  } as unknown as CanvasRenderingContext2D;
}
