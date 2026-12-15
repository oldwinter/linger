// Pure zero-electron recording session state machine for Local Teach-a-Task.
// Enforces max 10-minute recording duration, default microphone disabled,
// hard privacy masking, step coalescing, and bounded RAM footprint.
import { randomUUID } from "node:crypto";

import {
  TEACH_TASK_MAX_DURATION_MS,
  TEACH_TASK_MAX_SCREENSHOT_ANCHORS,
  TEACH_TASK_MAX_STEPS,
  type TeachTaskCaptureMode,
  type TeachTaskRecordedStep,
  type TeachTaskRecorderStatus,
  type TeachTaskScreenshotAnchor,
  type TeachTaskSessionSnapshot,
  type TeachTaskStartOptions,
  type TeachTaskStepSource,
} from "../../shared/teach-task.js";
import {
  sanitizeTeachTaskStep,
  scrubTeachTaskUrl,
  type RawTeachStepPrivacyInput,
} from "./privacy.js";

const INPUT_COALESCE_WINDOW_MS = 2_500;

export interface TeachTaskRecorderOptions {
  readonly maxDurationMs?: number;
  readonly maxSteps?: number;
  readonly maxScreenshotAnchors?: number;
  readonly now?: () => number;
  readonly uuid?: () => string;
  readonly onChange?: (snapshot: TeachTaskSessionSnapshot) => void;
}

export interface AppendTeachStepInput extends RawTeachStepPrivacyInput {
  readonly source: TeachTaskStepSource;
  readonly screenshotAnchor?: TeachTaskScreenshotAnchor;
}

export class TeachTaskRecorder {
  readonly #maxDurationMs: number;
  readonly #maxSteps: number;
  readonly #maxScreenshotAnchors: number;
  readonly #now: () => number;
  readonly #uuid: () => string;
  readonly #onChange?: (snapshot: TeachTaskSessionSnapshot) => void;

