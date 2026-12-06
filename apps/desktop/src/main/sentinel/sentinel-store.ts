import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { compileRule } from "./rule-compiler.js";
import {
  assertLoopbackUrl,
  DEFAULT_SENTINEL_CONFIG,
  EMPTY_SENTINEL_STATS,
  sentinelConfigSchema,
  sentinelRuleInputSchema,
  sentinelSourceSchema,
  type CompiledRule,
  type SentinelConfig,
  type SentinelRuleInput,
  type SentinelStats,
  type SentinelTriggerRecord,
  type SentinelTriggerStatus,
} from "./types.js";

const triggerRecordSchema = z.object({
  id: z.string().min(1),
  createdAt: z.string().min(1),
  source: sentinelSourceSchema,
  ruleId: z.string().min(1),
  ruleName: z.string().min(1),
  decision: z.enum(["quick_note_prompt", "wake_another_me"]),
  confidence: z.number().min(0).max(1),
  summary: z.string(),
  suggestedAction: z.string(),
  reason: z.string(),
  matchedSignals: z.array(z.string()),
  status: z.enum(["pending", "accepted", "dismissed"]),
});

const statsSchema = z.object({
  eventsSeen: z.number().int().min(0),
  silentlyDropped: z.number().int().min(0),
  stage2Evaluated: z.number().int().min(0),
  triggered: z.number().int().min(0),
  quietHoursSuppressed: z.number().int().min(0),
  cooldownSuppressed: z.number().int().min(0),
  rateLimited: z.number().int().min(0),
  cloudCallsAvoided: z.number().int().min(0),
  lastEventAt: z.string().nullable(),
  lastTriggerAt: z.string().nullable(),
});

const MAX_SENTINEL_STORE_BYTES = 4 * 1024 * 1024;
const MAX_SENTINEL_RULES = 100;

const readOnlyNoFollowFlags = (): number =>
  fsConstants.O_RDONLY |
  (process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0));

function readBoundedRegularFileSync(
  targetPath: string,
  maxBytes: number,
): string {
  const fd = openSync(targetPath, readOnlyNoFollowFlags());
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error(
        `Ambient Sentinel refuses non-regular storage path: ${targetPath}`,
      );
    }
    if (info.size > maxBytes) {
      throw new Error(
        `Ambient Sentinel storage file exceeds ${maxBytes} byte limit`,
      );
    }
    if (info.size === 0) return "";
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const read = readSync(fd, buffer, offset, info.size - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

async function readBoundedRegularFileAsync(
  targetPath: string,
  maxBytes: number,
): Promise<string> {
  const handle = await fsp.open(targetPath, readOnlyNoFollowFlags());
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(
        `Ambient Sentinel refuses non-regular storage path: ${targetPath}`,
      );
    }
    if (info.size > maxBytes) {
      throw new Error(
        `Ambient Sentinel storage file exceeds ${maxBytes} byte limit`,
      );
    }
    if (info.size === 0) return "";
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        info.size - offset,
        offset,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await handle.close();
  }
}

const persistedStateSchema = z.object({
  version: z.literal(1),
  config: sentinelConfigSchema,
  paused: z.boolean(),
  pausedUntilMs: z.number().int().nullable(),
  ruleInputs: z.array(sentinelRuleInputSchema).max(MAX_SENTINEL_RULES),
  stats: statsSchema,
  triggers: z.array(triggerRecordSchema),
});

interface PersistedSentinelState {
  readonly version: 1;
  readonly config: SentinelConfig;
  readonly paused: boolean;
  readonly pausedUntilMs: number | null;
  readonly ruleInputs: readonly SentinelRuleInput[];
  readonly stats: SentinelStats;
  readonly triggers: readonly SentinelTriggerRecord[];
}

export interface SentinelStoreOptions {
  readonly filePath: string;
  readonly now?: () => number;
  /**
   * When true, skips synchronous disk loading in the constructor so the caller
   * can hydrate asynchronously via `loadAsync()` (falling back to lazy sync
   * hydration if accessed earlier).
   */
  readonly deferLoad?: boolean;
}

/**
 * Bounded ring-buffer ledger and atomic JSON persistence store for Ambient Sentinel.
 * Keeps trigger history, compiled rules, filter statistics, and pause controls
 * local on disk with 0600 permissions.
 */
