// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { redactSensitiveText } from "../../../sensitive-text.js";
import {
  applyTraitUpdate,
  assertValidSoulGrowthAgentId,
  deleteTraitById,
  formatUtcDate,
  isValidSoulGrowthAgentId,
  parseTraitsMarkdown,
  renderTraitsMarkdown,
  restoreReplacedTraitInDoc,
  toggleLockTraitById,
  type ApplyTraitUpdateInput,
  type ApplyTraitUpdateResult,
  type EvolvedTraitEntry,
  type ParsedTraitsDocument,
} from "./traits-md.js";

export const DEFAULT_SOUL_GROWTH_ENABLED = true;
export const DEFAULT_SOUL_GROWTH_EVERY_DAYS = 3;
export const MIN_SOUL_GROWTH_EVERY_DAYS = 1;
export const MAX_SOUL_GROWTH_EVERY_DAYS = 60;
export const MAX_STORED_DIRECT_MESSAGES = 400;
export const MAX_DIRECT_MESSAGE_CHARS = 500;
export const MAX_CONVERSATION_TOTAL_CHARS = 24_000;

export type SoulGrowthOutcome =
  | "added"
  | "replaced"
  | "unchanged"
  | "skipped_airgap"
  | "failed";

export interface SoulGrowthConfig {
  readonly enabled: boolean;
  readonly everyDays: number;
}

export interface SoulGrowthConfigPatch {
  readonly enabled?: boolean;
  readonly everyDays?: number;
}

export interface SoulGrowthAgentState {
  readonly lastRunAt?: string;
  readonly outcome?: SoulGrowthOutcome;
  readonly trait?: string;
  readonly traitAt?: string;
  readonly replacedTrait?: string;
  readonly replacedAt?: string;
  readonly error?: string;
  readonly readUpTo?: string;
  readonly lastUserMessageAt?: string;
}

export interface SoulGrowthStateFile {
  readonly version: 1;
  readonly config: SoulGrowthConfig;
  readonly agents: Readonly<Record<string, SoulGrowthAgentState>>;
}

export interface SoulGrowthDirectMessage {
  readonly id: string;
  readonly text: string;
  readonly at: string;
}

export interface SoulGrowthStatusSnapshot {
  readonly agentId: string;
  readonly config: SoulGrowthConfig;
  readonly traits: readonly EvolvedTraitEntry[];
  readonly state: SoulGrowthAgentState;
  readonly pendingDirectMessages: number;
}

const VALID_OUTCOMES = new Set<SoulGrowthOutcome>([
  "added",
  "replaced",
  "unchanged",
  "skipped_airgap",
  "failed",
]);

export function clampSoulGrowthEveryDays(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_SOUL_GROWTH_EVERY_DAYS;
  }
  const rounded = Math.round(raw);
  return Math.min(
    MAX_SOUL_GROWTH_EVERY_DAYS,
    Math.max(MIN_SOUL_GROWTH_EVERY_DAYS, rounded),
  );
}

function truncateRunes(text: string, maxRunes: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxRunes) return text;
  return chars.slice(0, maxRunes).join("");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeOptionalString(
  value: unknown,
  maxLength = 512,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return truncateRunes(trimmed, maxLength);
}

function sanitizeAgentState(raw: unknown): SoulGrowthAgentState {
  if (!isPlainRecord(raw)) return {};
  const outcome =
    typeof raw.outcome === "string" &&
    VALID_OUTCOMES.has(raw.outcome as SoulGrowthOutcome)
      ? (raw.outcome as SoulGrowthOutcome)
      : undefined;
  const lastRunAt = sanitizeOptionalString(raw.lastRunAt, 64);
  const trait = sanitizeOptionalString(raw.trait, 220);
  const traitAt = sanitizeOptionalString(raw.traitAt, 64);
  const replacedTrait = sanitizeOptionalString(raw.replacedTrait, 220);
  const replacedAt = sanitizeOptionalString(raw.replacedAt, 64);
  const error = sanitizeOptionalString(raw.error, 300);
  const readUpTo = sanitizeOptionalString(raw.readUpTo, 160);
  const lastUserMessageAt = sanitizeOptionalString(raw.lastUserMessageAt, 64);
  return {
    ...(lastRunAt ? { lastRunAt } : {}),
    ...(outcome ? { outcome } : {}),
    ...(trait ? { trait } : {}),
    ...(traitAt ? { traitAt } : {}),
    ...(replacedTrait ? { replacedTrait } : {}),
    ...(replacedAt ? { replacedAt } : {}),
    ...(error ? { error } : {}),
    ...(readUpTo ? { readUpTo } : {}),
    ...(lastUserMessageAt ? { lastUserMessageAt } : {}),
  };
}

