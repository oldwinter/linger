import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import {
  assertLoopbackOnlyUrl,
  DEFAULT_SCREEN_RECALL_CONFIG,
  EMPTY_RECALL_STATS,
  LocalOnlySecurityError,
  screenRecallConfigSchema,
  type CurrentScreenContext,
  type RecallRecord,
  type RecallSearchQuery,
  type RecallSearchResult,
  type RecallStats,
  type ScreenRecallConfig,
} from "./types.js";
import { assertFramePathWithinRoot } from "./vision-indexer.js";

const recallRecordSchema = z.object({
  id: z.string().min(1),
  captured_at: z.string().min(1),
  app_name: z.string(),
  window_title: z.string(),
  bundle_id: z.string().optional(),
  summary: z.string(),
  extracted_text: z.string(),
  visual_tags: z.array(z.string()),
  dominant_colors: z.array(z.string()),
  urls: z.array(z.string()),
  frame_hash: z.string(),
  raw_frame_path: z.string().nullable(),
  raw_frame_purged_at: z.string().nullable(),
  capture_reason: z.enum(["window_switch", "visual_delta", "manual"]),
});

const recallStatsSchema = z.object({
  framesEvaluated: z.number().int().min(0),
  framesCaptured: z.number().int().min(0),
  skippedUnchanged: z.number().int().min(0),
  skippedPrivacy: z.number().int().min(0),
  rawFramesPurged: z.number().int().min(0),
  recordsIndexed: z.number().int().min(0),
  lastCapturedAt: z.string().nullable(),
  lastPurgedAt: z.string().nullable(),
});

const persistedMetaSchema = z.object({
  version: z.literal(1),
  config: screenRecallConfigSchema,
  paused: z.boolean(),
  pausedUntilMs: z.number().int().nullable(),
  stats: recallStatsSchema,
});

function tokenize(input: string): string[] {
  const matches = input.toLowerCase().match(/[a-z0-9][a-z0-9._:-]{1,47}/g);
  if (!matches) return [];
  return [...new Set(matches)];
}

function recordSearchTokens(record: RecallRecord): string[] {
  return tokenize(
    [
      record.app_name,
      record.window_title,
      record.summary,
      record.extracted_text,
      record.visual_tags.join(" "),
      record.dominant_colors.join(" "),
      record.urls.join(" "),
    ].join(" "),
  );
}

function scoreRecord(
  record: RecallRecord,
  queryTokens: readonly string[],
): number {
  if (queryTokens.length === 0) return 1;
  const appLower = record.app_name.toLowerCase();
  const titleLower = record.window_title.toLowerCase();
  const summaryLower = record.summary.toLowerCase();
  const textLower = record.extracted_text.toLowerCase();
  const tagsLower = record.visual_tags.join(" ").toLowerCase();
  const colorsLower = record.dominant_colors.join(" ").toLowerCase();
  const urlsLower = record.urls.join(" ").toLowerCase();

  let score = 0;
  for (const token of queryTokens) {
    let tokenScore = 0;
    if (titleLower.includes(token)) tokenScore += 5;
    if (appLower.includes(token)) tokenScore += 4;
    if (tagsLower.includes(token) || colorsLower.includes(token))
      tokenScore += 4;
    if (summaryLower.includes(token)) tokenScore += 3;
    if (urlsLower.includes(token)) tokenScore += 3;
    if (textLower.includes(token)) tokenScore += 2;
    if (tokenScore === 0) return 0;
    score += tokenScore;
  }
  return score;
}

export interface RecallStoreOptions {
  readonly dataDir: string;
  readonly now?: () => number;
}

export type ScreenRecallConfigPatch = Partial<
  Omit<ScreenRecallConfig, "exclusions"> & {
    readonly exclusions?: Partial<ScreenRecallConfig["exclusions"]>;
  }
>;

const DEFAULT_CURRENT_CONTEXT_MAX_AGE_MS = 10 * 60_000;

/**
 * 100% local private recall index persisted as NDJSON (`records.ndjson`) +
 * atomic metadata (`meta.json`) under `<dataDir>` with an in-memory inverted
 * token index for fast keyword, tag, color, app, and time-range queries.
 */