export class SentinelStore {
  readonly #filePath: string;
  readonly #now: () => number;
  #config: SentinelConfig = {
    ...DEFAULT_SENTINEL_CONFIG,
    sources: { ...DEFAULT_SENTINEL_CONFIG.sources },
    quietHours: { ...DEFAULT_SENTINEL_CONFIG.quietHours },
  };
  #paused = false;
  #pausedUntilMs: number | null = null;
  #ruleInputs: SentinelRuleInput[] = [];
  #compiledRules: CompiledRule[] = [];
  #stats: SentinelStats = { ...EMPTY_SENTINEL_STATS };
  #triggers: SentinelTriggerRecord[] = [];
  #loaded = false;
  #mutated = false;
  #loadPromise: Promise<void> | undefined;

  constructor(options: SentinelStoreOptions) {
    this.#filePath = options.filePath;
    this.#now = options.now ?? (() => Date.now());
    if (!options.deferLoad) {
      this.#loadSync();
    }
  }

  isLoaded(): boolean {
    return this.#loaded;
  }

  async loadAsync(): Promise<void> {
    if (this.#loaded || this.#mutated) return;
    this.#loadPromise ??= this.#doLoadAsync().finally(() => {
      this.#loadPromise = undefined;
    });
    return this.#loadPromise;
  }

  config(): SentinelConfig {
    this.#ensureLoadedSync();
    return this.#config;
  }

  rules(): readonly CompiledRule[] {
    this.#ensureLoadedSync();
    return this.#compiledRules;
  }

  ruleInputs(): readonly SentinelRuleInput[] {
    this.#ensureLoadedSync();
    return this.#ruleInputs;
  }

  stats(): SentinelStats {
    this.#ensureLoadedSync();
    return this.#stats;
  }

  triggers(): readonly SentinelTriggerRecord[] {
    this.#ensureLoadedSync();
    return this.#triggers;
  }

  isPaused(nowMs: number = this.#now()): boolean {
    this.#ensureLoadedSync();
    if (!this.#paused) return false;
    if (this.#pausedUntilMs !== null && nowMs >= this.#pausedUntilMs) {
      this.#paused = false;
      this.#pausedUntilMs = null;
      this.#mutated = true;
      this.#save();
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

  updateConfig(
    patch: Partial<
      Omit<SentinelConfig, "sources" | "quietHours"> & {
        readonly sources?: Partial<SentinelConfig["sources"]>;
        readonly quietHours?: Partial<SentinelConfig["quietHours"]>;
      }
    >,
  ): SentinelConfig {
    this.#ensureLoadedSync();
    if (
      patch.sources !== undefined &&
      (typeof patch.sources !== "object" ||
        patch.sources === null ||
        Array.isArray(patch.sources))
    ) {
      throw new Error("Invalid sources patch");
    }
    if (
      patch.quietHours !== undefined &&
      (typeof patch.quietHours !== "object" ||
        patch.quietHours === null ||
        Array.isArray(patch.quietHours))
    ) {
      throw new Error("Invalid quietHours patch");
    }
    const merged: SentinelConfig = sentinelConfigSchema.parse({
      ...this.#config,
      ...patch,
      sources: {
        ...this.#config.sources,
        ...(patch.sources ?? {}),
      },
      quietHours: {
        ...this.#config.quietHours,
        ...(patch.quietHours ?? {}),
      },
    });
    assertLoopbackUrl(merged.localModelUrl);
    this.#config = merged;
    // Recompile rules if default cooldown changed.
    this.#compiledRules = this.#ruleInputs.map((input) =>
      compileRule(
        input,
        this.#config.defaultRuleCooldownMs,
        new Date(this.#now()),
      ),
    );
    this.#trimLedger();
    this.#mutated = true;
    this.#save();
    return this.#config;
  }

  setRules(inputs: readonly SentinelRuleInput[]): readonly CompiledRule[] {
    this.#ensureLoadedSync();
    if (inputs.length > MAX_SENTINEL_RULES) {
      throw new Error(
        `Ambient Sentinel allows at most ${MAX_SENTINEL_RULES} rules`,
      );
    }
    const validated = inputs.map((item) => sentinelRuleInputSchema.parse(item));
    this.#ruleInputs = validated;
    const nowDate = new Date(this.#now());
    this.#compiledRules = validated.map((input) =>
      compileRule(input, this.#config.defaultRuleCooldownMs, nowDate),
    );
    this.#mutated = true;
    this.#save();
    return this.#compiledRules;
  }

  addRule(input: SentinelRuleInput): CompiledRule {
    this.#ensureLoadedSync();
    const validated = sentinelRuleInputSchema.parse(input);
    const existingIndex = this.#ruleInputs.findIndex(
      (item) => item.id === validated.id,
    );
    if (existingIndex < 0 && this.#ruleInputs.length >= MAX_SENTINEL_RULES) {
      throw new Error(
        `Ambient Sentinel allows at most ${MAX_SENTINEL_RULES} rules`,
      );
    }
    if (existingIndex >= 0) {
      this.#ruleInputs[existingIndex] = validated;
    } else {
      this.#ruleInputs.push(validated);
    }
    const compiled = compileRule(
      validated,
      this.#config.defaultRuleCooldownMs,
      new Date(this.#now()),
    );
    if (existingIndex >= 0) {
      this.#compiledRules[existingIndex] = compiled;
    } else {
      this.#compiledRules.push(compiled);
    }
    this.#mutated = true;
    this.#save();
    return compiled;
  }

  removeRule(ruleId: string): boolean {
    this.#ensureLoadedSync();
    const index = this.#ruleInputs.findIndex((item) => item.id === ruleId);
    if (index < 0) return false;
    this.#ruleInputs.splice(index, 1);
    this.#compiledRules.splice(index, 1);
    this.#mutated = true;
    this.#save();
    return true;
  }

  toggleRule(ruleId: string, enabled: boolean): CompiledRule | null {
    this.#ensureLoadedSync();
    const index = this.#ruleInputs.findIndex((item) => item.id === ruleId);
    if (index < 0) return null;
    const updated: SentinelRuleInput = {
      ...this.#ruleInputs[index]!,
      enabled,
    };
    this.#ruleInputs[index] = updated;
    const compiled = compileRule(
      updated,
      this.#config.defaultRuleCooldownMs,
      new Date(this.#now()),
    );
    this.#compiledRules[index] = compiled;
    this.#mutated = true;
    this.#save();
    return compiled;
  }

  pause(durationMs?: number): void {
    this.#ensureLoadedSync();
    this.#paused = true;
    this.#pausedUntilMs =
      durationMs !== undefined && durationMs > 0
        ? this.#now() + durationMs
        : null;
    this.#mutated = true;
    this.#save();
  }

  resume(): void {
    this.#ensureLoadedSync();
    this.#paused = false;
    this.#pausedUntilMs = null;
    this.#mutated = true;
    this.#save();
  }

  recordEventSeen(nowMs: number = this.#now()): void {
    this.#ensureLoadedSync();
    this.#stats = {
      ...this.#stats,
      eventsSeen: this.#stats.eventsSeen + 1,
      lastEventAt: new Date(nowMs).toISOString(),
    };
    this.#mutated = true;
  }

  recordPrefilterDrop(): void {
    this.#ensureLoadedSync();
    this.#stats = {
      ...this.#stats,
      silentlyDropped: this.#stats.silentlyDropped + 1,
      cloudCallsAvoided: this.#stats.cloudCallsAvoided + 1,
    };
    this.#mutated = true;
    this.#save();
  }

  recordSuppressed(reason: "quiet_hours" | "cooldown" | "rate_limit"): void {
    this.#ensureLoadedSync();
    this.#stats = {
      ...this.#stats,
      silentlyDropped: this.#stats.silentlyDropped + 1,
      cloudCallsAvoided: this.#stats.cloudCallsAvoided + 1,
      quietHoursSuppressed:
        this.#stats.quietHoursSuppressed + (reason === "quiet_hours" ? 1 : 0),
      cooldownSuppressed:
        this.#stats.cooldownSuppressed + (reason === "cooldown" ? 1 : 0),
      rateLimited: this.#stats.rateLimited + (reason === "rate_limit" ? 1 : 0),
    };
    this.#mutated = true;
    this.#save();
  }

  recordStage2Ignored(): void {
    this.#ensureLoadedSync();
    this.#stats = {
      ...this.#stats,
      stage2Evaluated: this.#stats.stage2Evaluated + 1,
      silentlyDropped: this.#stats.silentlyDropped + 1,
      cloudCallsAvoided: this.#stats.cloudCallsAvoided + 1,
    };
    this.#mutated = true;
    this.#save();
  }

  recordTrigger(trigger: SentinelTriggerRecord): void {
    this.#ensureLoadedSync();
    this.#stats = {
      ...this.#stats,
      stage2Evaluated: this.#stats.stage2Evaluated + 1,
      triggered: this.#stats.triggered + 1,
      cloudCallsAvoided: this.#stats.cloudCallsAvoided + 1,
      lastTriggerAt: trigger.createdAt,
    };
    // Newest first inside the bounded ring buffer.
    this.#triggers.unshift(trigger);
    this.#trimLedger();
    this.#mutated = true;
    this.#save();
  }

  updateTriggerStatus(
    triggerId: string,
    status: SentinelTriggerStatus,
  ): SentinelTriggerRecord | null {
    this.#ensureLoadedSync();
    const index = this.#triggers.findIndex((item) => item.id === triggerId);
    if (index < 0) return null;
    const updated: SentinelTriggerRecord = {
      ...this.#triggers[index]!,
      status,
    };
    this.#triggers[index] = updated;
    this.#mutated = true;
    this.#save();
    return updated;
  }

  clearTriggers(): void {
    this.#ensureLoadedSync();
    this.#triggers = [];
    this.#mutated = true;
    this.#save();
  }

  #trimLedger(): void {
    const limit = this.#config.maxLedgerEntries;
    if (this.#triggers.length > limit) {
      this.#triggers = this.#triggers.slice(0, limit);
    }
  }

  #ensureLoadedSync(): void {
    if (this.#loaded) return;
    this.#loadSync();
  }

  #applyLoadedRaw(raw: string): void {
    try {
      const parsed: unknown = JSON.parse(raw);
      const validated = persistedStateSchema.safeParse(parsed);
      if (!validated.success) return;
      const data = validated.data;
      assertLoopbackUrl(data.config.localModelUrl);
      this.#config = data.config;
      this.#paused = data.paused;
      this.#pausedUntilMs = data.pausedUntilMs;
      this.#ruleInputs = [...data.ruleInputs];
      const nowDate = new Date(this.#now());
      this.#compiledRules = this.#ruleInputs.map((input) =>
        compileRule(input, this.#config.defaultRuleCooldownMs, nowDate),
      );
      this.#stats = data.stats;
      this.#triggers = [...data.triggers];
      this.#trimLedger();
    } catch {
      // Corrupt ledger file falls back to safe default-OFF defaults without crashing.
    }
  }

  #loadSync(): void {
    this.#loaded = true;
    let raw: string;
    try {
      this.#assertNotSymlink(path.dirname(this.#filePath));
      this.#assertNotSymlink(this.#filePath);
      raw = readBoundedRegularFileSync(
        this.#filePath,
        MAX_SENTINEL_STORE_BYTES,
      );
    } catch {
      return;
    }
    this.#applyLoadedRaw(raw);
  }

  async #doLoadAsync(): Promise<void> {
    let raw: string;
    try {
      await this.#assertNotSymlinkAsync(path.dirname(this.#filePath));
      await this.#assertNotSymlinkAsync(this.#filePath);
      raw = await readBoundedRegularFileAsync(
        this.#filePath,
        MAX_SENTINEL_STORE_BYTES,
      );
    } catch {
      this.#loaded = true;
      return;
    }
    if (this.#loaded || this.#mutated) return;
    this.#loaded = true;
    this.#applyLoadedRaw(raw);
  }

  #assertNotSymlink(targetPath: string): void {
    try {
      const info = lstatSync(targetPath);
      if (info.isSymbolicLink()) {
        throw new Error(
          `Ambient Sentinel refuses symlinked storage path: ${targetPath}`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async #assertNotSymlinkAsync(targetPath: string): Promise<void> {
    try {
      const info = await fsp.lstat(targetPath);
      if (info.isSymbolicLink()) {
        throw new Error(
          `Ambient Sentinel refuses symlinked storage path: ${targetPath}`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  #save(): void {
    const payload: PersistedSentinelState = {
      version: 1,
      config: this.#config,
      paused: this.#paused,
      pausedUntilMs: this.#pausedUntilMs,
      ruleInputs: this.#ruleInputs,
      stats: this.#stats,
      triggers: this.#triggers,
    };
    const parentDir = path.dirname(this.#filePath);
    this.#assertNotSymlink(parentDir);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(parentDir, 0o700);
      } catch {
        // Ignore chmod errors on restricted filesystems.
      }
    }
    this.#assertNotSymlink(this.#filePath);
    const staged = `${this.#filePath}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(staged, `${JSON.stringify(payload, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      if (process.platform !== "win32") {
        chmodSync(staged, 0o600);
      }
      renameSync(staged, this.#filePath);
    } catch (error) {
      try {
        rmSync(staged, { force: true });
      } catch {
        // Best-effort cleanup of staged file.
      }
      throw error;
    }
  }
}
