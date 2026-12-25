// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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

import { isAirgapPermittedUrl } from "@linger/service-kit/airgap";
import { serviceCredential, sha256Hex } from "@linger/service-kit/node";
import { z } from "zod";

import {
  SOUL_GROWTH_IPC,
  type SoulGrowthAgentRunState,
  type SoulGrowthConfigPatchInput,
  type SoulGrowthConfigState,
  type SoulGrowthDeleteTraitResponse,
  type SoulGrowthOutcome,
  type SoulGrowthRestoreReplacedResponse,
  type SoulGrowthRunNowResponse,
  type SoulGrowthStatusResponse,
  type SoulGrowthToggleLockResponse,
  type SoulGrowthTraitItem,
} from "../shared/soul-growth-lingerx.js";
import { isDesktopAirgapEnabled } from "./airgap-guard.js";
import type { DesktopAirgapHost } from "./desktop-ipc-airgap.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";
import type { ModuleContext } from "./modules.js";

const DEFAULT_ENABLED = true;
const DEFAULT_EVERY_DAYS = 3;
const MIN_EVERY_DAYS = 1;
const MAX_EVERY_DAYS = 60;
const MAX_TRAITS = 15;
const MAX_TRAIT_RUNES = 200;
const EVOLVED_TRAITS_HEADING = "## Evolved Traits";
const LOOPBACK_TIMEOUT_MS = 15_000;

const FORBIDDEN_AGENT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SAFE_TRAIT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const WINDOWS_RESERVED_PATTERN =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu;
const TRAIT_LINE_PATTERN =
  /^-\s+\[(\d{4}-\d{2}-\d{2})\]\s+(?:(\[LOCKED\])\s+)?(.+)$/iu;
const DISALLOWED_TRAIT_SYNTAX_PATTERN = /[#`<>]|\{|\}|\$\{|(?::\/\/)/u;
const TRAILING_DEDUP_PUNCTUATION_PATTERN =
  /[.!?,;:\u3002\uff01\uff1f\uff0c\uff1b\uff1a]+$/gu;

function hasControlOrBidiChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}
const VALID_OUTCOMES = new Set<SoulGrowthOutcome>([
  "added",
  "replaced",
  "unchanged",
  "skipped_airgap",
  "failed",
]);

function isSafeAgentId(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 128 &&
    value === value.trim() &&
    !FORBIDDEN_AGENT_KEYS.has(value) &&
    !value.includes("..") &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0") &&
    SAFE_AGENT_ID_PATTERN.test(value) &&
    !WINDOWS_RESERVED_PATTERN.test(value)
  );
}

const agentIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(isSafeAgentId, "Invalid agentId");

const traitIdSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      value === value.trim() &&
      !FORBIDDEN_AGENT_KEYS.has(value) &&
      !value.includes("..") &&
      SAFE_TRAIT_ID_PATTERN.test(value),
    "Invalid traitId",
  );

const updateConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    everyDays: z.number().finite().optional(),
  })
  .strict();

const traitMutationSchema = z
  .object({
    agentId: agentIdSchema,
    traitId: traitIdSchema,
  })
  .strict();

const agentOnlySchema = z
  .object({
    agentId: agentIdSchema,
  })
  .strict();

export function clampDesktopSoulGrowthEveryDays(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_EVERY_DAYS;
  }
  const rounded = Math.round(raw);
  return Math.min(MAX_EVERY_DAYS, Math.max(MIN_EVERY_DAYS, rounded));
}

function normalizeTraitForDedup(text: string): string {
  return text
    .trim()
    .replace(/[ \t]+/gu, " ")
    .toLowerCase()
    .replace(TRAILING_DEDUP_PUNCTUATION_PATTERN, "")
    .trim();
}

function sameTrait(left: string, right: string): boolean {
  const a = normalizeTraitForDedup(left);
  const b = normalizeTraitForDedup(right);
  return a.length > 0 && a === b;
}

