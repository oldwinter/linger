// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";

import { sha256Hex } from "@linger/service-kit/node";

import type { PinnedParentDir } from "../../../confined-file-io.js";
import { redactSensitiveText } from "../../../sensitive-text.js";
import {
  formatBigIntStatSignature,
  hasConfinedRegularFileSync,
  isSafeSoulGrowthFilename,
  pinConfinedChildDirSync,
  quarantineCorruptRegistrySync,
  readConfinedTenantTextIfExists,
  readConfinedTenantTextIfExistsSync,
  resolveExistingTenantDirSync,
  resolveExistingTenantsDir,
  resolveExistingTenantsDirSync,
  SoulGrowthSymlinkError,
  statRegularFileSignatureSync,
  TENANTS_DIRNAME,
  writeConfinedTenantFileAtomic,
  writeConfinedTenantFileAtomicSync,
  writeConfinedTenantFileWithPreRenameCheck,
} from "./store-fs.js";
import {
  applyTraitUpdate,
  assertValidSoulGrowthAgentId,
  assertValidSoulGrowthTenantId,
  deleteTraitById,
  formatUtcDate,
  isValidSoulGrowthAgentId,
  isValidSoulGrowthTenantId,
  parseTraitsMarkdown,
  renderTraitsMarkdown,
  restoreReplacedTraitInDoc,
  toggleLockTraitById,
  type ApplyTraitUpdateInput,
  type ApplyTraitUpdateResult,
  type EvolvedTraitEntry,
  type ParsedTraitsDocument,
} from "./traits-md.js";

export { SoulGrowthSymlinkError } from "./store-fs.js";

export const DEFAULT_SOUL_GROWTH_ENABLED = true;
export const DEFAULT_SOUL_GROWTH_EVERY_DAYS = 3;
export const MIN_SOUL_GROWTH_EVERY_DAYS = 1;
export const MAX_SOUL_GROWTH_EVERY_DAYS = 60;
export const MAX_STORED_DIRECT_MESSAGES = 400;
export const MAX_DIRECT_MESSAGE_CHARS = 500;
export const MAX_CONVERSATION_TOTAL_CHARS = 24_000;
export const MAX_PERSISTED_AGENT_INSTRUCTIONS_RUNES = 50_000;

const REGISTRY_FILENAME = "registry.json";
const MAX_RENAME_RACE_RETRIES = 3;
const OWNERSHIP_CACHE_TTL_MS = 5_000;
const MAX_OWNERSHIP_SCAN_TENANTS = 256;
const EMPTY_OWNED_AGENTS: ReadonlySet<string> = new Set();

interface CachedTenantOwnership {
  readonly cachedAtMs: number;
  readonly signature: string;
  readonly ownedAgents: ReadonlySet<string>;
}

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

export interface SoulGrowthPersistedAgentRegistration {
  readonly rawAgentId?: string;
  readonly agentName?: string;
  readonly agentInstructions?: string;
  readonly agentType?: "anotherme" | "general";
  readonly ownerActorId?: string;
  readonly computerId?: string;
  readonly localModel?: string;
  readonly registeredAt: string;
}

export interface SoulGrowthRegistryFile {
  readonly version: 1;
  readonly tenantId?: string;
  readonly agents: Readonly<
    Record<string, SoulGrowthPersistedAgentRegistration>
  >;
}

export interface ParsedSoulGrowthRegistryResult {
  readonly status: "missing" | "valid" | "corrupt";
  readonly valid: boolean;
  readonly file: SoulGrowthRegistryFile;
}

export interface UpsertRegisteredAgentOptions {
  readonly onCorruptQuarantined?: (backupFilename: string) => void;
}

export interface SoulGrowthDirectMessage {
  readonly id: string;
  readonly text: string;
  readonly at: string;
}

export interface SoulGrowthStatusSnapshot {
  readonly tenantId: string;
  readonly agentId: string;
  readonly config: SoulGrowthConfig;
  readonly traits: readonly EvolvedTraitEntry[];
  readonly state: SoulGrowthAgentState;
  readonly pendingDirectMessages: number;
}

export interface SoulGrowthAgentScope {
  readonly tenantId: string;
  readonly agentId: string;
}

