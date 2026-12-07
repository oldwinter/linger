import {
  existsSync,
  mkdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { tempDirectory } from "../test-support.js";
import { RecallStore } from "./recall-store.js";
import {
  DEFAULT_SCREEN_RECALL_CONFIG,
  LocalOnlySecurityError,
  type RecallRecord,
} from "./types.js";

function makeRecord(
  id: string,
  capturedAt: string,
  overrides: Partial<RecallRecord> = {},
): RecallRecord {
  return {
    id,
    captured_at: capturedAt,
    app_name: "Google Chrome",
    window_title: "Default Title",
    summary: "Default summary",
    extracted_text: "Default extracted text",
    visual_tags: ["web"],
    dominant_colors: ["white"],
    urls: [],
    frame_hash: `hash-${id}`,
    raw_frame_path: null,
    raw_frame_purged_at: capturedAt,
    capture_reason: "window_switch",
    ...overrides,
  };
}

describe("RecallStore", () => {
  it("persists NDJSON records across restarts and supports tokenized keyword, app, tag, color, and date-range search", () => {
    const dataDir = tempDirectory();
    let nowMs = Date.parse("2026-12-01T15:00:00Z");
    const store = new RecallStore({ dataDir, now: () => nowMs });

    store.insertRecord(
      makeRecord("rec-1", "2026-12-01T10:00:00Z", {
        app_name: "Figma",
        window_title: "Linger Ambient Recall Mockups",
        summary: "Terracotta header cards with warm monochrome timeline",
        extracted_text: "100% Local Zero Cloud Upload Pause 30m",
        visual_tags: ["design", "mockups"],
        dominant_colors: ["terracotta", "cream"],
        urls: ["https://figma.com/file/linger-ambient"],
      }),
    );
    store.insertRecord(
      makeRecord("rec-2", "2026-12-01T14:55:00Z", {
        app_name: "VS Code",
        window_title: "recall-store.ts — linger",
        summary: "Editing inverted token index in TypeScript",
        extracted_text:
          "export class RecallStore implements local NDJSON search",
        visual_tags: ["code", "typescript"],
        dominant_colors: ["slate", "blue"],
      }),
    );

    // Reload fresh store from NDJSON on disk.
    const reloaded = new RecallStore({ dataDir, now: () => nowMs });
    expect(reloaded.records()).toHaveLength(2);

    // Natural keyword query finds Figma record.
    const figmaHit = reloaded.search({ query: "terracotta mockups" });
    expect(figmaHit.total).toBe(1);
    expect(figmaHit.items[0]!.id).toBe("rec-1");

    // Color & app filters work cleanly.
    const blueCode = reloaded.search({ appName: "VS Code", color: "blue" });
    expect(blueCode.total).toBe(1);
    expect(blueCode.items[0]!.id).toBe("rec-2");

    // Time range filter narrows results.
    const afternoon = reloaded.search({
      from: "2026-12-01T13:00:00Z",
      to: "2026-12-01T16:00:00Z",
    });
    expect(afternoon.total).toBe(1);
    expect(afternoon.items[0]!.id).toBe("rec-2");

    // getCurrentScreenContext exposes live screen context for Quick Note.
    const live = reloaded.getCurrentScreenContext(10 * 60_000);
    expect(live.available).toBe(true);
    expect(live.stale).toBe(false);
    expect(live.app_name).toBe("VS Code");
    expect(live.window_title).toBe("recall-store.ts — linger");

    // Stale flag flips when latest record exceeds maxAgeMs.
    nowMs = Date.parse("2026-12-01T16:00:00Z");
    const stale = reloaded.getCurrentScreenContext(10 * 60_000);
    expect(stale.available).toBe(true);
    expect(stale.stale).toBe(true);
  });

  it("deleteSince removes both structured records and raw frame files from disk", () => {
    const dataDir = tempDirectory();
    const nowMs = Date.parse("2026-12-01T15:00:00Z");
    const store = new RecallStore({ dataDir, now: () => nowMs });
    mkdirSync(store.framesDir(), { recursive: true });

    const oldFrame = path.join(store.framesDir(), "old.png");
    const recentFrame = path.join(store.framesDir(), "recent.png");
    writeFileSync(oldFrame, "old-png");
    writeFileSync(recentFrame, "recent-png");

    store.insertRecord(
      makeRecord("rec-old", "2026-12-01T12:00:00Z", {
        raw_frame_path: oldFrame,
        raw_frame_purged_at: null,
      }),
    );
    store.insertRecord(
      makeRecord("rec-recent", "2026-12-01T14:40:00Z", {
        raw_frame_path: recentFrame,
        raw_frame_purged_at: null,
      }),
    );

    const deleted = store.deleteSince(nowMs - 60 * 60_000);
    expect(deleted.deletedRecords).toBe(1);
    expect(deleted.deletedFiles).toBe(1);
    expect(existsSync(recentFrame)).toBe(false);
    expect(existsSync(oldFrame)).toBe(true);

    // Confirm deletion persisted to NDJSON.
    const reloaded = new RecallStore({ dataDir, now: () => nowMs });
    expect(reloaded.records().map((r) => r.id)).toEqual(["rec-old"]);
  });

  it("enforces loopback URLs on updateConfig and tampered disk meta.json, private file modes, and symlink refusal", () => {
    const dataDir = tempDirectory();
    const store = new RecallStore({ dataDir });

    expect(() =>
      store.updateConfig({
        localVlmUrl: "https://evil.example.com/v1/chat/completions",
      }),
    ).toThrow(LocalOnlySecurityError);

    expect(() =>
      store.updateConfig({
        localOcrUrl: "http://169.254.169.254/ocr",
      }),
    ).toThrow(LocalOnlySecurityError);

    // Tampered meta.json with non-loopback URL resets to safe loopback defaults on reload.
    const metaPath = path.join(dataDir, "meta.json");
    writeFileSync(
      metaPath,
      JSON.stringify({
        config: {
          ...DEFAULT_SCREEN_RECALL_CONFIG,
          localVlmUrl: "https://exfil.example.com/v1/chat/completions",
          localOcrUrl: "http://192.168.1.9:8080/ocr",
        },
        stats: {},
      }),
      { mode: 0o600 },
    );
    const reloaded = new RecallStore({ dataDir });
    expect(reloaded.config().localVlmUrl).toBe(
      DEFAULT_SCREEN_RECALL_CONFIG.localVlmUrl,
    );
    expect(reloaded.config().localOcrUrl).toBeNull();

    // Private permissions enforced on POSIX (0o700 dir / 0o600 meta.json).
    reloaded.updateConfig({ enabled: true });
    if (process.platform !== "win32") {
      expect(statSync(dataDir).mode & 0o077).toBe(0);
      expect(statSync(metaPath).mode & 0o077).toBe(0);
    }

    // Refuses writing through symlinked meta.json.
    const symlinkDir = tempDirectory();
    const outsideTarget = path.join(tempDirectory(), "outside.json");
    writeFileSync(outsideTarget, "{}");
    symlinkSync(outsideTarget, path.join(symlinkDir, "meta.json"));
    const symlinkStore = new RecallStore({ dataDir: symlinkDir });
    expect(() => symlinkStore.updateConfig({ enabled: true })).toThrow(
      LocalOnlySecurityError,
    );

    // Search handles NaN/Infinity pagination and huge queries safely without crashing.
    const safeStore = new RecallStore({ dataDir: tempDirectory() });
    safeStore.insertRecord(makeRecord("rec-safe", "2026-12-01T10:00:00Z"));
    const searchRes = safeStore.search({
      query: "default",
      limit: Number.NaN,
      offset: Number.POSITIVE_INFINITY,
    });
    expect(searchRes.total).toBe(1);
    expect(searchRes.items).toHaveLength(1);

    // Search tokenizes CJK OCR text via bigrams and supports updating indexingMode.
    const cjkStore = new RecallStore({ dataDir: tempDirectory() });
    expect(cjkStore.config().indexingMode).toBe("native_ocr");
    cjkStore.updateConfig({ indexingMode: "local_vlm" });
    expect(cjkStore.config().indexingMode).toBe("local_vlm");
    const invoiceText = "\u53d1\u7968\u62a5\u9500\u6e05\u5355";
    const designText = "\u67b6\u6784\u8bbe\u8ba1\u6587\u6863";
    cjkStore.insertRecord({
      ...makeRecord("rec-cjk-1", "2026-12-01T10:00:00Z"),
      extracted_text: invoiceText,
    });
    cjkStore.insertRecord({
      ...makeRecord("rec-cjk-2", "2026-12-01T10:05:00Z"),
      extracted_text: designText,
    });
    const cjkHit = cjkStore.search({ query: "\u53d1\u7968\u62a5\u9500" });
    expect(cjkHit.items.map((item) => item.id)).toEqual(["rec-cjk-1"]);
  });
});
