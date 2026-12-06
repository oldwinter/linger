import type { Module, ModuleContext, StopReason } from "../modules.js";
import {
  CapturePipeline,
  type CaptureTickOutcome,
} from "./capture-pipeline.js";
import { BUILTIN_PRIVACY_CATEGORIES } from "./privacy-exclusions.js";
import { RecallStore, type ScreenRecallConfigPatch } from "./recall-store.js";
import {
  assertLoopbackOnlyUrl,
  type CurrentScreenContext,
  type RecallSearchQuery,
  type RecallSearchResult,
  type ScreenCapturer,
  type ScreenRecallConfig,
  type ScreenRecallSnapshot,
} from "./types.js";
import {
  LocalVisionIndexer,
  purgeExpiredRawFrames,
  type VisionIndexer,
} from "./vision-indexer.js";

const PURGE_SWEEP_INTERVAL_MS = 10 * 60_000;
const HOUR_MS = 60 * 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_EXCLUSION_ENTRIES = 200;

export interface ScreenRecallModuleOptions {
  readonly dataDir: string;
  readonly capturer?: ScreenCapturer;
  readonly indexer?: VisionIndexer;
  readonly now?: () => number;
}

const noopCapturer: ScreenCapturer = {
  getActiveWindow: async () => null,
  captureActiveWindow: async () => null,
};

/**
 * Desktop main-process module for Feature #7: 100% Local Screen Recall & Ambient Vision.
 * Strictly local-only (enforced by loopback URL checks), strictly default-OFF
 * until explicitly opted in, change-gated capture only, rolling raw-frame TTL
 * purging, and exposes `getCurrentScreenContext()` for Quick Note integration.
 */
export class ScreenRecallModule implements Module {
  readonly name = "ScreenRecall";
  readonly dependsOn = ["Config"] as const;
  readonly startAfter = ["WindowManager"] as const;

  readonly #store: RecallStore;
  readonly #pipeline: CapturePipeline;
  readonly #now: () => number;
  #ctx: ModuleContext | undefined;
  #started = false;
  #pollTimer: NodeJS.Timeout | undefined;
  #purgeTimer: NodeJS.Timeout | undefined;
  #resumeTimer: NodeJS.Timeout | undefined;

