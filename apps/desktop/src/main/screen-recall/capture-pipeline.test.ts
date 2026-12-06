import { existsSync, readdirSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { tempDirectory } from "../test-support.js";
import {
  CapturePipeline,
  computePerceptualSignature,
  visualDeltaRatio,
} from "./capture-pipeline.js";
import { RecallStore } from "./recall-store.js";
import type {
  ActiveWindowInfo,
  CapturedFrame,
  ExtractedVisionMetadata,
  ScreenCapturer,
} from "./types.js";
import type { VisionIndexer } from "./vision-indexer.js";

function makeLuma(value: number): number[] {
  return new Array<number>(64).fill(value);
}

describe("capture-pipeline", () => {
  it("computes zero delta for identical frames and proportional delta for visual changes", () => {
    const a = computePerceptualSignature({
      imageBytes: Buffer.from("frame-a"),
      lumaGrid: makeLuma(20),
    });
    const b = computePerceptualSignature({
      imageBytes: Buffer.from("frame-a"),
      lumaGrid: makeLuma(20),
    });
    const c = computePerceptualSignature({
      imageBytes: Buffer.from("frame-c"),
      lumaGrid: makeLuma(220),
    });

    expect(visualDeltaRatio(a, b)).toBe(0);
    expect(visualDeltaRatio(a, c)).toBeGreaterThan(0.7);
  });

  it("triggers only on window switch or perceptual delta and never reads excluded password-manager pixels", async () => {
    const dataDir = tempDirectory();
    let nowMs = Date.parse("2026-12-01T12:00:00Z");
    const store = new RecallStore({ dataDir, now: () => nowMs });
    store.updateConfig({
      enabled: true,
      minCaptureGapMs: 2_000,
      visualDeltaThreshold: 0.15,
      rawFrameRetentionHours: 24,
    });

    let activeWindow: ActiveWindowInfo = {
      windowId: "w-1",
      appName: "VS Code",
      windowTitle: "index.ts",
    };
    let currentBytes = Buffer.from("frame-1-content");
    let currentLuma = makeLuma(40);

    const captureSpy = vi.fn(
      async (win: ActiveWindowInfo): Promise<CapturedFrame> => ({
        window: win,
        capturedAtMs: nowMs,
        mimeType: "image/png",
        imageBytes: currentBytes,
        lumaGrid: currentLuma,
      }),
    );

    const capturer: ScreenCapturer = {
      getActiveWindow: async () => activeWindow,
      captureActiveWindow: captureSpy,
    };

    const indexSpy = vi.fn(
      async (frame: CapturedFrame): Promise<ExtractedVisionMetadata> => ({
        app_name: frame.window.appName,
        window_title: frame.window.windowTitle,
        summary: `Viewing ${frame.window.windowTitle}`,
        extracted_text: "const sentinel = true;",
        visual_tags: ["code"],
        dominant_colors: ["slate"],
        urls: [],
      }),
    );
    const indexer: VisionIndexer = { indexFrame: indexSpy };

    const pipeline = new CapturePipeline({
      capturer,
      indexer,
      store,
      now: () => nowMs,
    });

    // 1) Initial window captures as window_switch.
    const first = await pipeline.evaluateOnce();
    expect(first.kind).toBe("captured");
    if (first.kind === "captured") {
      expect(first.record.capture_reason).toBe("window_switch");
      expect(first.record.raw_frame_path).not.toBeNull();
      expect(existsSync(first.record.raw_frame_path!)).toBe(true);
    }

    // 2) Same window with minor visual noise (<15%) after cooldown is skipped without calling VLM.
    nowMs += 5_000;
    currentBytes = Buffer.from("frame-1-minor-cursor-blink");
    currentLuma = makeLuma(45);
    const unchanged = await pipeline.evaluateOnce();
    expect(unchanged.kind).toBe("skipped_unchanged");
    expect(indexSpy).toHaveBeenCalledTimes(1);

    // 3) Same window with large visual change (>15%) triggers visual_delta capture.
    nowMs += 5_000;
    currentBytes = Buffer.from("frame-2-major-diff-screen");
    currentLuma = makeLuma(200);
    const changed = await pipeline.evaluateOnce();
    expect(changed.kind).toBe("captured");
    if (changed.kind === "captured") {
      expect(changed.record.capture_reason).toBe("visual_delta");
    }
    expect(indexSpy).toHaveBeenCalledTimes(2);

    // 4) Switching to 1Password is blocked BEFORE captureActiveWindow is ever called.
    const callsBeforePrivacy = captureSpy.mock.calls.length;
    nowMs += 5_000;
    activeWindow = {
      windowId: "w-vault",
      appName: "1Password",
      windowTitle: "Personal Vault",
    };
    const blocked = await pipeline.evaluateOnce();
    expect(blocked.kind).toBe("skipped_privacy");
    expect(captureSpy.mock.calls.length).toBe(callsBeforePrivacy);
    expect(store.stats().skippedPrivacy).toBe(1);
    expect(store.stats().skippedUnchanged).toBe(1);
  });

  it("never writes raw image files to disk when rawFrameRetentionHours is 0", async () => {
    const dataDir = tempDirectory();
    const nowMs = Date.parse("2026-12-01T12:00:00Z");
    const store = new RecallStore({ dataDir, now: () => nowMs });
    store.updateConfig({
      enabled: true,
      rawFrameRetentionHours: 0,
    });

    const pipeline = new CapturePipeline({
      capturer: {
        getActiveWindow: async () => ({
          windowId: "w-notes",
          appName: "Notes",
          windowTitle: "Sprint Plan",
        }),
        captureActiveWindow: async (window) => ({
          window,
          capturedAtMs: nowMs,
          mimeType: "image/png",
          imageBytes: Buffer.from("ephemeral-frame-bytes"),
        }),
      },
      indexer: {
        indexFrame: async () => ({
          app_name: "Notes",
          window_title: "Sprint Plan",
          summary: "Sprint backlog checklist",
          extracted_text: "Ship local recall",
          visual_tags: ["notes"],
          dominant_colors: ["cream"],
          urls: [],
        }),
      },
      store,
      now: () => nowMs,
    });

    const outcome = await pipeline.evaluateOnce();
    expect(outcome.kind).toBe("captured");
    if (outcome.kind === "captured") {
      expect(outcome.record.raw_frame_path).toBeNull();
      expect(outcome.record.raw_frame_purged_at).not.toBeNull();
    }
    expect(
      existsSync(store.framesDir()) ? readdirSync(store.framesDir()) : [],
    ).toEqual([]);
  });

  it("enforces raw frame byte quotas, skips oversized raw frames, and redacts secrets before persisting records", async () => {
    const dataDir = tempDirectory();
    let nowMs = Date.parse("2026-12-01T12:00:00Z");
    const store = new RecallStore({ dataDir, now: () => nowMs });
    store.updateConfig({
      enabled: true,
      rawFrameRetentionHours: 24,
      minCaptureGapMs: 500,
    });

    let frameIdx = 0;
    let frameSize = 60;
    const fakeToken = ["sk", "-proj-", "SyntheticPipelineSecret8888"].join("");
    const pipeline = new CapturePipeline({
      store,
      now: () => nowMs,
      maxRawFrameBytes: 80,
      maxTotalRawFramesBytes: 100,
      capturer: {
        getActiveWindow: async () => ({
          windowId: `w-${frameIdx}`,
          appName: "VS Code",
          windowTitle: `doc-${frameIdx}.ts`,
        }),
        captureActiveWindow: async (window) => ({
          window,
          capturedAtMs: nowMs,
          mimeType: "image/png",
          imageBytes: Buffer.alloc(frameSize, frameIdx + 1),
        }),
      },
      indexer: {
        indexFrame: async (frame) => ({
          app_name: frame.window.appName,
          window_title: frame.window.windowTitle,
          summary: `Editing with ${fakeToken}`,
          extracted_text: `Authorization: Bearer pipe_secret_tok`,
          visual_tags: ["code"],
          dominant_colors: ["dark"],
          urls: [],
        }),
      },
    });

    // Capture 1 (60 bytes) fits within 100-byte total quota.
    frameIdx = 1;
    const r1 = await pipeline.evaluateOnce();
    expect(r1.kind).toBe("captured");
    const path1 = r1.kind === "captured" ? r1.record.raw_frame_path! : "";
    expect(existsSync(path1)).toBe(true);
    if (r1.kind === "captured") {
      expect(r1.record.summary).not.toContain(fakeToken);
      expect(r1.record.extracted_text).not.toContain("pipe_secret_tok");
    }

    // Capture 2 (60 bytes -> 120 bytes > 100 quota) evicts oldest frame (path1) while keeping record 1.
    nowMs += 5_000;
    frameIdx = 2;
    const r2 = await pipeline.evaluateOnce();
    expect(r2.kind).toBe("captured");
    expect(existsSync(path1)).toBe(false);
    expect(store.records()).toHaveLength(2);
    expect(
      store.records().find((r) => r.window_title === "doc-1.ts")
        ?.raw_frame_path,
    ).toBeNull();

    // Capture 3 (120 bytes > 80 maxRawFrameBytes) indexes metadata without persisting raw image.
    nowMs += 5_000;
    frameIdx = 3;
    frameSize = 120;
    const r3 = await pipeline.evaluateOnce();
    expect(r3.kind).toBe("captured");
    if (r3.kind === "captured") {
      expect(r3.record.raw_frame_path).toBeNull();
      expect(r3.record.raw_frame_purged_at).not.toBeNull();
    }
  });
});