  #sessionId: string | null = null;
  #status: TeachTaskRecorderStatus = "idle";
  #mode: TeachTaskCaptureMode = "hybrid";
  #startedAtMs: number | null = null;
  #activeRunStartedAtMs: number | null = null;
  #accumulatedActiveMs = 0;
  #attachedPreviewId: string | null = null;
  #attachedUrl: string | null = null;
  #stopReason: "user" | "max_duration" | "error" | undefined;
  #steps: TeachTaskRecordedStep[] = [];
  #screenshotAnchorCount = 0;
  #limitTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: TeachTaskRecorderOptions = {}) {
    this.#maxDurationMs = options.maxDurationMs ?? TEACH_TASK_MAX_DURATION_MS;
    this.#maxSteps = options.maxSteps ?? TEACH_TASK_MAX_STEPS;
    this.#maxScreenshotAnchors =
      options.maxScreenshotAnchors ?? TEACH_TASK_MAX_SCREENSHOT_ANCHORS;
    this.#now = options.now ?? (() => Date.now());
    this.#uuid = options.uuid ?? (() => randomUUID());
    this.#onChange = options.onChange;
  }

  getSnapshot(): TeachTaskSessionSnapshot {
    const elapsedMs = this.#computeElapsedMs();
    const maskedFieldCount = this.#steps.filter((step) => step.masked).length;
    return {
      sessionId: this.#sessionId,
      status: this.#status,
      mode: this.#mode,
      recordMicrophone: false,
      startedAtMs: this.#startedAtMs,
      elapsedMs,
      maxDurationMs: this.#maxDurationMs,
      attachedPreviewId: this.#attachedPreviewId,
      attachedUrl: this.#attachedUrl,
      maskedFieldCount,
      ...(this.#stopReason ? { stopReason: this.#stopReason } : {}),
      steps: [...this.#steps],
    };
  }

  start(options: TeachTaskStartOptions = {}): TeachTaskSessionSnapshot {
    this.#clearLimitTimer();
    const now = this.#now();
    this.#sessionId = this.#uuid();
    this.#status = "recording";
    this.#mode = options.mode ?? "hybrid";
    this.#startedAtMs = now;
    this.#activeRunStartedAtMs = now;
    this.#accumulatedActiveMs = 0;
    this.#attachedPreviewId = options.previewId?.trim() || null;
    this.#attachedUrl = scrubTeachTaskUrl(options.initialUrl) ?? null;
    this.#stopReason = undefined;
    this.#steps = [];
    this.#screenshotAnchorCount = 0;

    if (this.#attachedUrl) {
      this.#recordStepInternal(
        {
          kind: "navigate",
          source: "browser_dom",
          appName: "Isolated Browser",
          url: this.#attachedUrl,
          targetLabel: this.#attachedUrl,
        },
        now,
      );
    }

    this.#armLimitTimer();
    const snapshot = this.getSnapshot();
    this.#onChange?.(snapshot);
    return snapshot;
  }

  pause(): TeachTaskSessionSnapshot {
    if (this.#status !== "recording") return this.getSnapshot();
    this.#accumulatedActiveMs = this.#computeElapsedMs();
    this.#activeRunStartedAtMs = null;
    this.#status = "paused";
    this.#clearLimitTimer();
    const snapshot = this.getSnapshot();
    this.#onChange?.(snapshot);
    return snapshot;
  }

  resume(): TeachTaskSessionSnapshot {
    if (this.#status !== "paused") return this.getSnapshot();
    if (this.#accumulatedActiveMs >= this.#maxDurationMs) {
      return this.stop("max_duration");
    }
    this.#status = "recording";
    this.#activeRunStartedAtMs = this.#now();
    this.#armLimitTimer();
    const snapshot = this.getSnapshot();
    this.#onChange?.(snapshot);
    return snapshot;
  }

  stop(
    reason: "user" | "max_duration" | "error" = "user",
  ): TeachTaskSessionSnapshot {
    if (this.#status === "idle" || this.#status === "stopped") {
      return this.getSnapshot();
    }
    this.#accumulatedActiveMs = Math.min(
      this.#maxDurationMs,
      this.#computeElapsedMs(),
    );
    this.#activeRunStartedAtMs = null;
    this.#status = "stopped";
    this.#stopReason = reason;
    this.#clearLimitTimer();
    const snapshot = this.getSnapshot();
    this.#onChange?.(snapshot);
    return snapshot;
  }

  discard(): TeachTaskSessionSnapshot {
    this.#clearLimitTimer();
    this.#sessionId = null;
    this.#status = "idle";
    this.#startedAtMs = null;
    this.#activeRunStartedAtMs = null;
    this.#accumulatedActiveMs = 0;
    this.#attachedPreviewId = null;
    this.#attachedUrl = null;
    this.#stopReason = undefined;
    this.#steps = [];
    this.#screenshotAnchorCount = 0;
    const snapshot = this.getSnapshot();
    this.#onChange?.(snapshot);
    return snapshot;
  }

  setAttachedPreview(
    previewId: string | null,
    url?: string | null,
  ): TeachTaskSessionSnapshot {
    this.#attachedPreviewId = previewId?.trim() || null;
    if (url !== undefined) {
      this.#attachedUrl = scrubTeachTaskUrl(url ?? undefined) ?? null;
    }
    const snapshot = this.getSnapshot();
    this.#onChange?.(snapshot);
    return snapshot;
  }

  appendStep(input: AppendTeachStepInput): TeachTaskSessionSnapshot {
    if (this.#status !== "recording") {
      return this.getSnapshot();
    }
    const now = this.#now();
    if (this.#computeElapsedMs(now) >= this.#maxDurationMs) {
      return this.stop("max_duration");
    }
    const mutated = this.#recordStepInternal(input, now);
    const snapshot = this.getSnapshot();
    if (mutated) {
      this.#onChange?.(snapshot);
    }
    return snapshot;
  }

  dispose(): void {
    this.#clearLimitTimer();
  }

  #computeElapsedMs(atMs?: number): number {
    const base = this.#accumulatedActiveMs;
    if (this.#status !== "recording" || this.#activeRunStartedAtMs === null) {
      return Math.min(this.#maxDurationMs, base);
    }
    const delta = Math.max(
      0,
      (atMs ?? this.#now()) - this.#activeRunStartedAtMs,
    );
    return Math.min(this.#maxDurationMs, base + delta);
  }

  #armLimitTimer(): void {
    this.#clearLimitTimer();
    const remaining = Math.max(
      0,
      this.#maxDurationMs - this.#computeElapsedMs(),
    );
    if (remaining === 0) {
      this.stop("max_duration");
      return;
    }
    this.#limitTimer = setTimeout(() => {
      this.stop("max_duration");
    }, remaining);
    this.#limitTimer.unref?.();
  }

  #clearLimitTimer(): void {
    if (this.#limitTimer !== undefined) {
      clearTimeout(this.#limitTimer);
      this.#limitTimer = undefined;
    }
  }

  #recordStepInternal(input: AppendTeachStepInput, nowMs: number): boolean {
    const sanitized = sanitizeTeachTaskStep(input);
    const elapsedMs = this.#computeElapsedMs(nowMs);

    if (sanitized.url) {
      this.#attachedUrl = sanitized.url;
    }

    const last = this.#steps[this.#steps.length - 1];

    // Deduplicate identical consecutive navigation URLs.
    if (
      input.kind === "navigate" &&
      last?.kind === "navigate" &&
      last.url &&
      last.url === sanitized.url
    ) {
      return false;
    }

    // Coalesce rapid sequential typing inside the same input target.
    if (
      input.kind === "input" &&
      last?.kind === "input" &&
      last.source === input.source &&
      last.appName === sanitized.appName &&
      last.url === sanitized.url &&
      last.targetLabel === sanitized.targetLabel &&
      last.targetSelectorHint === sanitized.targetSelectorHint &&
      nowMs - last.timestampMs <= INPUT_COALESCE_WINDOW_MS
    ) {
      const mergedMasked = last.masked || sanitized.masked;
      const isMaskedInputKind = (
        kind: TeachTaskRecordedStep["inputKind"],
      ): boolean => kind === "secret_masked" || kind === "otp_masked";
      const mergedInputKind = mergedMasked
        ? isMaskedInputKind(sanitized.inputKind)
          ? sanitized.inputKind
          : isMaskedInputKind(last.inputKind)
            ? last.inputKind
            : "secret_masked"
        : sanitized.inputKind;
      const mergedFlags = new Set([...last.riskFlags, ...sanitized.riskFlags]);
      this.#steps[this.#steps.length - 1] = {
        ...last,
        timestampMs: nowMs,
        elapsedMs,
        inputKind: mergedInputKind,
        valueSummary: mergedMasked
          ? sanitized.masked
            ? sanitized.valueSummary
            : last.valueSummary
          : sanitized.valueSummary,
        masked: mergedMasked,
        maskReason: sanitized.maskReason ?? last.maskReason,
        // Drop any previously attached anchor if the field ever became masked.
        screenshotAnchor: mergedMasked ? undefined : last.screenshotAnchor,
        riskFlags: [...mergedFlags],
      };
      return true;
    }

    if (this.#steps.length >= this.#maxSteps) {
      return false;
    }

    let anchor: TeachTaskScreenshotAnchor | undefined;
    if (
      sanitized.allowScreenshotAnchor &&
      input.screenshotAnchor &&
      this.#screenshotAnchorCount < this.#maxScreenshotAnchors
    ) {
      anchor = input.screenshotAnchor;
      this.#screenshotAnchorCount += 1;
    }

    const step: TeachTaskRecordedStep = {
      id: this.#uuid(),
      sequence: this.#steps.length + 1,
      kind: input.kind,
      source: input.source,
      timestampMs: nowMs,
      elapsedMs,
      appName: sanitized.appName,
      ...(sanitized.bundleId ? { bundleId: sanitized.bundleId } : {}),
      ...(sanitized.windowTitle ? { windowTitle: sanitized.windowTitle } : {}),
      ...(sanitized.url ? { url: sanitized.url } : {}),
      targetLabel: sanitized.targetLabel,
      ...(sanitized.targetRole ? { targetRole: sanitized.targetRole } : {}),
      ...(sanitized.targetSelectorHint
        ? { targetSelectorHint: sanitized.targetSelectorHint }
        : {}),
      ...(sanitized.inputKind ? { inputKind: sanitized.inputKind } : {}),
      ...(sanitized.valueSummary !== undefined
        ? { valueSummary: sanitized.valueSummary }
        : {}),
      masked: sanitized.masked,
      ...(sanitized.maskReason ? { maskReason: sanitized.maskReason } : {}),
      ...(anchor ? { screenshotAnchor: anchor } : {}),
      riskFlags: sanitized.riskFlags,
    };

    this.#steps.push(step);
    return true;
  }
}