export class RecallStore {
  readonly #dataDir: string;
  readonly #framesDir: string;
  readonly #metaFile: string;
  readonly #recordsFile: string;
  readonly #now: () => number;

  #config: ScreenRecallConfig = {
    ...DEFAULT_SCREEN_RECALL_CONFIG,
    exclusions: {
      blockedApps: [...DEFAULT_SCREEN_RECALL_CONFIG.exclusions.blockedApps],
      blockedTitlePatterns: [
        ...DEFAULT_SCREEN_RECALL_CONFIG.exclusions.blockedTitlePatterns,
      ],
    },
  };
  #paused = false;
  #pausedUntilMs: number | null = null;
  #stats: RecallStats = { ...EMPTY_RECALL_STATS };
  #records: RecallRecord[] = [];
  readonly #tokenIndex = new Map<string, Set<string>>();

  constructor(options: RecallStoreOptions) {
    this.#dataDir = options.dataDir;
    this.#framesDir = path.join(options.dataDir, "frames");
    this.#metaFile = path.join(options.dataDir, "meta.json");
    this.#recordsFile = path.join(options.dataDir, "records.ndjson");
    this.#now = options.now ?? (() => Date.now());
    this.#load();
  }

  framesDir(): string {
    return this.#framesDir;
  }

  config(): ScreenRecallConfig {
    return this.#config;
  }

  stats(): RecallStats {
    return this.#stats;
  }

  records(): readonly RecallRecord[] {
    return this.#records;
  }

  isPaused(nowMs: number = this.#now()): boolean {
    if (!this.#paused) return false;
    if (this.#pausedUntilMs !== null && nowMs >= this.#pausedUntilMs) {
      this.#paused = false;
      this.#pausedUntilMs = null;
      this.#saveMeta();
      return false;
    }
    return true;
  }

  pausedUntilIso(nowMs: number = this.#now()): string | null {
    if (!this.isPaused(nowMs)) return null;
    return this.#pausedUntilMs !== null
      ? new Date(this.#pausedUntilMs).toISOString()
      : null;
  }

  updateConfig(patch: ScreenRecallConfigPatch): ScreenRecallConfig {
    const merged = screenRecallConfigSchema.parse({
      ...this.#config,
      ...patch,
      exclusions: {
        ...this.#config.exclusions,
        ...(patch.exclusions ?? {}),
      },
    });
    assertLoopbackOnlyUrl(merged.localVlmUrl);
    if (merged.localOcrUrl !== null) {
      assertLoopbackOnlyUrl(merged.localOcrUrl);
    }
    this.#config = merged;
    if (this.#records.length > this.#config.maxRecords) {
      this.#trimToMaxRecords();
    }
    this.#saveMeta();
    return this.#config;
  }

  pause(durationMs?: number): void {
    this.#paused = true;
    this.#pausedUntilMs =
      durationMs !== undefined && durationMs > 0
        ? this.#now() + durationMs
        : null;
    this.#saveMeta();
  }

  resume(): void {
    this.#paused = false;
    this.#pausedUntilMs = null;
    this.#saveMeta();
  }

  recordEvaluation(
    outcome: "unchanged" | "privacy" | "captured",
    capturedAtIso?: string,
  ): void {
    this.#stats = {
      ...this.#stats,
      framesEvaluated: this.#stats.framesEvaluated + 1,
      skippedUnchanged:
        this.#stats.skippedUnchanged + (outcome === "unchanged" ? 1 : 0),
      skippedPrivacy:
        this.#stats.skippedPrivacy + (outcome === "privacy" ? 1 : 0),
      framesCaptured:
        this.#stats.framesCaptured + (outcome === "captured" ? 1 : 0),
      lastCapturedAt:
        outcome === "captured" && capturedAtIso
          ? capturedAtIso
          : this.#stats.lastCapturedAt,
    };
    this.#saveMeta();
  }

  insertRecord(record: RecallRecord): void {
    const validated = recallRecordSchema.parse(record);
    this.#records.unshift(validated);
    this.#indexRecord(validated);
    this.#stats = {
      ...this.#stats,
      recordsIndexed: this.#records.length,
      lastCapturedAt: validated.captured_at,
    };

    if (this.#records.length > this.#config.maxRecords) {
      this.#trimToMaxRecords();
    } else {
      this.#ensurePrivateDataDir();
      this.#assertNotSymlink(this.#recordsFile);
      appendFileSync(this.#recordsFile, `${JSON.stringify(validated)}\n`, {
        mode: 0o600,
      });
      if (process.platform !== "win32") {
        try {
          chmodSync(this.#recordsFile, 0o600);
        } catch {
          // Ignore chmod errors on unsupported filesystems.
        }
      }
    }
    this.#saveMeta();
  }

  markRawFramesPurged(
    recordIds: readonly string[],
    purgedFilesCount: number,
    purgedAtIso: string = new Date(this.#now()).toISOString(),
  ): void {
    if (recordIds.length === 0 && purgedFilesCount === 0) return;
    const idSet = new Set(recordIds);
    let mutated = false;
    this.#records = this.#records.map((record) => {
      if (!idSet.has(record.id)) return record;
      mutated = true;
      return {
        ...record,
        raw_frame_path: null,
        raw_frame_purged_at: purgedAtIso,
      };
    });
    if (mutated) {
      this.#rewriteRecordsFile();
    }
    this.#stats = {
      ...this.#stats,
      rawFramesPurged: this.#stats.rawFramesPurged + purgedFilesCount,
      lastPurgedAt: purgedAtIso,
    };
    this.#saveMeta();
  }

  deleteRecord(recordId: string): boolean {
    const index = this.#records.findIndex((item) => item.id === recordId);
    if (index < 0) return false;
    const [removed] = this.#records.splice(index, 1);
    if (removed) {
      this.#unlinkFrameSafe(removed.raw_frame_path);
    }
    this.#rebuildTokenIndex();
    this.#stats = {
      ...this.#stats,
      recordsIndexed: this.#records.length,
    };
    this.#rewriteRecordsFile();
    this.#saveMeta();
    return true;
  }

  /**
   * Deletes all structured records AND their local raw image frames captured at
   * or after `cutoffMs` (powers the "Delete Last Hour" panic control).
   */
  deleteSince(cutoffMs: number): {
    readonly deletedRecords: number;
    readonly deletedFiles: number;
  } {
    const kept: RecallRecord[] = [];
    let deletedRecords = 0;
    let deletedFiles = 0;

    for (const record of this.#records) {
      const ts = Date.parse(record.captured_at);
      if (!Number.isNaN(ts) && ts >= cutoffMs) {
        deletedRecords += 1;
        if (this.#unlinkFrameSafe(record.raw_frame_path)) {
          deletedFiles += 1;
        }
      } else {
        kept.push(record);
      }
    }

    if (deletedRecords > 0) {
      this.#records = kept;
      this.#rebuildTokenIndex();
      this.#stats = {
        ...this.#stats,
        recordsIndexed: this.#records.length,
        rawFramesPurged: this.#stats.rawFramesPurged + deletedFiles,
      };
      this.#rewriteRecordsFile();
      this.#saveMeta();
    }

    return { deletedRecords, deletedFiles };
  }

  search(query: RecallSearchQuery = {}): RecallSearchResult {
    const queryTokens = query.query ? tokenize(query.query) : [];
    const appFilter = query.appName?.trim().toLowerCase() || undefined;
    const tagFilter = query.tag?.trim().toLowerCase() || undefined;
    const colorFilter = query.color?.trim().toLowerCase() || undefined;
    const fromMs = query.from ? Date.parse(query.from) : Number.NaN;
    const toMs = query.to ? Date.parse(query.to) : Number.NaN;

    let candidateIds: Set<string> | null = null;
    if (queryTokens.length > 0) {
      for (const token of queryTokens) {
        const matchingIds = new Set<string>();
        for (const [indexedToken, ids] of this.#tokenIndex) {
          if (indexedToken.includes(token)) {
            for (const id of ids) matchingIds.add(id);
          }
        }
        if (candidateIds === null) {
          candidateIds = matchingIds;
        } else {
          const narrowed = new Set<string>();
          for (const id of candidateIds) {
            if (matchingIds.has(id)) narrowed.add(id);
          }
          candidateIds = narrowed;
        }
        if (candidateIds.size === 0) break;
      }
    }

    const scored: { readonly record: RecallRecord; readonly score: number }[] =
      [];

    for (const record of this.#records) {
      if (candidateIds !== null && !candidateIds.has(record.id)) continue;
      if (appFilter && record.app_name.toLowerCase() !== appFilter) continue;
      if (
        tagFilter &&
        !record.visual_tags.some((tag) => tag.toLowerCase() === tagFilter)
      ) {
        continue;
      }
      if (
        colorFilter &&
        !record.dominant_colors.some((c) => c.toLowerCase() === colorFilter)
      ) {
        continue;
      }
      const capturedMs = Date.parse(record.captured_at);
      if (
        !Number.isNaN(fromMs) &&
        !Number.isNaN(capturedMs) &&
        capturedMs < fromMs
      ) {
        continue;
      }
      if (
        !Number.isNaN(toMs) &&
        !Number.isNaN(capturedMs) &&
        capturedMs > toMs
      ) {
        continue;
      }
      const score = scoreRecord(record, queryTokens);
      if (score <= 0) continue;
      scored.push({ record, score });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (
        Date.parse(b.record.captured_at) - Date.parse(a.record.captured_at)
      );
    });

    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.max(1, Math.min(200, query.limit ?? 50));
    const items = scored.slice(offset, offset + limit).map((s) => s.record);
    const facets = this.facets();

    return {
      items,
      total: scored.length,
      availableApps: facets.availableApps,
      availableTags: facets.availableTags,
      availableColors: facets.availableColors,
    };
  }

  facets(): {
    readonly availableApps: readonly string[];
    readonly availableTags: readonly string[];
    readonly availableColors: readonly string[];
  } {
    const apps = new Set<string>();
    const tags = new Set<string>();
    const colors = new Set<string>();
    for (const record of this.#records) {
      if (record.app_name) apps.add(record.app_name);
      for (const tag of record.visual_tags) tags.add(tag);
      for (const color of record.dominant_colors) colors.add(color);
    }
    return {
      availableApps: [...apps].sort((a, b) => a.localeCompare(b)),
      availableTags: [...tags].sort((a, b) => a.localeCompare(b)),
      availableColors: [...colors].sort((a, b) => a.localeCompare(b)),
    };
  }

  /**
   * Compact live screen context helper designed for QuickNoteModule to enrich
   * new notes with what the user is currently looking at (without raw pixels).
   */
  getCurrentScreenContext(
    maxAgeMs: number = DEFAULT_CURRENT_CONTEXT_MAX_AGE_MS,
  ): CurrentScreenContext {
    const latest = this.#records[0];
    if (!latest) {
      return {
        available: false,
        captured_at: null,
        app_name: null,
        window_title: null,
        summary: null,
        extracted_text_excerpt: null,
        visual_tags: [],
        urls: [],
        stale: true,
      };
    }
    const capturedMs = Date.parse(latest.captured_at);
    const ageMs = Number.isNaN(capturedMs)
      ? Infinity
      : this.#now() - capturedMs;
    const stale = ageMs > maxAgeMs;
    const excerpt =
      latest.extracted_text.length > 400
        ? `${latest.extracted_text.slice(0, 397)}...`
        : latest.extracted_text;
    return {
      available: true,
      captured_at: latest.captured_at,
      app_name: latest.app_name,
      window_title: latest.window_title,
      summary: latest.summary,
      extracted_text_excerpt: excerpt || null,
      visual_tags: latest.visual_tags,
      urls: latest.urls,
      stale,
    };
  }

  #unlinkFrameSafe(framePath: string | null): boolean {
    if (!framePath) return false;
    try {
      const safe = assertFramePathWithinRoot(this.#framesDir, framePath);
      const info = lstatSync(safe);
      if (info.isSymbolicLink() || !info.isFile()) {
        return false;
      }
      rmSync(safe, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  #trimToMaxRecords(): void {
    const removed = this.#records.slice(this.#config.maxRecords);
    this.#records = this.#records.slice(0, this.#config.maxRecords);
    for (const record of removed) {
      this.#unlinkFrameSafe(record.raw_frame_path);
    }
    this.#rebuildTokenIndex();
    this.#stats = {
      ...this.#stats,
      recordsIndexed: this.#records.length,
    };
    this.#rewriteRecordsFile();
  }

  #indexRecord(record: RecallRecord): void {
    for (const token of recordSearchTokens(record)) {
      let bucket = this.#tokenIndex.get(token);
      if (!bucket) {
        bucket = new Set<string>();
        this.#tokenIndex.set(token, bucket);
      }
      bucket.add(record.id);
    }
  }

  #rebuildTokenIndex(): void {
    this.#tokenIndex.clear();
    for (const record of this.#records) {
      this.#indexRecord(record);
    }
  }

  #load(): void {
    try {
      this.#assertNotSymlink(this.#dataDir);
      this.#assertNotSymlink(this.#metaFile);
      const rawMeta = readFileSync(this.#metaFile, "utf8");
      const parsed: unknown = JSON.parse(rawMeta);
      const validated = persistedMetaSchema.safeParse(parsed);
      if (validated.success) {
        assertLoopbackOnlyUrl(validated.data.config.localVlmUrl);
        if (validated.data.config.localOcrUrl !== null) {
          assertLoopbackOnlyUrl(validated.data.config.localOcrUrl);
        }
        this.#config = validated.data.config;
        this.#paused = validated.data.paused;
        this.#pausedUntilMs = validated.data.pausedUntilMs;
        this.#stats = validated.data.stats;
      }
    } catch {
      // Missing, symlinked, or tampered meta file starts from safe default-OFF settings.
    }

    try {
      this.#assertNotSymlink(this.#recordsFile);
      const rawNdjson = readFileSync(this.#recordsFile, "utf8");
      const loaded: RecallRecord[] = [];
      for (const line of rawNdjson.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          const validated = recallRecordSchema.safeParse(parsed);
          if (validated.success) {
            loaded.push(validated.data);
          }
        } catch {
          // Skip partial/corrupt NDJSON line without discarding valid history.
        }
      }
      loaded.sort(
        (a, b) => Date.parse(b.captured_at) - Date.parse(a.captured_at),
      );
      this.#records = loaded.slice(0, this.#config.maxRecords);
      this.#rebuildTokenIndex();
      this.#stats = {
        ...this.#stats,
        recordsIndexed: this.#records.length,
      };
    } catch {
      // No NDJSON file yet.
    }
  }

  #assertNotSymlink(targetPath: string): void {
    try {
      const info = lstatSync(targetPath);
      if (info.isSymbolicLink()) {
        throw new LocalOnlySecurityError(
          "PATH_OUTSIDE_ROOT",
          targetPath,
          "symlink rejected in Screen Recall storage",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  #ensurePrivateDataDir(): void {
    this.#assertNotSymlink(this.#dataDir);
    mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(this.#dataDir, 0o700);
      } catch {
        // Ignore chmod errors on unsupported filesystems.
      }
    }
  }

  #atomicWritePrivateFile(targetPath: string, content: string): void {
    this.#ensurePrivateDataDir();
    this.#assertNotSymlink(targetPath);
    const staged = `${targetPath}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(staged, content, { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") {
        chmodSync(staged, 0o600);
      }
      renameSync(staged, targetPath);
    } catch (error) {
      try {
        rmSync(staged, { force: true });
      } catch {
        // Best-effort cleanup of staged file.
      }
      throw error;
    }
  }

  #saveMeta(): void {
    const payload = {
      version: 1 as const,
      config: this.#config,
      paused: this.#paused,
      pausedUntilMs: this.#pausedUntilMs,
      stats: this.#stats,
    };
    this.#atomicWritePrivateFile(
      this.#metaFile,
      `${JSON.stringify(payload, null, 2)}\n`,
    );
  }

  #rewriteRecordsFile(): void {
    // Write oldest-to-newest so subsequent appends preserve chronological order.
    const lines = [...this.#records]
      .reverse()
      .map((record) => JSON.stringify(record))
      .join("\n");
    this.#atomicWritePrivateFile(this.#recordsFile, lines ? `${lines}\n` : "");
  }
}
