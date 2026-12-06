import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { redactDiagnostics } from "../diagnostics-redaction.js";
import { evaluatePrivacyGuard } from "./privacy-exclusions.js";
import type { RecallStore } from "./recall-store.js";
import type {
  ActiveWindowInfo,
  CapturedFrame,
  CaptureReason,
  PrivacyDecision,
  RecallRecord,
  ScreenCapturer,
  ScreenRecallConfig,
} from "./types.js";
import {
  assertFramePathWithinRoot,
  purgeExpiredRawFrames,
  type VisionIndexer,
} from "./vision-indexer.js";

export interface PerceptualSignature {
  readonly frameHash: string;
  readonly bins: readonly number[];
}

const SIGNATURE_BINS = 64;

/**
 * Computes a fast deterministic 64-bin perceptual signature plus SHA-256 frame
 * hash used to gate captures on genuine visual change rather than blind 1fps capture.
 */
export function computePerceptualSignature(
  frame: Pick<CapturedFrame, "imageBytes" | "lumaGrid">,
): PerceptualSignature {
  const frameHash = createHash("sha256").update(frame.imageBytes).digest("hex");
  if (frame.lumaGrid && frame.lumaGrid.length > 0) {
    const bins = frame.lumaGrid.map((value) =>
      Math.max(0, Math.min(255, Number.isFinite(value) ? value : 0)),
    );
    return { frameHash, bins };
  }

  const bytes = frame.imageBytes;
  const bins = new Array<number>(SIGNATURE_BINS).fill(0);
  if (bytes.length === 0) {
    return { frameHash, bins };
  }
  const stride = Math.max(1, Math.floor(bytes.length / SIGNATURE_BINS));
  for (let i = 0; i < SIGNATURE_BINS; i += 1) {
    const start = Math.min(bytes.length - 1, i * stride);
    const end =
      i === SIGNATURE_BINS - 1
        ? bytes.length
        : Math.min(bytes.length, start + stride);
    let sum = 0;
    let count = 0;
    for (let pos = start; pos < end; pos += 1) {
      sum += bytes[pos]!;
      count += 1;
    }
    bins[i] = count > 0 ? sum / count : 0;
  }
  return { frameHash, bins };
}

/**
 * Computes normalized perceptual difference in `[0, 1]` between two frames.
 */
export function visualDeltaRatio(
  previous: PerceptualSignature,
  current: PerceptualSignature,
): number {
  if (previous.frameHash === current.frameHash) return 0;
  const len = Math.min(previous.bins.length, current.bins.length);
  if (len === 0) return 1;
  let totalDiff = 0;
  for (let i = 0; i < len; i += 1) {
    totalDiff += Math.abs(previous.bins[i]! - current.bins[i]!) / 255;
  }
  return Math.min(1, Math.max(0, totalDiff / len));
}

function windowKey(window: ActiveWindowInfo): string {
  return `${window.windowId}|${window.appName}|${window.windowTitle}`;
}

function extensionForMime(mimeType: CapturedFrame["mimeType"]): string {
  switch (mimeType) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
  }
}

export type CaptureTickOutcome =
  | { readonly kind: "no_window" }
  | { readonly kind: "skipped_privacy"; readonly decision: PrivacyDecision }
  | { readonly kind: "skipped_cooldown" }
  | { readonly kind: "skipped_unchanged"; readonly delta: number }
  | { readonly kind: "capture_unavailable" }
  | { readonly kind: "captured"; readonly record: RecallRecord };

const DEFAULT_MAX_RAW_FRAME_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_RAW_FRAMES_BYTES = 512 * 1024 * 1024;

export interface CapturePipelineOptions {
  readonly capturer: ScreenCapturer;
  readonly indexer: VisionIndexer;
  readonly store: RecallStore;
  readonly now?: () => number;
  readonly maxRawFrameBytes?: number;
  readonly maxTotalRawFramesBytes?: number;
}

/**
 * Change-gated local screen capture pipeline.
 * Triggers capture and indexing ONLY on active window switch, perceptual visual
 * delta exceeding threshold, or explicit manual capture — never blind 1fps recording.
 */
export class CapturePipeline {
  readonly #capturer: ScreenCapturer;
  readonly #indexer: VisionIndexer;
  readonly #store: RecallStore;
  readonly #now: () => number;
  readonly #maxRawFrameBytes: number;
  readonly #maxTotalRawFramesBytes: number;

  #lastWindowKey: string | null = null;
  #lastSignature: PerceptualSignature | null = null;
  #lastCaptureMs = 0;
  #inFlight = false;
  #inFlightPromise: Promise<CaptureTickOutcome> | undefined;
  #activeAbort: AbortController | undefined;
  #stopped = false;
  #generation = 0;