function cleanTrait(raw: string): string | null {
  if (typeof raw !== "string") return null;
  if (hasControlOrBidiChar(raw)) {
    return null;
  }
  const candidate = raw
    .trim()
    .replace(/^[-*+]\s+/u, "")
    .trim()
    .replace(/^\[(\d{4}-\d{2}-\d{2})\]\s*/u, "")
    .trim()
    .replace(/^\[LOCKED\]\s*/iu, "")
    .trim()
    .replace(/[ \t]+/gu, " ")
    .trim();
  if (!candidate) return null;
  if (Array.from(candidate).length > MAX_TRAIT_RUNES) return null;
  if (
    DISALLOWED_TRAIT_SYNTAX_PATTERN.test(candidate) ||
    hasControlOrBidiChar(candidate)
  ) {
    return null;
  }
  return candidate;
}

function computeTraitId(date: string, text: string): string {
  return `tr_${sha256Hex(`${date}\0${normalizeTraitForDedup(text)}`).slice(0, 12)}`;
}

function assignUniqueIds(
  entries: readonly {
    readonly date: string;
    readonly text: string;
    readonly locked: boolean;
  }[],
): SoulGrowthTraitItem[] {
  const counts = new Map<string, number>();
  return entries.map((entry) => {
    const base = computeTraitId(entry.date, entry.text);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return {
      id: seen === 0 ? base : `${base}_${seen + 1}`,
      date: entry.date,
      text: entry.text,
      locked: entry.locked,
    };
  });
}

interface ParsedTraitsFile {
  readonly prefixBeforeSection: string;
  readonly headingLine: string | null;
  readonly traits: readonly SoulGrowthTraitItem[];
  readonly suffixAfterSection: string;
}

function splitLinesWithEndings(
  source: string,
): { readonly raw: string; readonly start: number }[] {
  const spans: { readonly raw: string; readonly start: number }[] = [];
  let index = 0;
  while (index < source.length) {
    const lf = source.indexOf("\n", index);
    const end = lf === -1 ? source.length : lf + 1;
    spans.push({ raw: source.slice(index, end), start: index });
    index = end;
  }
  return spans;
}

function parseTraitsFile(markdown: string): ParsedTraitsFile {
  if (!markdown) {
    return {
      prefixBeforeSection: "",
      headingLine: null,
      traits: [],
      suffixAfterSection: "",
    };
  }
  const lines = splitLinesWithEndings(markdown);
  let activeFence: {
    readonly char: "`" | "~";
    readonly length: number;
  } | null = null;
  let headingIndex = -1;
  let nextSectionIndex = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.raw.replace(/\r?\n$/u, "").trim();
    if (activeFence) {
      if (
        trimmed.length >= activeFence.length &&
        [...trimmed].every((ch) => ch === activeFence!.char)
      ) {
        activeFence = null;
      }
      continue;
    }
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/u.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (!(char === "`" && info.includes("`"))) {
        activeFence = { char, length: marker.length };
        continue;
      }
    }
    if (headingIndex === -1) {
      if (/^##\s+Evolved\s+Traits\s*#*$/iu.test(trimmed)) {
        headingIndex = i;
      }
      continue;
    }
    if (/^#{1,2}\s+/u.test(trimmed)) {
      nextSectionIndex = i;
      break;
    }
  }

  if (headingIndex === -1) {
    return {
      prefixBeforeSection: markdown,
      headingLine: null,
      traits: [],
      suffixAfterSection: "",
    };
  }

  const prefixBeforeSection = markdown.slice(0, lines[headingIndex]!.start);
  const headingLine = lines[headingIndex]!.raw.replace(/\r?\n$/u, "");
  const endIndex = nextSectionIndex === -1 ? lines.length : nextSectionIndex;
  const suffixAfterSection =
    nextSectionIndex === -1
      ? ""
      : markdown.slice(lines[nextSectionIndex]!.start);

  const rawEntries: {
    readonly date: string;
    readonly text: string;
    readonly locked: boolean;
  }[] = [];
  for (let i = headingIndex + 1; i < endIndex; i += 1) {
    const trimmed = lines[i]!.raw.replace(/\r?\n$/u, "").trim();
    if (!trimmed) continue;
    const match = TRAIT_LINE_PATTERN.exec(trimmed);
    if (!match) continue;
    const cleaned = cleanTrait(match[3]!);
    if (!cleaned) continue;
    rawEntries.push({
      date: match[1]!,
      text: cleaned,
      locked: Boolean(match[2]),
    });
  }

  return {
    prefixBeforeSection,
    headingLine,
    traits: assignUniqueIds(rawEntries),
    suffixAfterSection,
  };
}