export interface SoulGrowthStoreOptions {
  /**
   * Optional test hook invoked immediately after staging the temporary file
   * and immediately before pre-rename re-verification + atomic `rename`.
   */
  readonly beforeAtomicRenameForTest?: (targetPath: string) => Promise<void>;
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

function sanitizePersistedAgentInstructions(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const withoutNull = value.includes("\0") ? value.replaceAll("\0", "") : value;
  return truncateRunes(withoutNull, MAX_PERSISTED_AGENT_INSTRUCTIONS_RUNES);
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

function emptyStateFile(): SoulGrowthStateFile {
  return {
    version: 1,
    config: {
      enabled: DEFAULT_SOUL_GROWTH_ENABLED,
      everyDays: DEFAULT_SOUL_GROWTH_EVERY_DAYS,
    },
    agents: Object.create(null) as Record<string, SoulGrowthAgentState>,
  };
}

function emptyRegistryFile(): SoulGrowthRegistryFile {
  return {
    version: 1,
    agents: Object.create(null) as Record<
      string,
      SoulGrowthPersistedAgentRegistration
    >,
  };
}

function parseStateFileWithValidity(rawText: string): {
  readonly valid: boolean;
  readonly file: SoulGrowthStateFile;
} {
  const fallback = emptyStateFile();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { valid: false, file: fallback };
  }
  if (!isPlainRecord(parsed)) return { valid: false, file: fallback };
  const hasRecognizedShape =
    parsed.version === 1 ||
    isPlainRecord(parsed.config) ||
    isPlainRecord(parsed.agents);
  if (!hasRecognizedShape) {
    return { valid: false, file: fallback };
  }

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
  return { valid: true, file: { version: 1, config, agents } };
}

function parseStateFile(rawText: string): SoulGrowthStateFile {
  return parseStateFileWithValidity(rawText).file;
}

function sanitizePersistedAgentRegistration(
  raw: unknown,
): SoulGrowthPersistedAgentRegistration | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const registeredAt = sanitizeOptionalString(raw.registeredAt, 64);
  if (!registeredAt) return undefined;
  const rawAgentId =
    typeof raw.rawAgentId === "string" &&
    isValidSoulGrowthAgentId(raw.rawAgentId)
      ? raw.rawAgentId
      : undefined;
  const agentName = sanitizeOptionalString(raw.agentName, 160);
  const agentInstructions = sanitizePersistedAgentInstructions(
    raw.agentInstructions,
  );
  const agentType =
    raw.agentType === "anotherme" || raw.agentType === "general"
      ? raw.agentType
      : undefined;
  const ownerActorId = sanitizeOptionalString(raw.ownerActorId, 160);
  const computerId = sanitizeOptionalString(raw.computerId, 160);
  const localModel = sanitizeOptionalString(raw.localModel, 200);
  return {
    ...(rawAgentId ? { rawAgentId } : {}),
    ...(agentName ? { agentName } : {}),
    ...(agentInstructions !== undefined ? { agentInstructions } : {}),
    ...(agentType ? { agentType } : {}),
    ...(ownerActorId ? { ownerActorId } : {}),
    ...(computerId ? { computerId } : {}),
    ...(localModel ? { localModel } : {}),
    registeredAt,
  };
}

function parseRegistryFile(
  rawText: string,
  expectedTenantId?: string,
): ParsedSoulGrowthRegistryResult {
  const fallback = emptyRegistryFile();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: "corrupt", valid: false, file: fallback };
  }
  if (
    !isPlainRecord(parsed) ||
    parsed.version !== 1 ||
    !isPlainRecord(parsed.agents)
  ) {
    return { status: "corrupt", valid: false, file: fallback };
  }
  if (parsed.tenantId !== undefined) {
    if (
      typeof parsed.tenantId !== "string" ||
      !isValidSoulGrowthTenantId(parsed.tenantId) ||
      (expectedTenantId !== undefined && parsed.tenantId !== expectedTenantId)
    ) {
      return { status: "corrupt", valid: false, file: fallback };
    }
  }

  const agents = Object.create(null) as Record<
    string,
    SoulGrowthPersistedAgentRegistration
  >;
  for (const [key, value] of Object.entries(parsed.agents)) {
    if (!isValidSoulGrowthAgentId(key)) continue;
    const entry = sanitizePersistedAgentRegistration(value);
    if (!entry) continue;
    agents[key] = entry;
  }
  return {
    status: "valid",
    valid: true,
    file: {
      version: 1,
      ...(typeof parsed.tenantId === "string"
        ? { tenantId: parsed.tenantId }
        : {}),
      agents,
    },
  };
}

function isValidMessagesFile(rawText: string): boolean {
  try {
    return Array.isArray(JSON.parse(rawText));
  } catch {
    return false;
  }
}