  constructor(options: ScreenRecallModuleOptions) {
    this.#now = options.now ?? (() => Date.now());
    this.#store = new RecallStore({
      dataDir: options.dataDir,
      now: this.#now,
      deferLoad: true,
    });
    this.#pipeline = new CapturePipeline({
      capturer: options.capturer ?? noopCapturer,
      indexer: options.indexer ?? new LocalVisionIndexer(),
      store: this.#store,
      now: this.#now,
    });
  }

  async start(ctx: ModuleContext): Promise<void> {
    if (ctx.signal?.aborted) return;
    this.#ctx = ctx;
    this.#started = true;
    this.#pipeline.resumePipeline();
    await this.#store.loadMetaAsync();
    if (!this.#started || ctx.signal?.aborted) return;
    const config = this.#store.config();
    if (config.enabled) {
      await this.#store.loadRecordsAsync();
      if (!this.#started || ctx.signal?.aborted) return;
      this.purgeExpiredFrames();
    }
    this.#scheduleAutoResume();
    this.#reconcileTimers();
    ctx.log.info("screen_recall.started", {
      enabled: config.enabled,
      paused: this.#store.isPaused(),
      retention_hours: config.rawFrameRetentionHours,
      records_indexed: this.#store.stats().recordsIndexed,
    });
  }

  async stop(reason: StopReason): Promise<void> {
    this.#started = false;
    this.#clearPollTimer();
    this.#clearPurgeTimer();
    this.#clearResumeTimer();
    this.#pipeline.stop();
    await this.#pipeline.waitForIdle();
    this.#ctx?.log.info("screen_recall.stopped", { reason });
  }

  getSnapshot(): ScreenRecallSnapshot {
    const nowMs = this.#now();
    const config = this.#store.config();
    const paused = this.#store.isPaused(nowMs);
    const facets = this.#store.facets();
    return {
      config,
      paused,
      pausedUntil: this.#store.pausedUntilIso(nowMs),
      running: this.#started && config.enabled && !paused,
      stats: this.#store.stats(),
      builtinProtections: BUILTIN_PRIVACY_CATEGORIES,
      currentContext: this.#store.getCurrentScreenContext(),
      recentRecords: this.#store.records().slice(0, 50),
      availableApps: facets.availableApps,
      availableTags: facets.availableTags,
      availableColors: facets.availableColors,
    };
  }

  updateConfig(patch: ScreenRecallConfigPatch): ScreenRecallConfig {
    if (patch.localVlmUrl !== undefined) {
      assertLoopbackOnlyUrl(patch.localVlmUrl);
    }
    if (patch.localOcrUrl !== undefined && patch.localOcrUrl !== null) {
      assertLoopbackOnlyUrl(patch.localOcrUrl);
    }
    const updated = this.#store.updateConfig(patch);
    if (!updated.enabled) {
      this.#pipeline.invalidateInFlight();
    }
    if (patch.rawFrameRetentionHours !== undefined) {
      this.purgeExpiredFrames();
    }
    if (this.#started) {
      this.#reconcileTimers();
    }
    this.#ctx?.log.info("screen_recall.config_updated", {
      enabled: updated.enabled,
      retention_hours: updated.rawFrameRetentionHours,
      delta_threshold: updated.visualDeltaThreshold,
    });
    return updated;
  }

  addBlockedApp(appName: string): ScreenRecallConfig {
    const trimmed = appName.trim();
    if (!trimmed) return this.#store.config();
    const existing = this.#store.config().exclusions.blockedApps;
    if (existing.some((item) => item.toLowerCase() === trimmed.toLowerCase())) {
      return this.#store.config();
    }
    if (existing.length >= MAX_EXCLUSION_ENTRIES) {
      throw new Error(
        `At most ${MAX_EXCLUSION_ENTRIES} blocked apps may be configured`,
      );
    }
    return this.updateConfig({
      exclusions: { blockedApps: [...existing, trimmed] },
    });
  }

  removeBlockedApp(appName: string): ScreenRecallConfig {
    const target = appName.trim().toLowerCase();
    const next = this.#store
      .config()
      .exclusions.blockedApps.filter((item) => item.toLowerCase() !== target);
    return this.updateConfig({ exclusions: { blockedApps: next } });
  }

  addBlockedTitlePattern(pattern: string): ScreenRecallConfig {
    const trimmed = pattern.trim();
    if (!trimmed) return this.#store.config();
    const existing = this.#store.config().exclusions.blockedTitlePatterns;
    if (existing.includes(trimmed)) {
      return this.#store.config();
    }
    if (existing.length >= MAX_EXCLUSION_ENTRIES) {
      throw new Error(
        `At most ${MAX_EXCLUSION_ENTRIES} blocked title patterns may be configured`,
      );
    }
    return this.updateConfig({
      exclusions: { blockedTitlePatterns: [...existing, trimmed] },
    });
  }

  removeBlockedTitlePattern(pattern: string): ScreenRecallConfig {
    const next = this.#store
      .config()
      .exclusions.blockedTitlePatterns.filter((item) => item !== pattern);
    return this.updateConfig({ exclusions: { blockedTitlePatterns: next } });
  }

  pause(durationMs?: number): void {
    this.#store.pause(durationMs);
    this.#clearPollTimer();
    this.#pipeline.invalidateInFlight();
    this.#scheduleAutoResume();
    this.#ctx?.log.info("screen_recall.paused", {
      duration_ms: durationMs ?? null,
    });
  }

  resume(): void {
    this.#clearResumeTimer();
    this.#store.resume();
    if (this.#started) {
      this.#reconcileTimers();
    }
    this.#ctx?.log.info("screen_recall.resumed", {});
  }

  deleteLastHour(): {
    readonly deletedRecords: number;
    readonly deletedFiles: number;
  } {
    this.#pipeline.invalidateInFlight();
    const cutoffMs = this.#now() - HOUR_MS;
    const result = this.#store.deleteSince(cutoffMs);
    this.#pipeline.resetTracking();
    this.#ctx?.log.info("screen_recall.deleted_last_hour", {
      deleted_records: result.deletedRecords,
      deleted_files: result.deletedFiles,
    });
    return result;
  }

  deleteRecord(recordId: string): boolean {
    return this.#store.deleteRecord(recordId);
  }

  search(query: RecallSearchQuery = {}): RecallSearchResult {
    return this.#store.search(query);
  }

  /**
   * Exposes compact live screen context so `QuickNoteModule` can enrich a note
   * without directly accessing raw frames or vision internals.
   */
  getCurrentScreenContext(maxAgeMs?: number): CurrentScreenContext {
    return this.#store.getCurrentScreenContext(maxAgeMs);
  }

  async captureOnce(manual = false): Promise<CaptureTickOutcome> {
    try {
      if (!this.#store.isMetaLoaded()) {
        await this.#store.loadMetaAsync();
      }
      if (this.#store.config().enabled && !this.#store.isRecordsLoaded()) {
        await this.#store.loadRecordsAsync();
      }
      return await this.#pipeline.evaluateOnce(manual);
    } catch (error) {
      this.#ctx?.log.warn("screen_recall.capture_failed", {
        error: String(error),
      });
      throw error;
    }
  }

  purgeExpiredFrames(): {
    readonly purgedRecordIds: readonly string[];
    readonly purgedFiles: number;
  } {
    const config = this.#store.config();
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
    return result;
  }

  #reconcileTimers(): void {
    this.#clearPollTimer();
    this.#clearPurgeTimer();
    if (!this.#started) return;

    const config = this.#store.config();
    if (config.enabled || this.#store.stats().framesCaptured > 0) {
      this.#purgeTimer = setInterval(() => {
        this.purgeExpiredFrames();
      }, PURGE_SWEEP_INTERVAL_MS);
      this.#purgeTimer.unref?.();
    }

    if (!config.enabled || this.#store.isPaused()) return;

    this.#pollTimer = setInterval(() => {
      void this.captureOnce(false).catch(() => undefined);
    }, config.checkIntervalMs);
    this.#pollTimer.unref?.();
  }

  #scheduleAutoResume(): void {
    this.#clearResumeTimer();
    const untilIso = this.#store.pausedUntilIso();
    if (!untilIso || !this.#started) return;
    const untilMs = Date.parse(untilIso);
    if (Number.isNaN(untilMs)) return;
    const remainingMs = Math.max(0, untilMs - this.#now());
    const delayMs = Math.min(remainingMs, MAX_TIMEOUT_MS);
    this.#resumeTimer = setTimeout(() => {
      this.#resumeTimer = undefined;
      if (!this.#started) return;
      if (this.#now() < untilMs) {
        this.#scheduleAutoResume();
        return;
      }
      this.resume();
    }, delayMs);
    this.#resumeTimer.unref?.();
  }

  #clearPollTimer(): void {
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = undefined;
    }
  }

  #clearPurgeTimer(): void {
    if (this.#purgeTimer) {
      clearInterval(this.#purgeTimer);
      this.#purgeTimer = undefined;
    }
  }

  #clearResumeTimer(): void {
    if (this.#resumeTimer) {
      clearTimeout(this.#resumeTimer);
      this.#resumeTimer = undefined;
    }
  }
}