function renderTraitsFile(doc: ParsedTraitsFile): string {
  const prefix = doc.prefixBeforeSection;
  const heading = doc.headingLine ?? EVOLVED_TRAITS_HEADING;
  const suffix = doc.suffixAfterSection;
  const bullets = doc.traits.map((entry) =>
    entry.locked
      ? `- [${entry.date}] [LOCKED] ${entry.text}`
      : `- [${entry.date}] ${entry.text}`,
  );
  if (bullets.length === 0 && doc.headingLine === null && !suffix) {
    return prefix;
  }
  let leadingGap = "";
  if (prefix.length > 0 && doc.headingLine === null) {
    if (prefix.endsWith("\n\n")) leadingGap = "";
    else if (prefix.endsWith("\n")) leadingGap = "\n";
    else leadingGap = "\n\n";
  }
  const body =
    bullets.length > 0
      ? `${heading}\n\n${bullets.join("\n")}\n`
      : `${heading}\n`;
  const trailingGap = suffix.length > 0 && !body.endsWith("\n\n") ? "\n" : "";
  return `${prefix}${leadingGap}${body}${trailingGap}${suffix}`;
}

interface StoredStateFile {
  readonly version: 1;
  readonly config: SoulGrowthConfigState;
  readonly agents: Readonly<Record<string, SoulGrowthAgentRunState>>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function optStr(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function parseAgentState(raw: unknown): SoulGrowthAgentRunState {
  if (!isPlainRecord(raw)) return {};
  const outcome =
    typeof raw.outcome === "string" &&
    VALID_OUTCOMES.has(raw.outcome as SoulGrowthOutcome)
      ? (raw.outcome as SoulGrowthOutcome)
      : undefined;
  const lastRunAt = optStr(raw.lastRunAt, 64);
  const trait = optStr(raw.trait, 220);
  const traitAt = optStr(raw.traitAt, 64);
  const replacedTrait = optStr(raw.replacedTrait, 220);
  const replacedAt = optStr(raw.replacedAt, 64);
  const error = optStr(raw.error, 300);
  const readUpTo = optStr(raw.readUpTo, 160);
  const lastUserMessageAt = optStr(raw.lastUserMessageAt, 64);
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

function parseStateFile(raw: string): StoredStateFile {
  const agents = Object.create(null) as Record<string, SoulGrowthAgentRunState>;
  const fallback: StoredStateFile = {
    version: 1,
    config: { enabled: DEFAULT_ENABLED, everyDays: DEFAULT_EVERY_DAYS },
    agents,
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!isPlainRecord(parsed)) return fallback;
  const rawConfig = isPlainRecord(parsed.config) ? parsed.config : {};
  const config: SoulGrowthConfigState = {
    enabled:
      typeof rawConfig.enabled === "boolean"
        ? rawConfig.enabled
        : DEFAULT_ENABLED,
    everyDays: clampDesktopSoulGrowthEveryDays(rawConfig.everyDays),
  };
  if (isPlainRecord(parsed.agents)) {
    for (const [key, value] of Object.entries(parsed.agents)) {
      if (!isSafeAgentId(key)) continue;
      agents[key] = parseAgentState(value);
    }
  }
  return { version: 1, config, agents };
}

function formatTodayUtc(nowMs: number): string {
  const date = new Date(nowMs);
  return `${String(date.getUTCFullYear()).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

export interface SoulGrowthNodeServicesEndpoint {
  readonly baseUrl: string;
  readonly token: string;
}

export interface DesktopSoulGrowthControllerOptions {
  /** Base sidecar directory (defaults to `<userData>/soul-growth`). */
  readonly storageDir: string;
  /** Optional loopback Node Services bridge resolver (single source of truth when running). */
  readonly resolveNodeServicesEndpoint?: () =>
    | SoulGrowthNodeServicesEndpoint
    | undefined;
  /** Optional airgap state check; defaults to Electron airgap guard. */
  readonly isAirgapEnabled?: () => boolean;
  /** Optional local-model readiness check for standalone airgap mode. */
  readonly hasReadyLocalModel?: () => boolean;
  /** Optional custom reflection runner for standalone tests / local hooks. */
  readonly runLocalReflection?: (
    agentId: string,
  ) => Promise<SoulGrowthRunNowResponse>;
  /** Optional fetch implementation for loopback Node Services calls. */
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

/**
 * Local Desktop Main controller for Soul Growth.
 *
 * When a local `node-services` instance is reachable on loopback with valid
 * `node-services-internal` auth, delegates to `/internal/v1/soul-growth/*` so
 * live scheduler state, message buffers, and `ModelCall` stay authoritative.
 * Otherwise operates directly on `<userData>/soul-growth/` with `0o700`/`0o600`
 * atomic file writes.
 */
export class DesktopSoulGrowthController {
  readonly #storageDir: string;
  readonly #resolveNodeServicesEndpoint?: () =>
    | SoulGrowthNodeServicesEndpoint
    | undefined;
  readonly #isAirgapEnabled: () => boolean;
  readonly #hasReadyLocalModel: () => boolean;
  readonly #runLocalReflection?: (
    agentId: string,
  ) => Promise<SoulGrowthRunNowResponse>;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(options: DesktopSoulGrowthControllerOptions) {
    this.#storageDir = path.resolve(options.storageDir);
    this.#resolveNodeServicesEndpoint = options.resolveNodeServicesEndpoint;
    this.#isAirgapEnabled = options.isAirgapEnabled ?? isDesktopAirgapEnabled;
    this.#hasReadyLocalModel = options.hasReadyLocalModel ?? (() => false);
    this.#runLocalReflection = options.runLocalReflection;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? Date.now;
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#writeQueue.then(task, task);
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #tryProxy<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    routePath: string,
    body?: unknown,
  ): Promise<T | undefined> {
    const endpoint = this.#resolveNodeServicesEndpoint?.();
    if (!endpoint) return undefined;
    const url = new URL(
      routePath,
      endpoint.baseUrl.endsWith("/")
        ? endpoint.baseUrl
        : `${endpoint.baseUrl}/`,
    ).toString();
    if (!isAirgapPermittedUrl(url)) {
      return undefined;
    }
    try {
      const response = await this.#fetch(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(LOOPBACK_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${endpoint.token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) return undefined;
      return (await response.json()) as T;
    } catch {
      return undefined;
    }
  }

  async #ensureDir(): Promise<string> {
    await mkdir(this.#storageDir, { recursive: true, mode: 0o700 });
    await chmod(this.#storageDir, 0o700).catch(() => undefined);
    return realpath(this.#storageDir);
  }

  async #readTextIfExists(filename: string): Promise<string | undefined> {
    const target = path.resolve(this.#storageDir, filename);
    const rel = path.relative(this.#storageDir, target);
    if (
      !rel ||
      rel.startsWith("..") ||
      path.isAbsolute(rel) ||
      rel.includes(path.sep)
    ) {
      throw new RangeError("Soul-growth path escaped storage root");
    }
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error("Refusing to read non-regular file in soul-growth dir");
      }
      return await readFile(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async #writeAtomic(filename: string, content: string): Promise<void> {
    const realRoot = await this.#ensureDir();
    const target = path.resolve(realRoot, filename);
    const rel = path.relative(realRoot, target);
    if (
      !rel ||
      rel.startsWith("..") ||
      path.isAbsolute(rel) ||
      rel.includes(path.sep)
    ) {
      throw new RangeError("Soul-growth path escaped storage root");
    }
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(
          "Refusing to write non-regular file in soul-growth dir",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    const tempPath = path.join(
      realRoot,
      `.${filename}.${process.pid}.${randomUUID()}.tmp`,
    );
    let renamed = false;
    try {
      await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
      await chmod(tempPath, 0o600).catch(() => undefined);
      await rename(tempPath, target);
      renamed = true;
    } finally {
      if (!renamed) {
        await unlink(tempPath).catch(() => undefined);
      }
    }
  }

  async #readLocalState(): Promise<StoredStateFile> {
    const raw = await this.#readTextIfExists("state.json");
    return raw === undefined ? parseStateFile("") : parseStateFile(raw);
  }

  async #readPendingMessageCount(
    agentId: string,
    readUpTo?: string,
  ): Promise<number> {
    const raw = await this.#readTextIfExists(`${agentId}.messages.json`);
    if (!raw) return 0;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return 0;
      if (!readUpTo) return parsed.length;
      const idx = parsed.findIndex(
        (entry) =>
          isPlainRecord(entry) &&
          typeof entry.id === "string" &&
          entry.id === readUpTo,
      );
      return idx === -1 ? parsed.length : Math.max(0, parsed.length - idx - 1);
    } catch {
      return 0;
    }
  }

  async #getLocalStatus(agentId: string): Promise<SoulGrowthStatusResponse> {
    const [stateFile, rawMd] = await Promise.all([
      this.#readLocalState(),
      this.#readTextIfExists(`${agentId}.md`),
    ]);
    const agentState = stateFile.agents[agentId] ?? {};
    const doc = parseTraitsFile(rawMd ?? "");
    const pendingDirectMessages = await this.#readPendingMessageCount(
      agentId,
      agentState.readUpTo,
    );
    return {
      agentId,
      config: stateFile.config,
      traits: doc.traits,
      state: agentState,
      pendingDirectMessages,
    };
  }

  async getStatus(rawAgentId: unknown): Promise<SoulGrowthStatusResponse> {
    const agentId = agentIdSchema.parse(rawAgentId);
    const proxied = await this.#tryProxy<SoulGrowthStatusResponse>(
      "GET",
      `/internal/v1/soul-growth/agents/${encodeURIComponent(agentId)}`,
    );
    if (proxied) return proxied;
    return this.#getLocalStatus(agentId);
  }

  async updateConfig(rawPatch: unknown): Promise<SoulGrowthConfigState> {
    const parsed = updateConfigSchema.parse(
      rejectForbiddenKeys(rawPatch),
    ) as SoulGrowthConfigPatchInput;
    const proxied = await this.#tryProxy<{
      readonly config: SoulGrowthConfigState;
    }>("PATCH", "/internal/v1/soul-growth/config", parsed);
    if (proxied?.config) return proxied.config;

    return this.#serialize(async () => {
      const current = await this.#readLocalState();
      const nextConfig: SoulGrowthConfigState = {
        enabled:
          typeof parsed.enabled === "boolean"
            ? parsed.enabled
            : current.config.enabled,
        everyDays:
          parsed.everyDays !== undefined
            ? clampDesktopSoulGrowthEveryDays(parsed.everyDays)
            : current.config.everyDays,
      };
      await this.#writeAtomic(
        "state.json",
        `${JSON.stringify({ version: 1, config: nextConfig, agents: current.agents }, null, 2)}\n`,
      );
      return nextConfig;
    });
  }

  async runNow(rawAgentId: unknown): Promise<SoulGrowthRunNowResponse> {
    const agentId = agentIdSchema.parse(rawAgentId);
    const proxied = await this.#tryProxy<SoulGrowthRunNowResponse>(
      "POST",
      `/internal/v1/soul-growth/agents/${encodeURIComponent(agentId)}/run`,
    );
    if (proxied) return proxied;

    if (this.#isAirgapEnabled() && !this.#hasReadyLocalModel()) {
      const nowIso = new Date(this.#now()).toISOString();
      await this.#serialize(async () => {
        const current = await this.#readLocalState();
        const nextAgents = Object.create(null) as Record<
          string,
          SoulGrowthAgentRunState
        >;
        for (const [key, value] of Object.entries(current.agents)) {
          nextAgents[key] = value;
        }
        nextAgents[agentId] = {
          ...(current.agents[agentId] ?? {}),
          lastRunAt: nowIso,
          outcome: "skipped_airgap",
        };
        await this.#writeAtomic(
          "state.json",
          `${JSON.stringify({ version: 1, config: current.config, agents: nextAgents }, null, 2)}\n`,
        );
      });
      return {
        outcome: "airgap_no_local_model",
        status: await this.#getLocalStatus(agentId),
      };
    }

    if (this.#runLocalReflection) {
      return this.#runLocalReflection(agentId);
    }

    const status = await this.#getLocalStatus(agentId);
    if (status.pendingDirectMessages < 12) {
      return {
        outcome: "insufficient_messages",
        status,
      };
    }

    return {
      outcome: "failed",
      error: "Background reflection service is not connected",
      status,
    };
  }

  async deleteTrait(rawInput: unknown): Promise<SoulGrowthDeleteTraitResponse> {
    const { agentId, traitId } = traitMutationSchema.parse(
      rejectForbiddenKeys(rawInput),
    );
    const proxied = await this.#tryProxy<SoulGrowthDeleteTraitResponse>(
      "DELETE",
      `/internal/v1/soul-growth/agents/${encodeURIComponent(agentId)}/traits/${encodeURIComponent(traitId)}`,
    );
    if (proxied) return proxied;

    const removed = await this.#serialize(async () => {
      const doc = parseTraitsFile(
        (await this.#readTextIfExists(`${agentId}.md`)) ?? "",
      );
      const index = doc.traits.findIndex((entry) => entry.id === traitId);
      if (index === -1) return false;
      const nextTraits = doc.traits.slice();
      nextTraits.splice(index, 1);
      await this.#writeAtomic(
        `${agentId}.md`,
        renderTraitsFile({
          ...doc,
          headingLine: doc.headingLine ?? EVOLVED_TRAITS_HEADING,
          traits: assignUniqueIds(nextTraits),
        }),
      );
      return true;
    });
    return {
      removed,
      status: await this.#getLocalStatus(agentId),
    };
  }

  async toggleLockTrait(
    rawInput: unknown,
  ): Promise<SoulGrowthToggleLockResponse> {
    const { agentId, traitId } = traitMutationSchema.parse(
      rejectForbiddenKeys(rawInput),
    );
    const proxied = await this.#tryProxy<SoulGrowthToggleLockResponse>(
      "POST",
      `/internal/v1/soul-growth/agents/${encodeURIComponent(agentId)}/traits/${encodeURIComponent(traitId)}/lock`,
    );
    if (proxied) return proxied;

    const locked = await this.#serialize(async () => {
      const doc = parseTraitsFile(
        (await this.#readTextIfExists(`${agentId}.md`)) ?? "",
      );
      const index = doc.traits.findIndex((entry) => entry.id === traitId);
      if (index === -1) return undefined;
      const nextTraits = doc.traits.slice();
      const target = nextTraits[index]!;
      const nextLocked = !target.locked;
      nextTraits[index] = { ...target, locked: nextLocked };
      await this.#writeAtomic(
        `${agentId}.md`,
        renderTraitsFile({
          ...doc,
          headingLine: doc.headingLine ?? EVOLVED_TRAITS_HEADING,
          traits: assignUniqueIds(nextTraits),
        }),
      );
      return nextLocked;
    });
    return {
      ...(locked !== undefined ? { locked } : {}),
      status: await this.#getLocalStatus(agentId),
    };
  }

  async restoreReplacedTrait(
    rawInput: unknown,
  ): Promise<SoulGrowthRestoreReplacedResponse> {
    const { agentId } = agentOnlySchema.parse(rejectForbiddenKeys(rawInput));
    const proxied = await this.#tryProxy<SoulGrowthRestoreReplacedResponse>(
      "POST",
      `/internal/v1/soul-growth/agents/${encodeURIComponent(agentId)}/restore-replaced`,
    );
    if (proxied) return proxied;

    const outcome = await this.#serialize(async () => {
      const stateFile = await this.#readLocalState();
      const agentState = stateFile.agents[agentId];
      if (!agentState?.replacedTrait) {
        return { restored: false, reason: "nothing_to_restore" as const };
      }
      const cleaned = cleanTrait(agentState.replacedTrait);
      if (!cleaned) {
        return { restored: false, reason: "unchanged" as const };
      }
      const doc = parseTraitsFile(
        (await this.#readTextIfExists(`${agentId}.md`)) ?? "",
      );
      if (doc.traits.some((entry) => sameTrait(entry.text, cleaned))) {
        return { restored: false, reason: "unchanged" as const };
      }
      const restoreDate =
        agentState.replacedAt &&
        /^\d{4}-\d{2}-\d{2}/u.test(agentState.replacedAt)
          ? agentState.replacedAt.slice(0, 10)
          : formatTodayUtc(this.#now());
      const nextTraits = doc.traits.slice();
      const replaceIdx = agentState.trait
        ? nextTraits.findIndex(
            (entry) =>
              !entry.locked && sameTrait(entry.text, agentState.trait!),
          )
        : -1;
      const restoredItem: SoulGrowthTraitItem = {
        id: computeTraitId(restoreDate, cleaned),
        date: restoreDate,
        text: cleaned,
        locked: false,
      };
      if (replaceIdx !== -1) {
        nextTraits[replaceIdx] = restoredItem;
      } else {
        if (nextTraits.length >= MAX_TRAITS) {
          const oldestUnlocked = nextTraits.findIndex((entry) => !entry.locked);
          if (oldestUnlocked === -1) {
            return { restored: false, reason: "all_locked" as const };
          }
          nextTraits.splice(oldestUnlocked, 1);
        }
        nextTraits.push(restoredItem);
      }

      await this.#writeAtomic(
        `${agentId}.md`,
        renderTraitsFile({
          ...doc,
          headingLine: doc.headingLine ?? EVOLVED_TRAITS_HEADING,
          traits: assignUniqueIds(nextTraits),
        }),
      );

      const nextAgents = Object.create(null) as Record<
        string,
        SoulGrowthAgentRunState
      >;
      for (const [key, value] of Object.entries(stateFile.agents)) {
        nextAgents[key] = value;
      }
      const updated: Record<string, unknown> = {
        ...agentState,
        trait: cleaned,
        traitAt: restoreDate,
      };
      delete updated.replacedTrait;
      delete updated.replacedAt;
      nextAgents[agentId] = parseAgentState(updated);
      await this.#writeAtomic(
        "state.json",
        `${JSON.stringify({ version: 1, config: stateFile.config, agents: nextAgents }, null, 2)}\n`,
      );
      return { restored: true as const };
    });

    return {
      restored: outcome.restored,
      ...("reason" in outcome && outcome.reason
        ? { reason: outcome.reason }
        : {}),
      status: await this.#getLocalStatus(agentId),
    };
  }
}

function resolveLoopbackNodeServicesEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): SoulGrowthNodeServicesEndpoint | undefined {
  const homeDir = env.LINGER_HOME?.trim();
  const explicitAddress = env.NODE_SERVICES_HTTP_ADDRESS?.trim();
  let baseUrl: string | undefined;
  if (explicitAddress) {
    baseUrl = explicitAddress.startsWith("http")
      ? explicitAddress
      : `http://${explicitAddress}`;
  } else if (homeDir) {
    try {
      const instanceRaw = readFileSync(
        path.join(homeDir, "instances", "local", "instance.json"),
        "utf8",
      );
      const parsed = JSON.parse(instanceRaw) as {
        readonly source?: {
          readonly ports?: { readonly nodeServices?: unknown };
        };
      };
      const port = parsed?.source?.ports?.nodeServices;
      if (typeof port === "number" && Number.isInteger(port) && port > 0) {
        baseUrl = `http://127.0.0.1:${String(port)}`;
      }
    } catch {
      // No local instance metadata available; operate directly on local sidecar files.
    }
  }
  if (!baseUrl || !isAirgapPermittedUrl(baseUrl)) {
    return undefined;
  }
  let token = serviceCredential("node-services-internal", env);
  if (!token && homeDir) {
    const candidates = [
      path.join(homeDir, "instances", "local", "secrets.env"),
      path.join(homeDir, "secrets.env"),
    ];
    for (const file of candidates) {
      try {
        const raw = readFileSync(file, "utf8");
        const match = /^\s*LINGER_SECRET_SEED\s*=\s*(.+?)\s*$/m.exec(raw);
        if (!match?.[1]) continue;
        const seed = match[1].trim().replace(/^['"]|['"]$/gu, "");
        const derived = serviceCredential("node-services-internal", {
          LINGER_SECRET_SEED: seed,
        });
        if (derived) {
          token = derived;
          break;
        }
      } catch {
        // Ignore unreadable secret candidate.
      }
    }
  }
  if (!token) return undefined;
  return { baseUrl, token };
}

export function registerSoulGrowthIpc(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  getUserDataDir: () => string,
  ctx?: ModuleContext,
  overrideController?: DesktopSoulGrowthController,
): () => void {
  let lazyController: DesktopSoulGrowthController | undefined =
    overrideController;
  const getController = (): DesktopSoulGrowthController => {
    if (!lazyController) {
      const envDir = process.env.LINGER_SOUL_GROWTH_DIR?.trim();
      const storageDir = envDir
        ? path.resolve(envDir)
        : path.join(getUserDataDir(), "soul-growth");
      lazyController = new DesktopSoulGrowthController({
        storageDir,
        resolveNodeServicesEndpoint: () =>
          resolveLoopbackNodeServicesEndpoint(),
        isAirgapEnabled: () => {
          if (isDesktopAirgapEnabled()) return true;
          if (!ctx) return false;
          try {
            return ctx.get<DesktopAirgapHost>("AirgapController").getState()
              .enabled;
          } catch {
            return false;
          }
        },
      });
    }
    return lazyController;
  };

  handleMainFrame(SOUL_GROWTH_IPC.getStatus, (agentId) =>
    getController().getStatus(agentId),
  );
  handleMainFrame(SOUL_GROWTH_IPC.updateConfig, (patch) =>
    getController().updateConfig(patch),
  );
  handleMainFrame(SOUL_GROWTH_IPC.runNow, (agentId) =>
    getController().runNow(agentId),
  );
  handleMainFrame(SOUL_GROWTH_IPC.deleteTrait, (input) =>
    getController().deleteTrait(input),
  );
  handleMainFrame(SOUL_GROWTH_IPC.toggleLockTrait, (input) =>
    getController().toggleLockTrait(input),
  );
  handleMainFrame(SOUL_GROWTH_IPC.restoreReplacedTrait, (input) =>
    getController().restoreReplacedTrait(input),
  );

  return () => {};
}