function parseStateFile(rawText: string): SoulGrowthStateFile {
  const fallback: SoulGrowthStateFile = {
    version: 1,
    config: {
      enabled: DEFAULT_SOUL_GROWTH_ENABLED,
      everyDays: DEFAULT_SOUL_GROWTH_EVERY_DAYS,
    },
    agents: Object.create(null) as Record<string, SoulGrowthAgentState>,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return fallback;
  }
  if (!isPlainRecord(parsed)) return fallback;

  const rawConfig = isPlainRecord(parsed.config) ? parsed.config : {};
  const config: SoulGrowthConfig = {
    enabled:
      typeof rawConfig.enabled === "boolean"
        ? rawConfig.enabled
        : DEFAULT_SOUL_GROWTH_ENABLED,
    everyDays: clampSoulGrowthEveryDays(rawConfig.everyDays),
  };

  const agents = Object.create(null) as Record<string, SoulGrowthAgentState>;
  if (isPlainRecord(parsed.agents)) {
    for (const [key, value] of Object.entries(parsed.agents)) {
      if (!isValidSoulGrowthAgentId(key)) continue;
      agents[key] = sanitizeAgentState(value);
    }
  }
  return { version: 1, config, agents };
}

function parseMessagesFile(rawText: string): SoulGrowthDirectMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const items: SoulGrowthDirectMessage[] = [];
  for (const entry of parsed) {
    if (!isPlainRecord(entry)) continue;
    const id = sanitizeOptionalString(entry.id, 160);
    const text = sanitizeOptionalString(entry.text, MAX_DIRECT_MESSAGE_CHARS);
    const at = sanitizeOptionalString(entry.at, 64);
    if (!id || !text || !at) continue;
    items.push({ id, text, at });
  }
  return items.slice(-MAX_STORED_DIRECT_MESSAGES);
}

/**
 * Local independent sidecar store for `<agentId>.md`, `state.json`, and bounded
 * `<agentId>.messages.json`. Enforces `0o700` directory mode, `0o600` file mode,
 * atomic temp-file renames, symlink rejection, and serialized mutations.
 */
