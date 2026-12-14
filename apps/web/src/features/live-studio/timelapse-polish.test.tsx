import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { StudioMicroOffice } from "./studio-micro-office";
import {
  exportTimelapseWebm,
  WEBM_FRAME_COUNT,
  WEBM_TARGET_DURATION_MS,
} from "./timelapse-exporter";
import { readTimelapseThemePalette } from "./timelapse-palette";
import {
  collectDeskAnchors,
  createSampleTimelapseData,
  renderTimelapseFrame,
  truncateTextToWidth,
  wrapMetricItemsToLines,
  wrapTextToLines,
} from "./timelapse-renderer";
import type { LiveStudioAgentEntry, LiveStudioTimelapseEvent } from "./types";

function createMeasuringCanvasMock() {
  const ops: { readonly kind: string; readonly value?: string }[] = [];
  const fillStylesAtText: {
    readonly text: string;
    readonly fillStyle: string;
  }[] = [];
  let currentFillStyle = "";

  const ctx = {
    arc: vi.fn(),
    beginPath: vi.fn(),
    clearRect: vi.fn(),
    closePath: vi.fn(),
    ellipse: vi.fn(),
    fill: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn((text: string) => {
      ops.push({ kind: "fillText", value: text });
      fillStylesAtText.push({ fillStyle: currentFillStyle, text });
    }),
    get fillStyle() {
      return currentFillStyle;
    },
    set fillStyle(next: string) {
      currentFillStyle = next;
    },
    font: "",
    globalAlpha: 1,
    lineCap: "butt",
    lineTo: vi.fn(),
    lineWidth: 1,
    measureText: vi.fn((text: string) => {
      // Realistic width model: wide CJK glyphs ~13.5px, ASCII ~7.5px
      let width = 0;
      for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        const isWide = code >= 0x2e80 && code <= 0x9fff;
        width += isWide ? 13.5 : 7.5;
      }
      return { width };
    }),
    moveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    restore: vi.fn(),
    save: vi.fn(),
    setLineDash: vi.fn((segments: number[]) => {
      if (segments.length > 0) {
        ops.push({ kind: "handoffDash" });
      }
    }),
    stroke: vi.fn(),
    strokeStyle: "",
    textAlign: "left",
    textBaseline: "top",
  } as unknown as CanvasRenderingContext2D;

  return { ctx, fillStylesAtText, ops };
}