function samePersistedRegistrationMetadata(
  left: SoulGrowthPersistedAgentRegistration,
  right: SoulGrowthPersistedAgentRegistration,
): boolean {
  return (
    left.rawAgentId === right.rawAgentId &&
    left.agentName === right.agentName &&
    left.agentInstructions === right.agentInstructions &&
    left.agentType === right.agentType &&
    left.ownerActorId === right.ownerActorId &&
    left.computerId === right.computerId &&
    left.localModel === right.localModel
  );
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
 * Local independent tenant-scoped sidecar store:
 * `<rootDir>/tenants/<tenantId>/state.json`,
 * `<rootDir>/tenants/<tenantId>/<agentId>.md`, and
 * `<rootDir>/tenants/<tenantId>/<agentId>.messages.json`.
 *
 * Enforces `0o700` directory mode, `0o600` file mode via descriptor `fchmod`,
 * atomic temp-file renames, full ancestor symlink rejection above `rootDir`,
 * `O_NOFOLLOW | O_NONBLOCK` reads/writes, `nlink === 1n` single-link checks,
 * Linux `/proc/self/fd` dentry verification, bounded file sizes, pre-rename
 * race verification, and serialized mutations.
 */
export class SoulGrowthStore {
  readonly #rootDir: string;
  readonly #beforeAtomicRenameForTest?: (targetPath: string) => Promise<void>;
  #writeQueue: Promise<void> = Promise.resolve();
  readonly #ownershipCache = new Map<string, CachedTenantOwnership>();

  constructor(rootDir: string, options: SoulGrowthStoreOptions = {}) {
    if (!rootDir || !rootDir.trim()) {
      throw new TypeError("SoulGrowthStore requires a non-empty rootDir");
    }
    this.#rootDir = path.resolve(rootDir);
    this.#beforeAtomicRenameForTest = options.beforeAtomicRenameForTest;
  }

  #invalidateOwnershipCache(): void {
    this.#ownershipCache.clear();
  }

  get rootDir(): string {
    return this.#rootDir;
  }

  tenantDir(rawTenantId: string): string {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    return path.join(this.#rootDir, TENANTS_DIRNAME, tenantId);
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#writeQueue.then(task, task);
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #writeAtomicFileSync(
    rawTenantId: string,
    filename: string,
    content: string,
  ): void {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    writeConfinedTenantFileAtomicSync(
      this.#rootDir,
      tenantId,
      filename,
      content,
    );
    this.#invalidateOwnershipCache();
  }

  async #readTextIfExists(
    rawTenantId: string,
    filename: string,
  ): Promise<string | undefined> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    return readConfinedTenantTextIfExists(this.#rootDir, tenantId, filename);
  }

  /**
   * Synchronous confined file reader for `prepareInput` cache hydration.
   * Rejects symlink ancestors above `rootDir`, symlinks, hardlinks
   * (`nlink > 1n`), FIFOs, and oversized files via `confined-file-io`.
   */
  readTextIfExistsSync(
    rawTenantId: string,
    filename: string,
  ): string | undefined {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    return readConfinedTenantTextIfExistsSync(
      this.#rootDir,
      tenantId,
      filename,
    );
  }

  async #writeAtomicFile(
    rawTenantId: string,
    filename: string,
    content: string,
  ): Promise<void> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    await writeConfinedTenantFileAtomic(
      this.#rootDir,
      tenantId,
      filename,
      content,
    );
    this.#invalidateOwnershipCache();
  }

  async readState(rawTenantId: string): Promise<SoulGrowthStateFile> {
    const raw = await this.#readTextIfExists(rawTenantId, "state.json");
    return raw === undefined ? parseStateFile("") : parseStateFile(raw);
  }

  readStateSync(rawTenantId: string): SoulGrowthStateFile {
    const raw = this.readTextIfExistsSync(rawTenantId, "state.json");
    return raw === undefined ? parseStateFile("") : parseStateFile(raw);
  }

  readRegistrySync(rawTenantId: string): ParsedSoulGrowthRegistryResult {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const raw = this.readTextIfExistsSync(tenantId, REGISTRY_FILENAME);
    if (raw === undefined) {
      return { status: "missing", valid: false, file: emptyRegistryFile() };
    }
    return parseRegistryFile(raw, tenantId);
  }

  hasRegistryFileSync(rawTenantId: string): boolean {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const pinnedTenant = resolveExistingTenantDirSync(this.#rootDir, tenantId);
    if (!pinnedTenant) return false;
    return hasConfinedRegularFileSync(pinnedTenant, REGISTRY_FILENAME);
  }

  readPersistedAgentSync(
    rawTenantId: string,
    rawAgentId: string,
  ): SoulGrowthPersistedAgentRegistration | undefined {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const registry = this.readRegistrySync(tenantId);
    if (!registry.valid) return undefined;
    if (!Object.prototype.hasOwnProperty.call(registry.file.agents, agentId)) {
      return undefined;
    }
    return registry.file.agents[agentId];
  }

  /**
   * Atomically persists one registered agent's ownership, guardrail
   * instructions, and routing metadata into `<tenantId>/registry.json`.
   * Returns `false` without touching disk when an identical record is already
   * persisted. If an existing `registry.json` is corrupted, atomically
   * quarantines it to `registry.json.corrupt-<ts>-<id>` instead of silently
   * discarding its contents.
   */
  upsertRegisteredAgentSync(
    rawTenantId: string,
    rawAgentId: string,
    metadata: Omit<SoulGrowthPersistedAgentRegistration, "registeredAt">,
    nowIso: string = new Date().toISOString(),
    options?: UpsertRegisteredAgentOptions,
  ): boolean {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const current = this.readRegistrySync(tenantId);
    const existing = current.valid ? current.file.agents[agentId] : undefined;

    const mergedRaw: Record<string, unknown> = {
      ...(existing ?? {}),
      ...(metadata.rawAgentId !== undefined
        ? { rawAgentId: metadata.rawAgentId }
        : {}),
      ...(metadata.agentName !== undefined
        ? { agentName: metadata.agentName }
        : {}),
      ...(metadata.agentInstructions !== undefined
        ? { agentInstructions: metadata.agentInstructions }
        : {}),
      ...(metadata.agentType !== undefined
        ? { agentType: metadata.agentType }
        : {}),
      ...(metadata.ownerActorId !== undefined
        ? { ownerActorId: metadata.ownerActorId }
        : {}),
      ...(metadata.computerId !== undefined
        ? { computerId: metadata.computerId }
        : {}),
      ...(metadata.localModel !== undefined
        ? { localModel: metadata.localModel }
        : {}),
      registeredAt: existing?.registeredAt ?? nowIso,
    };
    const nextEntry = sanitizePersistedAgentRegistration(mergedRaw);
    if (!nextEntry) return false;

    if (
      existing &&
      samePersistedRegistrationMetadata(existing, nextEntry) &&
      current.valid &&
      current.file.tenantId === tenantId
    ) {
      return false;
    }

    if (current.status === "corrupt") {
      const backupName = `${REGISTRY_FILENAME}.corrupt-${String(Date.now())}-${randomUUID().slice(0, 8)}`;
      if (
        quarantineCorruptRegistrySync(
          this.#rootDir,
          tenantId,
          REGISTRY_FILENAME,
          backupName,
        )
      ) {
        this.#invalidateOwnershipCache();
        options?.onCorruptQuarantined?.(backupName);
      }
    }

    const nextAgents = Object.create(null) as Record<
      string,
      SoulGrowthPersistedAgentRegistration
    >;
    if (current.valid) {
      for (const [key, value] of Object.entries(current.file.agents)) {
        nextAgents[key] = value;
      }
    }
    nextAgents[agentId] = nextEntry;

    const nextFile: SoulGrowthRegistryFile = {
      version: 1,
      tenantId,
      agents: nextAgents,
    };
    this.#writeAtomicFileSync(
      tenantId,
      REGISTRY_FILENAME,
      `${JSON.stringify(nextFile, null, 2)}\n`,
    );
    return true;
  }

  /**
   * Returns true when `tenantId` has valid persisted non-symlink soul-growth
   * state on disk. Corrupted JSON files fail closed (return false), and stray
   * invalid filenames (e.g. `foo..md`) are safely skipped without breaking
   * valid siblings.
   */
  hasPersistedTenantSync(rawTenantId: string): boolean {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const pinnedTenant = resolveExistingTenantDirSync(this.#rootDir, tenantId);
    if (!pinnedTenant) return false;

    const registry = this.readRegistrySync(tenantId);
    if (registry.valid && Object.keys(registry.file.agents).length > 0) {
      return true;
    }

    const rawState = this.readTextIfExistsSync(tenantId, "state.json");
    if (rawState !== undefined && parseStateFileWithValidity(rawState).valid) {
      return true;
    }

    const entries = readdirSync(pinnedTenant.canonicalPath, {
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!entry.name.endsWith(".md")) continue;
      if (!isSafeSoulGrowthFilename(entry.name)) continue;
      const base = entry.name.slice(0, -3);
      if (!isValidSoulGrowthAgentId(base)) continue;
      // Confirm regular single-link non-symlink target before authorizing tenant scope.
      try {
        if (this.readTextIfExistsSync(tenantId, entry.name) !== undefined) {
          return true;
        }
      } catch (error) {
        if (error instanceof SoulGrowthSymlinkError) throw error;
      }
    }
    return false;
  }

  /**
   * Returns true when `(tenantId, agentId)` has a valid persisted ownership
   * record or non-symlink sidecar file on disk under `tenants/<tenantId>/`.
   */
  hasPersistedAgentSync(rawTenantId: string, rawAgentId: string): boolean {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const pinnedTenant = resolveExistingTenantDirSync(this.#rootDir, tenantId);
    if (!pinnedTenant) return false;

    const registry = this.readRegistrySync(tenantId);
    if (
      registry.valid &&
      Object.prototype.hasOwnProperty.call(registry.file.agents, agentId)
    ) {
      return true;
    }

    const rawState = this.readTextIfExistsSync(tenantId, "state.json");
    if (rawState !== undefined) {
      const parsedState = parseStateFileWithValidity(rawState);
      if (
        parsedState.valid &&
        Object.prototype.hasOwnProperty.call(parsedState.file.agents, agentId)
      ) {
        return true;
      }
    }

    if (this.readTextIfExistsSync(tenantId, `${agentId}.md`) !== undefined) {
      return true;
    }

    const rawMessages = this.readTextIfExistsSync(
      tenantId,
      `${agentId}.messages.json`,
    );
    if (rawMessages !== undefined && isValidMessagesFile(rawMessages)) {
      return true;
    }

    return false;
  }

  #inspectTenantOwnershipMetadataSync(
    pinnedTenants: PinnedParentDir,
    otherTenantId: string,
  ):
    | {
        readonly signature: string;
        readonly childEntries: readonly Dirent[];
      }
    | undefined {
    const pinnedTenant = pinConfinedChildDirSync(
      pinnedTenants,
      otherTenantId,
      "Soul-growth tenant",
    );
    if (!pinnedTenant) {
      return undefined;
    }
    const dirInfo = lstatSync(pinnedTenant.canonicalPath, { bigint: true });
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return undefined;
    }

    const childEntries = readdirSync(pinnedTenant.canonicalPath, {
      withFileTypes: true,
    });
    let hasRegistry = false;
    let hasState = false;
    const mdNames: string[] = [];
    const messageFilenames: string[] = [];

    for (const child of childEntries) {
      if (child.isSymbolicLink() || !child.isFile()) continue;
      if (!isSafeSoulGrowthFilename(child.name)) continue;
      if (child.name === REGISTRY_FILENAME) {
        hasRegistry = true;
      } else if (child.name === "state.json") {
        hasState = true;
      } else if (child.name.endsWith(".md")) {
        const base = child.name.slice(0, -3);
        if (isValidSoulGrowthAgentId(base)) {
          mdNames.push(child.name);
        }
      } else if (child.name.endsWith(".messages.json")) {
        const base = child.name.slice(0, -".messages.json".length);
        if (isValidSoulGrowthAgentId(base)) {
          messageFilenames.push(child.name);
        }
      }
    }

    mdNames.sort();
    messageFilenames.sort();

    const registrySig = hasRegistry
      ? statRegularFileSignatureSync(pinnedTenant, REGISTRY_FILENAME)
      : "missing";
    const stateSig = hasState
      ? statRegularFileSignatureSync(pinnedTenant, "state.json")
      : "missing";
    const messageSigs = messageFilenames.map(
      (name) => `${name}=${statRegularFileSignatureSync(pinnedTenant, name)}`,
    );

    const signature = [
      formatBigIntStatSignature(dirInfo),
      registrySig,
      stateSig,
      mdNames.join(","),
      messageSigs.join(","),
    ].join("|");

    return { signature, childEntries };
  }

  #getTenantOwnedAgentsSync(
    pinnedTenants: PinnedParentDir,
    otherTenantId: string,
    nowMs: number,
  ): ReadonlySet<string> {
    try {
      const metadata = this.#inspectTenantOwnershipMetadataSync(
        pinnedTenants,
        otherTenantId,
      );
      if (!metadata) {
        this.#ownershipCache.delete(otherTenantId);
        return EMPTY_OWNED_AGENTS;
      }

      const cached = this.#ownershipCache.get(otherTenantId);
      if (
        cached &&
        cached.signature === metadata.signature &&
        nowMs - cached.cachedAtMs < OWNERSHIP_CACHE_TTL_MS
      ) {
        return cached.ownedAgents;
      }

      const ownedAgents = new Set<string>();
      const registry = this.readRegistrySync(otherTenantId);
      if (registry.valid) {
        for (const [otherAgentId, meta] of Object.entries(
          registry.file.agents,
        )) {
          ownedAgents.add(otherAgentId);
          if (meta.rawAgentId) {
            ownedAgents.add(meta.rawAgentId);
          }
        }
      }

      const rawState = this.readTextIfExistsSync(otherTenantId, "state.json");
      if (rawState !== undefined) {
        const parsedState = parseStateFileWithValidity(rawState);
        if (parsedState.valid) {
          for (const stateAgentId of Object.keys(parsedState.file.agents)) {
            ownedAgents.add(stateAgentId);
          }
        }
      }

      for (const child of metadata.childEntries) {
        if (child.isSymbolicLink() || !child.isFile()) continue;
        if (!isSafeSoulGrowthFilename(child.name)) continue;
        if (child.name.endsWith(".md")) {
          const base = child.name.slice(0, -3);
          if (
            isValidSoulGrowthAgentId(base) &&
            this.readTextIfExistsSync(otherTenantId, child.name) !== undefined
          ) {
            ownedAgents.add(base);
          }
        } else if (child.name.endsWith(".messages.json")) {
          const base = child.name.slice(0, -".messages.json".length);
          if (isValidSoulGrowthAgentId(base)) {
            const rawMessages = this.readTextIfExistsSync(
              otherTenantId,
              child.name,
            );
            if (rawMessages !== undefined && isValidMessagesFile(rawMessages)) {
              ownedAgents.add(base);
            }
          }
        }
      }

      this.#ownershipCache.set(otherTenantId, {
        cachedAtMs: nowMs,
        signature: metadata.signature,
        ownedAgents,
      });
      return ownedAgents;
    } catch {
      // Ignore corrupted or symlinked sibling tenant entries.
      this.#ownershipCache.delete(otherTenantId);
      return EMPTY_OWNED_AGENTS;
    }
  }

  /**
   * Checks whether `agentId` (or any persisted `rawAgentId`) is already owned
   * by a different valid tenant on disk so cross-tenant requests fail closed
   * with 403 instead of silently leaking or claiming ownership. Uses a bounded
   * per-tenant ownership cache keyed by directory and file metadata signatures
   * (inode, size, and nanosecond timestamps) so cross-instance writes under an
   * existing tenant directory invalidate immediately without re-parsing
   * unchanged tenants on repeated unauthorized requests.
   */
  isAgentOwnedByOtherTenantSync(
    rawTenantId: string,
    rawAgentId: string,
  ): boolean {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);

    const pinnedTenants = resolveExistingTenantsDirSync(this.#rootDir);
    if (!pinnedTenants) {
      this.#invalidateOwnershipCache();
      return false;
    }

    const entries = readdirSync(pinnedTenants.canonicalPath, {
      withFileTypes: true,
    });
    const activeTenants: string[] = [];
    const activeTenantSet = new Set<string>();
    for (const entry of entries) {
      if (activeTenants.length >= MAX_OWNERSHIP_SCAN_TENANTS) break;
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!isValidSoulGrowthTenantId(entry.name)) continue;
      activeTenants.push(entry.name);
      activeTenantSet.add(entry.name);
    }

    for (const cachedTenantId of this.#ownershipCache.keys()) {
      if (!activeTenantSet.has(cachedTenantId)) {
        this.#ownershipCache.delete(cachedTenantId);
      }
    }

    const nowMs = Date.now();
    for (const otherTenantId of activeTenants) {
      if (otherTenantId === tenantId) continue;
      const ownedAgents = this.#getTenantOwnedAgentsSync(
        pinnedTenants,
        otherTenantId,
        nowMs,
      );
      if (ownedAgents.has(agentId)) {
        return true;
      }
    }
    return false;
  }

  async #writeStateUnlocked(
    rawTenantId: string,
    state: SoulGrowthStateFile,
  ): Promise<void> {
    const serialized = `${JSON.stringify(state, null, 2)}\n`;
    await this.#writeAtomicFile(rawTenantId, "state.json", serialized);
  }

  async getConfig(rawTenantId: string): Promise<SoulGrowthConfig> {
    return (await this.readState(rawTenantId)).config;
  }

  async updateConfig(
    rawTenantId: string,
    patch: SoulGrowthConfigPatch,
  ): Promise<SoulGrowthConfig> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    return this.#serialize(async () => {
      const current = await this.readState(tenantId);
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
      await this.#writeStateUnlocked(tenantId, nextState);
      return nextConfig;
    });
  }

  async updateAgentState(
    rawTenantId: string,
    rawAgentId: string,
    patch: Partial<SoulGrowthAgentState>,
    clearFields: readonly (keyof SoulGrowthAgentState)[] = [],
  ): Promise<SoulGrowthAgentState> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    return this.#serialize(async () => {
      const current = await this.readState(tenantId);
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
      await this.#writeStateUnlocked(tenantId, {
        version: 1,
        config: current.config,
        agents: nextAgents,
      });
      return sanitized;
    });
  }

  async readTraitsDocument(
    rawTenantId: string,
    rawAgentId: string,
  ): Promise<ParsedTraitsDocument> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const raw = (await this.#readTextIfExists(tenantId, `${agentId}.md`)) ?? "";
    return parseTraitsMarkdown(raw);
  }

  readTraitsDocumentSync(
    rawTenantId: string,
    rawAgentId: string,
  ): ParsedTraitsDocument {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const raw = this.readTextIfExistsSync(tenantId, `${agentId}.md`) ?? "";
    return parseTraitsMarkdown(raw);
  }

  /**
   * Serialized reflection write with two-phase concurrent-edit protection:
   * 1. Compares `input.expectedHash` (captured before the async LLM call)
   *    against the freshly read disk hash so external edits during reflection
   *    downgrade `replaces` to `0` (pure append).
   * 2. Re-verifies the disk hash immediately before atomic `rename`; if an
   *    external editor modified `<agentId>.md` in the post-read window, discards
   *    the stale temp file, re-reads fresh disk content, and retries as
   *    append-only (`replaces: 0`) so concurrent edits are never overwritten.
   */
  async applyReflectionTrait(
    rawTenantId: string,
    rawAgentId: string,
    input: ApplyTraitUpdateInput,
  ): Promise<ApplyTraitUpdateResult> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const filename = `${agentId}.md`;

    return this.#serialize(async () => {
      let sawPostReadRace = false;

      for (let attempt = 0; attempt < MAX_RENAME_RACE_RETRIES; attempt += 1) {
        const currentDoc = await this.readTraitsDocument(tenantId, agentId);
        const effectiveInput: ApplyTraitUpdateInput =
          attempt === 0
            ? input
            : {
                trait: input.trait,
                date: input.date,
                replaces: 0,
              };
        const result = applyTraitUpdate(currentDoc, effectiveInput);
        if (result.status !== "added" && result.status !== "replaced") {
          return result;
        }

        const committed = await writeConfinedTenantFileWithPreRenameCheck({
          rootDir: this.#rootDir,
          tenantId,
          filename,
          content: renderTraitsMarkdown(result.doc),
          shouldCommit: async (targetPath) => {
            if (this.#beforeAtomicRenameForTest) {
              await this.#beforeAtomicRenameForTest(targetPath);
            }
            // Re-verify disk hash immediately before atomic rename.
            const freshRaw =
              (await this.#readTextIfExists(tenantId, filename)) ?? "";
            if (sha256Hex(freshRaw) !== currentDoc.contentHash) {
              sawPostReadRace = true;
              return false;
            }
            return true;
          },
        });
        if (!committed) {
          continue;
        }
        this.#invalidateOwnershipCache();
        if (result.status === "added" && sawPostReadRace) {
          return {
            ...result,
            downgradedReplace: true,
          };
        }
        return result;
      }

      return {
        status: "unchanged",
        doc: await this.readTraitsDocument(tenantId, agentId),
      };
    });
  }

  async deleteTrait(
    rawTenantId: string,
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly removed: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const removed = await this.#serialize(async () => {
      const doc = await this.readTraitsDocument(tenantId, agentId);
      const result = deleteTraitById(doc, traitId);
      if (!result.removed) return false;
      await this.#writeAtomicFile(
        tenantId,
        `${agentId}.md`,
        renderTraitsMarkdown(result.doc),
      );
      return true;
    });
    return {
      removed,
      status: await this.getStatus(tenantId, agentId),
    };
  }

  async toggleLockTrait(
    rawTenantId: string,
    rawAgentId: string,
    traitId: string,
  ): Promise<{
    readonly locked?: boolean;
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const locked = await this.#serialize(async () => {
      const doc = await this.readTraitsDocument(tenantId, agentId);
      const result = toggleLockTraitById(doc, traitId);
      if (!result.trait) return undefined;
      await this.#writeAtomicFile(
        tenantId,
        `${agentId}.md`,
        renderTraitsMarkdown(result.doc),
      );
      return result.trait.locked;
    });
    return {
      ...(locked !== undefined ? { locked } : {}),
      status: await this.getStatus(tenantId, agentId),
    };
  }

  async restoreReplacedTrait(
    rawTenantId: string,
    rawAgentId: string,
    nowMs: number = Date.now(),
  ): Promise<{
    readonly restored: boolean;
    readonly reason?: "nothing_to_restore" | "all_locked" | "unchanged";
    readonly status: SoulGrowthStatusSnapshot;
  }> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const outcome = await this.#serialize(async () => {
      const stateFile = await this.readState(tenantId);
      const agentState = stateFile.agents[agentId];
      if (!agentState?.replacedTrait) {
        return { restored: false, reason: "nothing_to_restore" as const };
      }
      const doc = await this.readTraitsDocument(tenantId, agentId);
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
        tenantId,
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
      await this.#writeStateUnlocked(tenantId, {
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
      status: await this.getStatus(tenantId, agentId),
    };
  }

  async appendDirectUserMessage(
    rawTenantId: string,
    rawAgentId: string,
    message: SoulGrowthDirectMessage,
  ): Promise<void> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const cleanedText = truncateRunes(
      redactSensitiveText(message.text.replace(/\s+/gu, " ").trim()),
      MAX_DIRECT_MESSAGE_CHARS,
    );
    if (!cleanedText) return;

    await this.#serialize(async () => {
      const filename = `${agentId}.messages.json`;
      const existingRaw = await this.#readTextIfExists(tenantId, filename);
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
      await this.#writeAtomicFile(
        tenantId,
        filename,
        `${JSON.stringify(next)}\n`,
      );

      const stateFile = await this.readState(tenantId);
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
      await this.#writeStateUnlocked(tenantId, {
        version: 1,
        config: stateFile.config,
        agents: nextAgents,
      });
    });
  }

  async readDirectMessagesSince(
    rawTenantId: string,
    rawAgentId: string,
    readUpTo?: string,
  ): Promise<{
    readonly messages: readonly SoulGrowthDirectMessage[];
    readonly totalUnreadCount: number;
    readonly latestMessageId?: string;
  }> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const raw = await this.#readTextIfExists(
      tenantId,
      `${agentId}.messages.json`,
    );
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

  async listStoredAgentScopes(): Promise<readonly SoulGrowthAgentScope[]> {
    let pinnedTenants: PinnedParentDir | undefined;
    try {
      pinnedTenants = await resolveExistingTenantsDir(this.#rootDir);
    } catch {
      return [];
    }
    if (!pinnedTenants) {
      return [];
    }

    const entries = await readdir(pinnedTenants.canonicalPath, {
      withFileTypes: true,
    }).catch(() => []);
    const scopes: SoulGrowthAgentScope[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      if (!isValidSoulGrowthTenantId(entry.name)) continue;
      const tenantId = entry.name;
      try {
        const seen = new Set<string>();
        const stateFile = await this.readState(tenantId);
        for (const agentId of Object.keys(stateFile.agents)) {
          if (isValidSoulGrowthAgentId(agentId) && !seen.has(agentId)) {
            seen.add(agentId);
            scopes.push({ tenantId, agentId });
          }
        }
        const registry = this.readRegistrySync(tenantId);
        if (registry.valid) {
          for (const agentId of Object.keys(registry.file.agents)) {
            if (isValidSoulGrowthAgentId(agentId) && !seen.has(agentId)) {
              seen.add(agentId);
              scopes.push({ tenantId, agentId });
            }
          }
        }
      } catch {
        // Fail closed on corrupted or symlinked tenant directories.
      }
    }
    return scopes;
  }

  async getStatus(
    rawTenantId: string,
    rawAgentId: string,
  ): Promise<SoulGrowthStatusSnapshot> {
    const tenantId = assertValidSoulGrowthTenantId(rawTenantId);
    const agentId = assertValidSoulGrowthAgentId(rawAgentId);
    const [stateFile, doc] = await Promise.all([
      this.readState(tenantId),
      this.readTraitsDocument(tenantId, agentId),
    ]);
    const agentState = stateFile.agents[agentId] ?? {};
    const unread = await this.readDirectMessagesSince(
      tenantId,
      agentId,
      agentState.readUpTo,
    );
    return {
      tenantId,
      agentId,
      config: stateFile.config,
      traits: doc.traits,
      state: agentState,
      pendingDirectMessages: unread.totalUnreadCount,
    };
  }
}