export class SoulGrowthStore {
  readonly #rootDir: string;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(rootDir: string) {
    if (!rootDir || !rootDir.trim()) {
      throw new TypeError("SoulGrowthStore requires a non-empty rootDir");
    }
    this.#rootDir = path.resolve(rootDir);
  }

  get rootDir(): string {
    return this.#rootDir;
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#writeQueue.then(task, task);
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #ensureRootDir(): Promise<string> {
    await mkdir(this.#rootDir, { recursive: true, mode: 0o700 });
    await chmod(this.#rootDir, 0o700).catch(() => undefined);
    return realpath(this.#rootDir);
  }

  async #resolveSafeChild(filename: string): Promise<string> {
    const realRoot = await this.#ensureRootDir();
    const targetPath = path.resolve(realRoot, filename);
    const relative = path.relative(realRoot, targetPath);
    if (
      !relative ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      relative.includes(path.sep)
    ) {
      throw new RangeError("Soul-growth path escaped storage root");
    }
    try {
      const info = await lstat(targetPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(
          "Refusing to access non-regular file in soul-growth dir",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
    }
    return targetPath;
  }

  async #readTextIfExists(filename: string): Promise<string | undefined> {
    const targetPath = path.resolve(this.#rootDir, filename);
    const relative = path.relative(this.#rootDir, targetPath);
    if (
      !relative ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      relative.includes(path.sep)
    ) {
      throw new RangeError("Soul-growth path escaped storage root");
    }
    try {
      const info = await lstat(targetPath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error("Refusing to read non-regular file in soul-growth dir");
      }
      return await readFile(targetPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async #writeAtomicFile(filename: string, content: string): Promise<void> {
    const targetPath = await this.#resolveSafeChild(filename);
    const dir = path.dirname(targetPath);
    const tempPath = path.join(
      dir,
      `.${filename}.${process.pid}.${randomUUID()}.tmp`,
    );
    let moved = false;
    try {
      await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
      await chmod(tempPath, 0o600).catch(() => undefined);
      await rename(tempPath, targetPath);
      moved = true;
    } finally {
      if (!moved) {
        await unlink(tempPath).catch(() => undefined);
      }
    }
  }

  async readState(): Promise<SoulGrowthStateFile> {
    const raw = await this.#readTextIfExists("state.json");
    return raw === undefined ? parseStateFile("") : parseStateFile(raw);
  }

  async #writeStateUnlocked(state: SoulGrowthStateFile): Promise<void> {
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    await this.#writeAtomicFile("state.json", serialized);
  }

  async getConfig(): Promise<SoulGrowthConfig> {
    return (await this.readState()).config;
  }

  async updateConfig(patch: SoulGrowthConfigPatch): Promise<SoulGrowthConfig> {
    return this.#serialize(async () => {
      const current = await this.readState();
      const nextConfig: SoulGrowthConfig = {
        enabled:
          typeof patch.enabled === "boolean"
            ? patch.enabled
            : current.config.enabled,
        everyDays:
          patch.everyDays !== undefined
            ? clampSoulGrowthEveryDays(patch.everyDays)
            : current.config.everyDays,
      };
      const nextState: SoulGrowthStateFile = {
        version: 1,
        config: nextConfig,
        agents: current.agents,
      };
      await this.#writeStateUnlocked(nextState);
      return nextConfig;
    });
  }

  async updateAgentState(
    rawAgentId: string,
    patch: Partial<SoulGrowthAgentState>,
    clearFields: readonly (keyof SoulGrowthAgentState)[] = [],
  ): Promise<SoulGrowthAgentState> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    return this.#serialize(async () => {
      const current = await this.readState();
      const existing = current.agents[agentId] ?? {};
      const merged: Record<string, unknown> = {
        ...existing,
        ...patch,
      };
      for (const field of clearFields) {
        delete merged[field];
      }
      const sanitized = sanitizeAgentState(merged);
      const nextAgents = Object.create(null) as Record<
        string,
        SoulGrowthAgentState
      >;
      for (const [key, value] of Object.entries(current.agents)) {
        nextAgents[key] = value;
      }
      nextAgents[agentId] = sanitized;
      await this.#writeStateUnlocked({
        version: 1,
        config: current.config,
        agents: nextAgents,
      });
      return sanitized;
    });
  }

  async readTraitsDocument(rawAgentId: string): Promise<ParsedTraitsDocument> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const raw = (await this.#readTextIfExists(`${agentId}.md`)) ?? "";
    return parseTraitsMarkdown(raw);
  }

  async applyReflectionTrait(
    rawAgentId: string,
    input: ApplyTraitUpdateInput,
  ): Promise<ApplyTraitUpdateResult> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    return this.#serialize(async () => {
      const currentDoc = await this.readTraitsDocument(agentId);
      const result = applyTraitUpdate(currentDoc, input);
      if (result.status === "added" || result.status === "replaced") {
        await this.#writeAtomicFile(
          `${agentId}.md`,
          renderTraitsMarkdown(result.doc),
        );
      }
      return result;
    });
  }

  async deleteTrait(
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly removed: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const removed = await this.#serialize(async () => {
      const doc = await this.readTraitsDocument(agentId);
      const result = deleteTraitById(doc, traitId);
      if (!result.removed) return false;
      await this.#writeAtomicFile(
        `${agentId}.md`,
        renderTraitsMarkdown(result.doc),
      );
      return true;
    });
    return {
      removed,
      status: await this.getStatus(agentId),
    };
  }

  async toggleLockTrait(
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly locked?: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const locked = await this.#serialize(async () => {
      const doc = await this.readTraitsDocument(agentId);
      const result = toggleLockTraitById(doc, traitId);
      if (!result.trait) return undefined;
      await this.#writeAtomicFile(
        `${agentId}.md`,
        renderTraitsMarkdown(result.doc),
      );
      return result.trait.locked;
    });
    return {
      ...(locked !== undefined ? { locked } : {}),
      status: await this.getStatus(agentId),
    };
  }

  async restoreReplacedTrait(
    rawAgentId: string,
    nowMs: number = Date.now(),
  ): Promise<{
    readonly restored: boolean;
    readonly reason?: "nothing_to_restore" | "all_locked" | "unchanged";
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const outcome = await this.#serialize(async () => {
      const stateFile = await this.readState();
      const agentState = stateFile.agents[agentId];
      if (!agentState?.replacedTrait) {
        return { restored: false, reason: "nothing_to_restore" as const };
      }
      const doc = await this.readTraitsDocument(agentId);
      const restoreDate = agentState.replacedAt
        ? agentState.replacedAt.slice(0, 10)
        : formatUtcDate(nowMs);
      const result = restoreReplacedTraitInDoc(doc, {
        trait: agentState.replacedTrait,
        date: /^\d{4}-\d{2}-\d{2}$/u.test(restoreDate)
          ? restoreDate
          : formatUtcDate(nowMs),
        ...(agentState.trait ? { currentTraitText: agentState.trait } : {}),
      });
      if (result.status === "all_locked") {
        return { restored: false, reason: "all_locked" as const };
      }
      if (result.status === "unchanged") {
        return { restored: false, reason: "unchanged" as const };
      }
      await this.#writeAtomicFile(
        `${agentId}.md`,
        renderTraitsMarkdown(result.doc),
      );
      const nextAgents = Object.create(null) as Record<
        string,
        SoulGrowthAgentState
      >;
      for (const [key, value] of Object.entries(stateFile.agents)) {
        nextAgents[key] = value;
      }
      const nextAgent: Record<string, unknown> = {
        ...agentState,
        trait: result.trait.text,
        traitAt: result.trait.date,
      };
      delete nextAgent.replacedTrait;
      delete nextAgent.replacedAt;
      nextAgents[agentId] = sanitizeAgentState(nextAgent);
      await this.#writeStateUnlocked({
        version: 1,
        config: stateFile.config,
        agents: nextAgents,
      });
      return { restored: true as const };
    });
    return {
      restored: outcome.restored,
      ...("reason" in outcome && outcome.reason
        ? { reason: outcome.reason }
        : {}),
      status: await this.getStatus(agentId),
    };
  }

  async appendDirectUserMessage(
    rawAgentId: string,
    message: SoulGrowthDirectMessage,
  ): Promise<void> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const cleanedText = truncateRunes(
      redactSensitiveText(message.text.replace(/\s+/gu, " ").trim()),
      MAX_DIRECT_MESSAGE_CHARS,
    );
    if (!cleanedText) return;

    await this.#serialize(async () => {
      const filename = `${agentId}.messages.json`;
      const existingRaw = await this.#readTextIfExists(filename);
      const existing = existingRaw ? parseMessagesFile(existingRaw) : [];
      if (existing.some((entry) => entry.id === message.id)) {
        return;
      }
      const next = [
        ...existing,
        {
          id: sanitizeOptionalString(message.id, 160) ?? randomUUID(),
          text: cleanedText,
          at: message.at,
        },
      ].slice(-MAX_STORED_DIRECT_MESSAGES);
      await this.#writeAtomicFile(filename, `${JSON.stringify(next)}\n`);

      const stateFile = await this.readState();
      const agentState = stateFile.agents[agentId] ?? {};
      const nextAgents = Object.create(null) as Record<
        string,
        SoulGrowthAgentState
      >;
      for (const [key, value] of Object.entries(stateFile.agents)) {
        nextAgents[key] = value;
      }
      nextAgents[agentId] = sanitizeAgentState({
        ...agentState,
        lastUserMessageAt: message.at,
      });
      await this.#writeStateUnlocked({
        version: 1,
        config: stateFile.config,
        agents: nextAgents,
      });
    });
  }

  async readDirectMessagesSince(
    rawAgentId: string,
    readUpTo?: string,
  ): Promise<{
    readonly messages: readonly SoulGrowthDirectMessage[];
    readonly totalUnreadCount: number;
    readonly latestMessageId?: string;
  }> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const raw = await this.#readTextIfExists(`${agentId}.messages.json`);
    const all = raw ? parseMessagesFile(raw) : [];
    let unread = all;
    if (readUpTo) {
      const cursorIndex = all.findIndex((entry) => entry.id === readUpTo);
      if (cursorIndex !== -1) {
        unread = all.slice(cursorIndex + 1);
      }
    }
    const cappedCount = unread.slice(-MAX_STORED_DIRECT_MESSAGES);
    // Keep newest messages within the 24,000-character total conversation budget.
    const budgetedReversed: SoulGrowthDirectMessage[] = [];
    let totalChars = 0;
    for (let i = cappedCount.length - 1; i >= 0; i -= 1) {
      const entry = cappedCount[i]!;
      const len = Array.from(entry.text).length;
      if (
        budgetedReversed.length > 0 &&
        totalChars + len > MAX_CONVERSATION_TOTAL_CHARS
      ) {
        break;
      }
      budgetedReversed.push(entry);
      totalChars += len;
    }
    const messages = budgetedReversed.reverse();
    const latestMessageId = unread[unread.length - 1]?.id;
    return {
      messages,
      totalUnreadCount: unread.length,
      ...(latestMessageId ? { latestMessageId } : {}),
    };
  }

  async getStatus(rawAgentId: string): Promise<SoulGrowthStatusSnapshot> {
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const [stateFile, doc] = await Promise.all([
      this.readState(),
      this.readTraitsDocument(agentId),
    ]);
    const agentState = stateFile.agents[agentId] ?? {};
    const unread = await this.readDirectMessagesSince(
      agentId,
      agentState.readUpTo,
    );
    return {
      agentId,
      config: stateFile.config,
      traits: doc.traits,
      state: agentState,
      pendingDirectMessages: unread.totalUnreadCount,
    };
  }
}
