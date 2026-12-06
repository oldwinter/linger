import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { stubModule, tempDirectory, testHost } from "../test-support.js";
import { ScreenRecallModule } from "./module.js";
import { RecallStore } from "./recall-store.js";
import {
  LocalOnlySecurityError,
  type ActiveWindowInfo,
  type CapturedFrame,
  type ExtractedVisionMetadata,
} from "./types.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("ScreenRecallModule", () => {
  it("starts default-OFF, supports opt-in capture, pause 30m, Delete Last Hour, and Quick Note live context", async () => {
    let nowMs = Date.parse("2026-12-01T14:00:00Z");
    const dataDir = tempDirectory();

    let currentWindow: ActiveWindowInfo = {
      windowId: "win-1",
      appName: "Arc",
      windowTitle: "Rust Async Book — Tokio Runtime",
    };

    const recall = new ScreenRecallModule({
      dataDir,
      now: () => nowMs,
      capturer: {
        getActiveWindow: async () => currentWindow,
        captureActiveWindow: async (window): Promise<CapturedFrame> => ({
          window,
          capturedAtMs: nowMs,
          mimeType: "image/png",
          imageBytes: Buffer.from(`png-${window.windowId}-${nowMs}`),
        }),
      },
      indexer: {
        indexFrame: async (frame): Promise<ExtractedVisionMetadata> => ({
          app_name: frame.window.appName,
          window_title: frame.window.windowTitle,
          summary: `Reading ${frame.window.windowTitle}`,
          extracted_text: "tokio::spawn async runtime tasks",
          visual_tags: ["rust", "docs"],
          dominant_colors: ["amber", "dark"],
          urls: ["https://tokio.rs/tokio/tutorial"],
        }),
      },
    });

    const host = testHost([stubModule("Config"), recall]);
    await host.start();

    // Strictly default-OFF.
    const initial = recall.getSnapshot();
    expect(initial.config.enabled).toBe(false);
    expect(initial.running).toBe(false);
    expect((await recall.captureOnce()).kind).toBe("skipped_privacy");

    // Opt in and capture first frame at 14:00.
    recall.updateConfig({ enabled: true, rawFrameRetentionHours: 24 });
    const first = await recall.captureOnce();
    expect(first.kind).toBe("captured");

    // Capture a second frame two hours later at 16:00.
    nowMs = Date.parse("2026-12-01T16:00:00Z");
    currentWindow = {
      windowId: "win-2",
      appName: "Linear",
      windowTitle: "LNG-402 Local Vision Polish",
    };
    const second = await recall.captureOnce();
    expect(second.kind).toBe("captured");

    // Quick Note live context returns the latest frame cleanly.
    const context = recall.getCurrentScreenContext();
    expect(context.available).toBe(true);
    expect(context.stale).toBe(false);
    expect(context.app_name).toBe("Linear");

    // Pause for 30 minutes blocks capture until resumed.
    recall.pause(30 * 60_000);
    expect(recall.getSnapshot().paused).toBe(true);
    expect(recall.getSnapshot().pausedUntil).toBe("2026-12-01T16:30:00.000Z");
    expect((await recall.captureOnce()).kind).toBe("skipped_privacy");

    recall.resume();
    expect(recall.getSnapshot().paused).toBe(false);

    // User privacy exclusions CRUD works.
    recall.addBlockedApp("Slack");
    recall.addBlockedTitlePattern("Salary");
    expect(recall.getSnapshot().config.exclusions.blockedApps).toContain(
      "Slack",
    );
    expect(
      recall.getSnapshot().config.exclusions.blockedTitlePatterns,
    ).toContain("Salary");
    recall.removeBlockedApp("Slack");
    recall.removeBlockedTitlePattern("Salary");
    expect(recall.getSnapshot().config.exclusions.blockedApps).toEqual([]);

    // Delete Last Hour purges 16:00 record while keeping 14:00 record.
    const deleted = recall.deleteLastHour();
    expect(deleted.deletedRecords).toBe(1);
    expect(recall.search().items).toHaveLength(1);
    expect(recall.search().items[0]!.app_name).toBe("Arc");

    await host.stop("quit");
  });

  it("refuses non-loopback VLM and OCR URLs in updateConfig", async () => {
    const recall = new ScreenRecallModule({ dataDir: tempDirectory() });
    const host = testHost([stubModule("Config"), recall]);
    await host.start();

    expect(() =>
      recall.updateConfig({
        localVlmUrl: "https://api.anthropic.com/v1/messages",
      }),
    ).toThrow(LocalOnlySecurityError);

    expect(() =>
      recall.updateConfig({
        localOcrUrl: "https://vision.googleapis.com/v1/images:annotate",
      }),
    ).toThrow(LocalOnlySecurityError);

    await host.stop("quit");
  });

  it("aborts and discards in-flight capture on pause/stop and avoids 32-bit timer overflow on long pause", async () => {
    vi.useFakeTimers();
    let nowMs = Date.parse("2026-12-01T14:00:00Z");
    const dataDir = tempDirectory();

    let resolveIndex!: (meta: ExtractedVisionMetadata) => void;
    let observedAborted = false;

    const recall = new ScreenRecallModule({
      dataDir,
      now: () => nowMs,
      capturer: {
        getActiveWindow: async () => ({
          windowId: "w-slow",
          appName: "Notes",
          windowTitle: "Draft",
        }),
        captureActiveWindow: async (window): Promise<CapturedFrame> => ({
          window,
          capturedAtMs: nowMs,
          mimeType: "image/png",
          imageBytes: Buffer.from("slow-png"),
        }),
      },
      indexer: {
        indexFrame: async (_frame, _config, signal) => {
          signal?.addEventListener("abort", () => {
            observedAborted = true;
          });
          return new Promise<ExtractedVisionMetadata>((resolve) => {
            resolveIndex = resolve;
          });
        },
      },
    });

    const host = testHost([stubModule("Config"), recall]);
    await host.start();
    recall.updateConfig({ enabled: true, rawFrameRetentionHours: 24 });

    // Start capture, then pause while indexFrame is still in flight.
    const inFlight = recall.captureOnce();
    await Promise.resolve();
    await Promise.resolve();
    recall.pause(30 * 24 * 60 * 60_000); // > 24.8 days (exceeds 32-bit setTimeout max)
    expect(observedAborted).toBe(true);

    // Even if the slow indexer resolves anyway, the invalidated frame MUST NOT commit.
    resolveIndex({
      app_name: "Notes",
      window_title: "Draft",
      summary: "Should not persist",
      extracted_text: "secret",
      visual_tags: [],
      dominant_colors: [],
      urls: [],
    });
    const outcome = await inFlight;
    expect(outcome.kind).toBe("skipped_privacy");
    expect(recall.search().items).toHaveLength(0);

    // Advancing 10 seconds must NOT prematurely resume a 30-day pause via 32-bit overflow.
    nowMs += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(recall.getSnapshot().paused).toBe(true);

    await host.stop("quit");
  });

  it("defers disk index loading out of constructor and skips loading records.ndjson on default-OFF start while preserving symlink checks", async () => {
    const dataDir = tempDirectory();
    const seedStore = new RecallStore({ dataDir });
    seedStore.insertRecord({
      id: "rec-deferred-1",
      captured_at: "2026-12-01T14:00:00.000Z",
      app_name: "Arc",
      window_title: "Deferred Load Test",
      summary: "Deferred index entry",
      extracted_text: "deferred token verification",
      visual_tags: ["perf"],
      dominant_colors: ["blue"],
      urls: [],
      frame_hash: "h1",
      raw_frame_path: null,
      raw_frame_purged_at: null,
      capture_reason: "manual",
    });

    const deferredStore = new RecallStore({ dataDir, deferLoad: true });
    expect(deferredStore.isMetaLoaded()).toBe(false);
    expect(deferredStore.isRecordsLoaded()).toBe(false);
    await deferredStore.loadMetaAsync();
    expect(deferredStore.isMetaLoaded()).toBe(true);
    expect(deferredStore.isRecordsLoaded()).toBe(false);
    await deferredStore.loadRecordsAsync();
    expect(deferredStore.isRecordsLoaded()).toBe(true);
    expect(deferredStore.search({ query: "deferred" }).items).toHaveLength(1);

    // Module orders itself after WindowManager and hydrates persisted records lazily.
    const startOrder: string[] = [];
    const recall = new ScreenRecallModule({ dataDir });
    expect(recall.startAfter).toContain("WindowManager");
    const host = testHost([
      stubModule("Config"),
      {
        name: "WindowManager",
        dependsOn: ["Config"],
        start: async () => {
          startOrder.push("WindowManager");
        },
        stop: async () => {},
      },
      {
        name: "Observer",
        dependsOn: ["ScreenRecall"],
        start: async () => {
          startOrder.push("AfterScreenRecall");
        },
        stop: async () => {},
      },
      recall,
    ]);
    await host.start();
    expect(startOrder).toEqual(["WindowManager", "AfterScreenRecall"]);
    expect(recall.search({ query: "deferred" }).items).toHaveLength(1);
    await host.stop("quit");

    if (process.platform !== "win32") {
      const symlinkDataDir = tempDirectory();
      const outside = path.join(tempDirectory(), "outside-meta.json");
      writeFileSync(
        outside,
        JSON.stringify({
          version: 1,
          config: { enabled: true },
          paused: false,
          pausedUntilMs: null,
          stats: {},
        }),
      );
      symlinkSync(outside, path.join(symlinkDataDir, "meta.json"));
      const symStore = new RecallStore({
        dataDir: symlinkDataDir,
        deferLoad: true,
      });
      await symStore.loadMetaAsync();
      expect(symStore.config().enabled).toBe(false);
    }
  });
});