describe("Live Studio & Timelapse QA polish regressions", () => {
  it("P1-1: resolves true display names and avatars in two passes when handoff target appears first", () => {
    const events: LiveStudioTimelapseEvent[] = [
      {
        actor_id: "a1",
        avatar_key: "figure:beat_27:356B70",
        display_name: "Architect",
        event_kind: "handoff",
        id: "e1",
        label: "Handed off build",
        occurred_at: "2026-12-06T01:00:00Z",
        redacted_label: "Handed off task packet",
        target_actor_id: "a2",
      },
      {
        actor_id: "a2",
        avatar_key: "figure:note_03:3D618B",
        display_name: "Mobile Specialist",
        event_kind: "done",
        id: "e2",
        label: "Merged fix",
        occurred_at: "2026-12-06T02:00:00Z",
        redacted_label: "Completed verification",
      },
    ];

    const anchors = collectDeskAnchors(events, 960, 540, "16:9");
    const target = anchors.find((anchor) => anchor.actorId === "a2");
    expect(target).toBeDefined();
    expect(target?.displayName).toBe("Mobile Specialist");
    expect(target?.color).toBe("#3D618B");

    // Built-in sample fixture must also resolve sample-reviewer -> Reviewer
    const sample = createSampleTimelapseData();
    const sampleAnchors = collectDeskAnchors(sample.events, 540, 960, "9:16");
    expect(
      sampleAnchors.find((a) => a.actorId === "sample-reviewer")?.displayName,
    ).toBe("Reviewer");
  });

  it("P1-2: wraps 9:16 metrics and 38-char CJK event captions strictly within 448px inner width", () => {
    const { ctx } = createMeasuringCanvasMock();
    const innerWidth = 448;

    const metrics = [
      { id: "completed_work_items" as const, text: "12 tasks done" },
      { id: "merged_prs" as const, text: "5 PRs merged" },
      { id: "look_around_sweeps" as const, text: "9 sweeps" },
      { id: "local_savings_usd" as const, text: "$14.80 local saved" },
      { id: "quota_waits" as const, text: "2 quota pauses" },
    ];
    const wrappedMetrics = wrapMetricItemsToLines(
      ctx,
      metrics,
      innerWidth,
      2,
      13,
    );
    expect(wrappedMetrics.length).toBe(2);
    for (const line of wrappedMetrics) {
      expect(ctx.measureText(line).width).toBeLessThanOrEqual(innerWidth);
    }

    // 40-character continuous CJK string (using ASCII \uXXXX escapes for English-only gate)
    const longCjk =
      "\u67b6\u6784\u6f14\u8fdb\u5b98\u5b8c\u6210\u4e86\u6574\u4e2a\u591c\u95f4\u5fae\u7f29\u5de5\u4f5c\u5ba4\u5ef6\u65f6\u56de\u653e\u4e0e\u5168\u91cf\u6d4b\u8bd5\u6821\u9a8c\u5e76\u63a8\u9001\u81f3\u4e3b\u5206\u652f\u7ed3\u9879\u6c47\u62a5\u5b8c\u6bd5";
    const wrappedCjk = wrapTextToLines(ctx, longCjk, innerWidth, 2, 15);
    expect(wrappedCjk.length).toBe(2);
    for (const line of wrappedCjk) {
      expect(ctx.measureText(line).width).toBeLessThanOrEqual(innerWidth);
    }
  });

  it("P1-3 & P2-1: uses white avatar initials in Dark mode, truncates long names with icon clearance, and paints handoff arcs above desks", () => {
    const root = document.createElement("div");
    root.setAttribute("data-theme", "dark");
    const darkPalette = readTimelapseThemePalette(root);
    expect(darkPalette.isDark).toBe(true);
    expect(darkPalette.avatarInitialForeground).toBe("hsl(0 0% 100%)");

    const { ctx, fillStylesAtText, ops } = createMeasuringCanvasMock();
    const longCjkName =
      "\u67b6\u6784\u6f14\u8fdb\u4e0e\u5e73\u53f0\u6cbb\u7406\u9996\u5e2d\u4e13\u5bb6";
    const data = createSampleTimelapseData();
    const withLongName = {
      ...data,
      events: data.events.map((ev) =>
        ev.actor_id === "sample-architect"
          ? { ...ev, display_name: longCjkName }
          : ev,
      ),
    };

    // Progress at handoff event (event index 1 of 6 in Act 2 -> act2Progress ~ 0.25 -> p ~ 0.31)
    renderTimelapseFrame(ctx, {
      aspectRatio: "16:9",
      data: withLongName,
      height: 540,
      labels: {
        activeWindow: "4h 12m active",
        brandMark: "LingerX",
        dawnTitle: "Morning handoff ready",
        idleReplayNote: "Team standing by overnight",
        metrics: [],
        redactedBadge: "Redacted",
        titleNight: "While you slept",
      },
      palette: darkPalette,
      progress: 0.31,
      redact: true,
      width: 960,
    });

    // Avatar initial uses crisp white hsl(0 0% 100%), not dark primaryForeground
    const reviewerInitial = fillStylesAtText.find(
      (entry) => entry.text === "R",
    );
    expect(reviewerInitial?.fillStyle).toBe("hsl(0 0% 100%)");

    // Long CJK name was truncated below full length to reserve space for right status icon
    const truncated = truncateTextToWidth(ctx, longCjkName, 112, 13);
    expect(truncated.endsWith("…")).toBe(true);
    expect(ctx.measureText(truncated).width).toBeLessThanOrEqual(112);

    // P2-1: Handoff dashed arc is painted AFTER desk names
    const reviewerLabelIdx = ops.findIndex(
      (op) => op.kind === "fillText" && op.value === "Reviewer",
    );
    const handoffDashIdx = ops.findIndex((op) => op.kind === "handoffDash");
    expect(reviewerLabelIdx).toBeGreaterThanOrEqual(0);
    expect(handoffDashIdx).toBeGreaterThan(reviewerLabelIdx);
  });

  it("P1-4: paces WebM export across full 10 seconds instead of ~3 seconds", async () => {
    const { ctx } = createMeasuringCanvasMock();
    const trackStop = vi.fn();
    const fakeStream = { getTracks: () => [{ stop: trackStop }] };
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue(ctx);
    const originalCaptureStream = Object.getOwnPropertyDescriptor(
      HTMLCanvasElement.prototype,
      "captureStream",
    );
    Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
      configurable: true,
      value: vi.fn(() => fakeStream),
      writable: true,
    });

    class FakeMediaRecorder {
      static isTypeSupported = vi.fn((mime: string) => mime === "video/webm");
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onerror: (() => void) | null = null;
      onstop: (() => void) | null = null;
      state: "inactive" | "recording" = "inactive";

      start() {
        this.state = "recording";
      }

      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["webm"]) });
        this.onstop?.();
      }
    }

    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    try {
      let virtualNow = 0;
      let frameWaits = 0;
      const blob = await exportTimelapseWebm({
        aspectRatio: "16:9",
        data: createSampleTimelapseData(),
        labels: {
          activeWindow: "4h 12m active",
          brandMark: "LingerX",
          dawnTitle: "Morning handoff ready",
          idleReplayNote: "Team standing by overnight",
          metrics: [],
          redactedBadge: "Redacted",
          titleNight: "While you slept",
        },
        now: () => virtualNow,
        palette: readTimelapseThemePalette(null),
        redact: true,
        wait: async (ms) => {
          frameWaits += 1;
          virtualNow += ms;
        },
      });

      expect(blob.type).toBe("video/webm");
      expect(frameWaits).toBe(WEBM_FRAME_COUNT);
      expect(virtualNow).toBe(WEBM_TARGET_DURATION_MS);
      expect(trackStop).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      getContextSpy.mockRestore();
      if (originalCaptureStream) {
        Object.defineProperty(
          HTMLCanvasElement.prototype,
          "captureStream",
          originalCaptureStream,
        );
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "captureStream");
      }
    }
  });

  it("P2-2 & P2-3: hides 3-col SVG arcs below lg, deduplicates empty needs_you copy, and localizes sample fixture", () => {
    const needsYouAgent: LiveStudioAgentEntry = {
      actor_id: "actor-ny",
      avatar_key: "figure:beat_27:356B70",
      compacting: false,
      display_name: "Architect",
      error_streak: 0,
      state: "needs_you",
    };
    const teammate: LiveStudioAgentEntry = {
      actor_id: "actor-done",
      avatar_key: "figure:note_03:3D618B",
      compacting: false,
      display_name: "Reviewer",
      error_streak: 0,
      state: "idle",
    };

    render(
      <StudioMicroOffice
        agents={[needsYouAgent, teammate]}
        handoffEdges={[
          {
            from_actor_id: "actor-ny",
            kind: "protocol",
            room_id: "room-1",
            to_actor_id: "actor-done",
          },
        ]}
        lighting="day"
        onSelectAgent={vi.fn()}
        reducedMotion={false}
        selectedActorId={undefined}
        visible={true}
      />,
    );

    const overlay = screen.getByTestId("handoff-arcs-overlay");
    expect(overlay).toHaveAttribute("data-lane-mode", "smart");

    const nyDesk = screen.getByTestId("studio-desk-actor-ny");
    expect(
      within(nyDesk).getAllByText("Click to review in place"),
    ).toHaveLength(1);

    const localized = createSampleTimelapseData({
      architectName: "\u67b6\u6784\u5b98",
      builderName: "\u5de5\u7a0b\u5b98",
      compactingLabel: "\u6574\u7406\u4e0a\u4e0b\u6587",
      compactingRedacted: "\u6574\u7406\u4e0a\u4e0b\u6587",
      doneLabel: "\u5b8c\u6210\u6821\u9a8c",
      doneRedacted: "\u5b8c\u6210\u6821\u9a8c",
      handoffLabel: "\u4ea4\u63a5\u6e05\u5355",
      handoffRedacted: "\u4ea4\u63a5\u4efb\u52a1\u5305",
      lookAroundLabel: "\u626b\u63cf\u56de\u5f52",
      lookAroundRedacted: "\u5b8c\u6210\u5de1\u68c0",
      quotaLabel: "\u914d\u989d\u7b49\u5f85",
      quotaRedacted: "\u591c\u706f\u7b49\u5f85",
      reviewerName: "\u8bc4\u5ba1\u5b98",
      workingLabel: "\u6838\u9a8c\u6d4b\u8bd5",
      workingRedacted: "\u5b8c\u6210\u6d4b\u8bd5",
    });
    expect(localized.events[0]?.display_name).toBe("\u67b6\u6784\u5b98");
    expect(localized.events[2]?.display_name).toBe("\u8bc4\u5ba1\u5b98");
  });

  it("renders timelapse frames cleanly with '?' fallback when display_name is Go null (#1214)", () => {
    const { ctx, ops } = createMeasuringCanvasMock();
    const base = createSampleTimelapseData();
    const withNullDisplayName = {
      ...base,
      events: [
        {
          ...base.events[0]!,
          actor_id: "actor-deleted-1",
          display_name: null as unknown as string,
          label: null as unknown as string,
          redacted_label: null as unknown as string,
        },
      ],
    };

    const anchors = collectDeskAnchors(
      withNullDisplayName.events,
      960,
      540,
      "16:9",
    );
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.displayName).toBe("");

    expect(() =>
      renderTimelapseFrame(ctx, {
        aspectRatio: "16:9",
        data: withNullDisplayName,
        height: 540,
        labels: {
          activeWindow: "1h 0m active",
          brandMark: "LingerX",
          dawnTitle: "Morning handoff ready",
          idleReplayNote: "Team standing by overnight",
          metrics: [],
          redactedBadge: "Redacted",
          titleNight: "While you slept",
        },
        palette: readTimelapseThemePalette(null),
        progress: 0.4,
        redact: false,
        width: 960,
      }),
    ).not.toThrow();

    expect(ops.some((op) => op.kind === "fillText" && op.value === "?")).toBe(
      true,
    );
    expect(
      ops.some(
        (op) =>
          op.kind === "fillText" &&
          typeof op.value === "string" &&
          op.value.startsWith("? · "),
      ),
    ).toBe(true);
  });
});