  constructor(options: CapturePipelineOptions) {
    this.#capturer = options.capturer;
    this.#indexer = options.indexer;
    this.#store = options.store;
    this.#now = options.now ?? (() => Date.now());
    this.#maxRawFrameBytes =
      options.maxRawFrameBytes ?? DEFAULT_MAX_RAW_FRAME_BYTES;
    this.#maxTotalRawFramesBytes =
      options.maxTotalRawFramesBytes ?? DEFAULT_MAX_TOTAL_RAW_FRAMES_BYTES;
  }

  evaluateOnce(manual = false): Promise<CaptureTickOutcome> {
    if (this.#stopped) {
      return Promise.resolve({
        kind: "skipped_privacy",
        decision: {
          allowed: false,
          reason: "disabled",
          matchedRule: "module_stopped",
        },
      });
    }
    if (this.#inFlight) {
      return Promise.resolve({ kind: "skipped_cooldown" });
    }
    this.#inFlight = true;
    const run = this.#evaluateLocked(manual).finally(() => {
      this.#inFlight = false;
      if (this.#inFlightPromise === run) {
        this.#inFlightPromise = undefined;
      }
    });
    this.#inFlightPromise = run;
    return run;
  }

  /** Cancels any in-flight indexing work so pause/delete/disable cannot race with commits. */
  invalidateInFlight(): void {
    this.#generation += 1;
    this.#activeAbort?.abort(new Error("Screen Recall capture invalidated"));
    this.#activeAbort = undefined;
  }

  stop(): void {
    this.#stopped = true;
    this.invalidateInFlight();
  }

  resumePipeline(): void {
    this.#stopped = false;
  }

  async waitForIdle(): Promise<void> {
    await this.#inFlightPromise?.catch(() => undefined);
  }

  resetTracking(): void {
    this.#lastWindowKey = null;
    this.#lastSignature = null;
    this.#lastCaptureMs = 0;
  }

  async #evaluateLocked(manual: boolean): Promise<CaptureTickOutcome> {
    const generation = this.#generation;
    const nowMs = this.#now();
    const config = this.#store.config();
    const paused = this.#store.isPaused(nowMs);

    const activeWindow = await this.#capturer.getActiveWindow();
    if (this.#stopped || this.#generation !== generation) {
      return {
        kind: "skipped_privacy",
        decision: {
          allowed: false,
          reason: "paused",
          matchedRule: "invalidated_in_flight",
        },
      };
    }
    if (!activeWindow) {
      return { kind: "no_window" };
    }

    // Run privacy guard BEFORE reading any screen pixels.
    const preDecision = evaluatePrivacyGuard(activeWindow, {
      enabled: config.enabled,
      paused,
      exclusions: config.exclusions,
    });
    if (!preDecision.allowed) {
      this.#store.recordEvaluation("privacy");
      return { kind: "skipped_privacy", decision: preDecision };
    }

    const currentKey = windowKey(activeWindow);
    const switchedWindow = currentKey !== this.#lastWindowKey;

    if (
      !manual &&
      !switchedWindow &&
      this.#lastCaptureMs > 0 &&
      nowMs - this.#lastCaptureMs < config.minCaptureGapMs
    ) {
      return { kind: "skipped_cooldown" };
    }

    const frame = await this.#capturer.captureActiveWindow(activeWindow);
    if (this.#stopped || this.#generation !== generation) {
      return {
        kind: "skipped_privacy",
        decision: {
          allowed: false,
          reason: "paused",
          matchedRule: "invalidated_in_flight",
        },
      };
    }
    if (!frame || frame.imageBytes.length === 0) {
      return { kind: "capture_unavailable" };
    }

    // Re-check privacy against the actual captured frame's window metadata.
    const postCaptureConfig = this.#store.config();
    const postDecision = evaluatePrivacyGuard(frame.window, {
      enabled: postCaptureConfig.enabled,
      paused: this.#store.isPaused(this.#now()),
      exclusions: postCaptureConfig.exclusions,
    });
    if (!postDecision.allowed) {
      this.#store.recordEvaluation("privacy");
      return { kind: "skipped_privacy", decision: postDecision };
    }

    const signature = computePerceptualSignature(frame);
    if (!manual && !switchedWindow && this.#lastSignature) {
      const delta = visualDeltaRatio(this.#lastSignature, signature);
      if (delta < postCaptureConfig.visualDeltaThreshold) {
        this.#store.recordEvaluation("unchanged");
        return { kind: "skipped_unchanged", delta };
      }
    }

    const captureReason: CaptureReason = manual
      ? "manual"
      : switchedWindow
        ? "window_switch"
        : "visual_delta";

    const abortController = new AbortController();
    this.#activeAbort = abortController;
    let extracted;
    try {
      extracted = await this.#indexer.indexFrame(
        frame,
        postCaptureConfig,
        abortController.signal,
      );
    } finally {
      if (this.#activeAbort === abortController) {
        this.#activeAbort = undefined;
      }
    }

    // Re-check stop/pause/disable/delete invalidation AFTER async inference
    // finishes so no raw frame or record is committed after a privacy toggle.
    if (this.#stopped || this.#generation !== generation) {
      return {
        kind: "skipped_privacy",
        decision: {
          allowed: false,
          reason: "paused",
          matchedRule: "invalidated_in_flight",
        },
      };
    }
    const latestConfig = this.#store.config();
    const commitDecision = evaluatePrivacyGuard(frame.window, {
      enabled: latestConfig.enabled,
      paused: this.#store.isPaused(this.#now()),
      exclusions: latestConfig.exclusions,
    });
    if (!commitDecision.allowed) {
      return { kind: "skipped_privacy", decision: commitDecision };
    }

    const id = randomUUID();
    const capturedAtIso = new Date(frame.capturedAtMs || nowMs).toISOString();

    let rawFramePath: string | null = null;
    let rawFramePurgedAt: string | null = null;

    if (
      latestConfig.rawFrameRetentionHours > 0 &&
      frame.imageBytes.byteLength <= this.#maxRawFrameBytes
    ) {
      rawFramePath = this.#writeRawFrame(id, frame);
    } else {
      // Retention 0h (or oversized frame): never retain raw image on disk.
      rawFramePurgedAt = new Date(this.#now()).toISOString();
    }

    const record: RecallRecord = {
      id,
      captured_at: capturedAtIso,
      app_name: frame.window.appName.trim() || extracted.app_name,
      window_title: redactDiagnostics(
        frame.window.windowTitle.trim() || extracted.window_title,
      ),
      ...(frame.window.bundleId ? { bundle_id: frame.window.bundleId } : {}),
      summary: redactDiagnostics(extracted.summary),
      extracted_text: redactDiagnostics(extracted.extracted_text),
      visual_tags: extracted.visual_tags,
      dominant_colors: extracted.dominant_colors,
      urls: extracted.urls,
      frame_hash: signature.frameHash,
      raw_frame_path: rawFramePath,
      raw_frame_purged_at: rawFramePurgedAt,
      capture_reason: captureReason,
    };

    this.#store.insertRecord(record);
    this.#store.recordEvaluation("captured", capturedAtIso);
    if (latestConfig.rawFrameRetentionHours === 0) {
      this.#store.markRawFramesPurged([], 1, rawFramePurgedAt ?? capturedAtIso);
    }

    this.#lastWindowKey = windowKey(frame.window);
    this.#lastSignature = signature;
    this.#lastCaptureMs = nowMs;

    this.#purgeExpired(latestConfig);
    this.#store.enforceRawFramesQuota(this.#maxTotalRawFramesBytes);

    return { kind: "captured", record };
  }

  #writeRawFrame(id: string, frame: CapturedFrame): string {
    const framesDir = this.#store.framesDir();
    try {
      const existing = lstatSync(framesDir);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error("Screen Recall frames directory cannot be a symlink");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    mkdirSync(framesDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(framesDir, 0o700);
      } catch {
        // Ignore chmod failure on restricted filesystems.
      }
    }
    const ext = extensionForMime(frame.mimeType);
    const targetPath = assertFramePathWithinRoot(
      framesDir,
      path.join(framesDir, `${id}${ext}`),
    );
    const staged = `${targetPath}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(staged, frame.imageBytes, { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") {
        chmodSync(staged, 0o600);
      }
      renameSync(staged, targetPath);
      return targetPath;
    } catch (error) {
      try {
        rmSync(staged, { force: true });
      } catch {
        // Best-effort staged file cleanup.
      }
      throw error;
    }
  }

  #purgeExpired(config: ScreenRecallConfig): void {
    const result = purgeExpiredRawFrames(
      this.#store.framesDir(),
      this.#store.records(),
      config.rawFrameRetentionHours,
      this.#now(),
    );
    if (result.purgedRecordIds.length > 0 || result.purgedFiles > 0) {
      this.#store.markRawFramesPurged(
        result.purgedRecordIds,
        result.purgedFiles,
        new Date(this.#now()).toISOString(),
      );
    }
  }
}
