import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";

import {
  ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS,
  type AssistantWorkspaceMigrationStatus,
  type DesktopAssistantWorkspaceActionResult,
  type DesktopAssistantWorkspaceClearOverrideRequest,
  type DesktopAssistantWorkspaceItem,
  type DesktopAssistantWorkspaceLegacyInfo,
  type DesktopAssistantWorkspaceMigrateRequest,
  type DesktopAssistantWorkspaceMigrateResult,
  type DesktopAssistantWorkspaceOpenFolderRequest,
  type DesktopAssistantWorkspaceOpenFolderResult,
  type DesktopAssistantWorkspacePickOverrideRequest,
  type DesktopAssistantWorkspacesGetSummaryRequest,
  type DesktopAssistantWorkspacesSummary,
} from "../shared/assistant-workspaces-api.js";
import type {
  AssistantWorkspaceOverrideConfig,
  AssistantWorkspacePendingOp,
  AssistantWorkspacesConfig,
  AssistantWorkspacesScopedConfig,
  ConfigStore,
  WorkspaceGrant,
} from "./config.js";
import {
  DaemonControlRequestError,
  type DaemonControlRequester,
} from "./local-vaults.js";
import { LOCAL_INSTANCE } from "./modules.js";
import { hasControlChars } from "./navigation.js";
import {
  WorkspaceGrantReadOnlyConflictError,
  isAssistantAutoGrantReferencedAcrossConfig,
  isWithinWorkspaceGrant,
  normalizeWorkspacePath,
  validateWorkspaceGrantPath,
  type EnsureAuthorizedPathResult,
  type ValidateWorkspaceGrantPathOptions,
} from "./workspace-grants.js";

const DEFAULT_ASSISTANTS_PARENT = "LingerX";
const DEFAULT_ASSISTANTS_CHILD = "Assistants";
const MAX_AGENT_ID_LEN = 128;
const MAX_FOLDER_RUNES = 48;
const MAX_FOLDER_UTF8_BYTES = 120;
const MAX_TRACKED_MIGRATIONS = 64;
const OWNER_DEFAULT_ROOT = "__default_root__";

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

interface RawDaemonLegacyInfo {
  readonly has_legacy_outputs?: unknown;
  readonly bytes?: unknown;
  readonly file_count?: unknown;
  readonly incomplete?: unknown;
  readonly legacy_path?: unknown;
  readonly last_migrated_at_ms?: unknown;
  readonly last_migrated_to?: unknown;
}

interface RawDaemonAssistantWorkspaceItem {
  readonly agent_id?: unknown;
  readonly display_name?: unknown;
  readonly folder_name?: unknown;
  readonly effective_path?: unknown;
  readonly is_custom_override?: unknown;
  readonly custom_path?: unknown;
  readonly exists?: unknown;
  readonly bytes?: unknown;
  readonly entry_count?: unknown;
  readonly incomplete?: unknown;
  readonly last_active_at_ms?: unknown;
  readonly active_task?: unknown;
  readonly legacy?: RawDaemonLegacyInfo;
}

interface RawDaemonAssistantWorkspacesSummary {
  readonly scanned_at_ms?: unknown;
  readonly config_revision?: unknown;
  readonly default_root?: unknown;
  readonly effective_default_root?: unknown;
  readonly is_custom_default_root?: unknown;
  readonly incomplete?: unknown;
  readonly assistants?: readonly RawDaemonAssistantWorkspaceItem[];
}

interface RawDaemonMigrateResult {
  readonly agent_id?: unknown;
  readonly status?: unknown;
  readonly destination_path?: unknown;
  readonly copied_files?: unknown;
  readonly copied_bytes?: unknown;
  readonly skipped_items?: unknown;
  readonly error_codes?: readonly unknown[];
  readonly errors?: readonly unknown[];
}

interface TrackedMigrationDestination {
  readonly agentId: string;
  readonly path: string;
}

interface ScopeRuntimeState {
  generation: number;
  confirmedRevision: number;
  summary?: DesktopAssistantWorkspacesSummary;
  pendingSync: boolean;
  mutationChain: Promise<unknown>;
  readonly lastMigrationDestByAgent: Map<string, string>;
  readonly migrationDestById: Map<string, TrackedMigrationDestination>;
}

export interface AssistantWorkspacesGrantAuthorizer {
  list?(): WorkspaceGrant[];
  ensureAuthorizedPath(
    directory: string,
    options?: { readonly managedBy?: WorkspaceGrant["managedBy"] },
  ): Promise<EnsureAuthorizedPathResult>;
  revokeAutoManaged?(grantId: string): Promise<boolean>;
  reconcileOrphanedAssistantAutoGrants?(): Promise<readonly string[]>;
}

export function computeAssistantWorkspacesInstanceId(options: {
  readonly instanceName?: string;
  readonly activeHome: string;
  readonly daemonStateDir?: string;
}): string {
  const instanceName = options.instanceName ?? LOCAL_INSTANCE;
  const digest = createHash("sha256")
    .update(
      `${instanceName}\0${options.activeHome}\0${options.daemonStateDir ?? ""}`,
    )
    .digest("hex")
    .slice(0, 12);
  return `${instanceName}-${digest}`;
}

/**
 * Resolves the assistant workspaces config for a specific `instanceId` from
 * `config.scoped[instanceId]`, falling back to legacy top-level fields ONLY
 * when no multi-instance `scoped` entry conflicts with `instanceId`.
 */
export function resolveScopedAssistantWorkspacesConfig(
  saved: AssistantWorkspacesConfig | undefined,
  instanceId: string | undefined,
): AssistantWorkspacesScopedConfig {
  if (!saved) return {};
  const hasScoped = Boolean(
    saved.scoped && Object.keys(saved.scoped).length > 0,
  );
  if (instanceId) {
    const scopedEntry = saved.scoped?.[instanceId];
    if (scopedEntry) {
      return {
        ...(scopedEntry.defaultRoot
          ? { defaultRoot: scopedEntry.defaultRoot }
          : {}),
        ...(scopedEntry.overrides
          ? {
              overrides: reconcileOfflineFolderCollisions(
                scopedEntry.overrides,
              ),
            }
          : {}),
        ...(scopedEntry.pendingSync ? { pendingSync: true } : {}),
        ...(scopedEntry.pendingOps && scopedEntry.pendingOps.length > 0
          ? { pendingOps: [...scopedEntry.pendingOps] }
          : {}),
        ...(scopedEntry.autoGrantRefs
          ? { autoGrantRefs: cloneAutoGrantRefs(scopedEntry.autoGrantRefs) }
          : {}),
      };
    }
    if (!hasScoped && (!saved.instanceId || saved.instanceId === instanceId)) {
      return {
        ...(saved.defaultRoot ? { defaultRoot: saved.defaultRoot } : {}),
        ...(saved.overrides
          ? { overrides: reconcileOfflineFolderCollisions(saved.overrides) }
          : {}),
        ...(saved.pendingSync ? { pendingSync: true } : {}),
        ...(saved.autoGrantRefs
          ? { autoGrantRefs: cloneAutoGrantRefs(saved.autoGrantRefs) }
          : {}),
      };
    }
    return {};
  }
  if (!hasScoped) {
    return {
      ...(saved.defaultRoot ? { defaultRoot: saved.defaultRoot } : {}),
      ...(saved.overrides
        ? { overrides: reconcileOfflineFolderCollisions(saved.overrides) }
        : {}),
      ...(saved.pendingSync ? { pendingSync: true } : {}),
      ...(saved.autoGrantRefs
        ? { autoGrantRefs: cloneAutoGrantRefs(saved.autoGrantRefs) }
        : {}),
    };
  }
  if (saved.instanceId && saved.scoped?.[saved.instanceId]) {
    return resolveScopedAssistantWorkspacesConfig(saved, saved.instanceId);
  }
  return {};
}

export interface AssistantWorkspacesBridgeOptions {
  readonly requestDaemon?: DaemonControlRequester;
  readonly config?: Pick<ConfigStore, "get" | "update">;
  readonly workspaceGrants?: AssistantWorkspacesGrantAuthorizer;
  readonly pickDirectory: () => Promise<string | undefined>;
  readonly openPath: (directoryPath: string) => Promise<string>;
  readonly userDataDir: string;
  readonly homeDir: string;
  readonly lingerHomeDir: string;
  readonly resolveLingerHome?: () => Promise<string> | string;
  readonly resolveDaemonStateDir?: () => string | undefined;
  readonly instanceName?: string;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

export function isValidOpaqueAgentId(agentId: unknown): agentId is string {
  if (typeof agentId !== "string") return false;
  if (
    agentId.length === 0 ||
    agentId.length > MAX_AGENT_ID_LEN ||
    agentId.trim() !== agentId
  ) {
    return false;
  }
  if (
    agentId === "." ||
    agentId === ".." ||
    agentId.includes("..") ||
    agentId.includes("/") ||
    agentId.includes("\\") ||
    hasControlChars(agentId)
  ) {
    return false;
  }
  return true;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i];
    }
  }
  return out;
}

function truncateFolderName(
  input: string,
  maxRunes: number,
  maxBytes: number,
): string {
  if (maxRunes <= 0 || maxBytes <= 0) return "";
  let out = "";
  let runes = 0;
  let bytes = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (runes + 1 > maxRunes || bytes + chBytes > maxBytes) {
      break;
    }
    out += ch;
    runes += 1;
    bytes += chBytes;
  }
  return out;
}

function isWindowsReservedName(name: string): boolean {
  const dotIdx = name.indexOf(".");
  const stem = (dotIdx >= 0 ? name.slice(0, dotIdx) : name)
    .replace(/\s+$/u, "")
    .toUpperCase();
  return WINDOWS_RESERVED_NAMES.has(stem);
}

function stableShortAgentHash(agentId: string, hexLen: number): string {
  return createHash("sha256")
    .update(agentId)
    .digest("hex")
    .slice(0, Math.max(6, Math.min(hexLen, 16)));
}

/**
 * Mirrors the Daemon's `SanitizeAssistantFolderName` rules: strips control and
 * forbidden chars, trims dots/spaces, bounds rune/UTF-8 byte length, and
 * inserts `_1` before the first dot for Windows reserved device names
 * (e.g. `CON.txt` -> `CON_1.txt`, `lpt1.tar.gz` -> `lpt1_1.tar.gz`, `aux.` -> `aux_1`).
 */
export function sanitizeOfflineFolderName(
  displayName: string | undefined,
): string {
  const raw = stripControlChars(displayName ?? "")
    .replace(/[/\\:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  let cleaned = raw && raw !== "." && raw !== ".." ? raw : "Assistant";
  cleaned = truncateFolderName(
    cleaned,
    MAX_FOLDER_RUNES,
    MAX_FOLDER_UTF8_BYTES,
  ).replace(/^[.\s]+|[.\s]+$/gu, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "Assistant";
  }
  if (isWindowsReservedName(cleaned)) {
    const suffix = "_1";
    const dotIdx = cleaned.indexOf(".");
    if (dotIdx >= 0) {
      const stem = cleaned.slice(0, dotIdx).replace(/\s+$/u, "") || "Assistant";
      const rest = cleaned.slice(dotIdx + 1);
      const stemRunes = [...stem].length;
      const stemBytes = Buffer.byteLength(stem, "utf8");
      const maxRestRunes = MAX_FOLDER_RUNES - stemRunes - suffix.length - 1;
      const maxRestBytes =
        MAX_FOLDER_UTF8_BYTES - stemBytes - suffix.length - 1;
      if (maxRestRunes <= 0 || maxRestBytes <= 0) {
        const trimmedStem =
          truncateFolderName(
            stem,
            MAX_FOLDER_RUNES - suffix.length,
            MAX_FOLDER_UTF8_BYTES - suffix.length,
          ).replace(/[.\s]+$/u, "") || "Assistant";
        cleaned = `${trimmedStem}${suffix}`;
      } else {
        const trimmedRest = truncateFolderName(
          rest,
          maxRestRunes,
          maxRestBytes,
        ).replace(/[.\s]+$/u, "");
        cleaned = trimmedRest
          ? `${stem}${suffix}.${trimmedRest}`
          : `${stem}${suffix}`;
      }
    } else {
      const trimmedStem =
        truncateFolderName(
          cleaned,
          MAX_FOLDER_RUNES - suffix.length,
          MAX_FOLDER_UTF8_BYTES - suffix.length,
        ).replace(/[.\s]+$/u, "") || "Assistant";
      cleaned = `${trimmedStem}${suffix}`;
    }
  }
  return cleaned;
}

/**
 * Guarantees no two distinct `agentId`s share the same case-folded folder name
 * in offline config, deterministically appending `-${sha256(agentId).slice(0, N)}`.
 */
export function reconcileOfflineFolderCollisions(
  overrides: Readonly<Record<string, AssistantWorkspaceOverrideConfig>>,
): Record<string, AssistantWorkspaceOverrideConfig> {
  const out: Record<string, AssistantWorkspaceOverrideConfig> = {};
  const ids = Object.keys(overrides)
    .filter((id) => isValidOpaqueAgentId(id))
    .sort();
  const claimed = new Map<string, string>();
  for (const agentId of ids) {
    const entry = overrides[agentId]!;
    if (!entry.folderName) {
      out[agentId] = { ...entry };
      continue;
    }
    const key = entry.folderName.toLowerCase();
    const owner = claimed.get(key);
    if (!owner || owner === agentId) {
      claimed.set(key, agentId);
      out[agentId] = { ...entry };
      continue;
    }
    const base = sanitizeOfflineFolderName(entry.folderName);
    let chosen = "";
    for (let hashLen = 6; hashLen <= 16; hashLen += 2) {
      const suffix = `-${stableShortAgentHash(agentId, hashLen)}`;
      const trimmedBase =
        truncateFolderName(
          base,
          MAX_FOLDER_RUNES - suffix.length,
          MAX_FOLDER_UTF8_BYTES - suffix.length,
        ).replace(/^[.\s]+|[.\s]+$/gu, "") || "Assistant";
      const cand = `${trimmedBase}${suffix}`;
      if (!claimed.has(cand.toLowerCase())) {
        chosen = cand;
        break;
      }
    }
    if (!chosen) {
      chosen = `Assistant-${stableShortAgentHash(agentId, 12)}`;
    }
    claimed.set(chosen.toLowerCase(), agentId);
    out[agentId] = { ...entry, folderName: chosen };
  }
  return out;
}

function allocateOfflineFolderName(
  overrides: Readonly<Record<string, AssistantWorkspaceOverrideConfig>>,
  agentId: string,
  displayName?: string,
): string {
  const reconciled = reconcileOfflineFolderCollisions(overrides);
  const claimedByOther = (cand: string): boolean => {
    const lower = cand.toLowerCase();
    for (const [otherId, entry] of Object.entries(reconciled)) {
      if (otherId === agentId || !entry.folderName) continue;
      if (entry.folderName.toLowerCase() === lower) {
        return true;
      }
    }
    return false;
  };

  const existingFolder = reconciled[agentId]?.folderName;
  if (existingFolder && !claimedByOther(existingFolder)) {
    return existingFolder;
  }

  const base = sanitizeOfflineFolderName(displayName ?? agentId);
  if (!claimedByOther(base)) {
    return base;
  }
  for (let hashLen = 6; hashLen <= 16; hashLen += 2) {
    const suffix = `-${stableShortAgentHash(agentId, hashLen)}`;
    const trimmedBase =
      truncateFolderName(
        base,
        MAX_FOLDER_RUNES - suffix.length,
        MAX_FOLDER_UTF8_BYTES - suffix.length,
      ).replace(/^[.\s]+|[.\s]+$/gu, "") || "Assistant";
    const cand = `${trimmedBase}${suffix}`;
    if (!claimedByOther(cand)) {
      return cand;
    }
  }
  return `Assistant-${stableShortAgentHash(agentId, 12)}`;
}

function classifyDaemonError(err: unknown): "offline" | "unknown" {
  if (err instanceof DaemonControlRequestError) {
    return err.kind === "daemon_offline" ? "offline" : "unknown";
  }
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "EPIPE") {
    return "offline";
  }
  return "unknown";
}

function extractDaemonError(
  body: unknown,
  status: number,
): { readonly code: string; readonly message: string } {
  if (body && typeof body === "object") {
    const envelope = body as {
      readonly error?: { readonly code?: unknown; readonly message?: unknown };
    };
    const code = asString(envelope.error?.code);
    const message = asString(envelope.error?.message);
    if (code || message) {
      return {
        code: code || `HTTP_${status}`,
        message: message || `Local service returned HTTP ${status}`,
      };
    }
  }
  return {
    code: `HTTP_${status}`,
    message: `Local service returned HTTP ${status}`,
  };
}

function parseMigrationStatus(
  raw: unknown,
  copiedFiles: number,
  errorCount: number,
): AssistantWorkspaceMigrationStatus {
  if (
    raw === "empty" ||
    raw === "completed" ||
    raw === "partial" ||
    raw === "failed"
  ) {
    return raw;
  }
  if (errorCount > 0 && copiedFiles === 0) return "failed";
  if (errorCount > 0 && copiedFiles > 0) return "partial";
  if (copiedFiles > 0) return "completed";
  return "empty";
}

function mapMigrationFailureCode(
  errorCodes: readonly string[],
): NonNullable<DesktopAssistantWorkspaceMigrateResult["code"]> {
  if (errorCodes.includes("CANCELLED")) {
    return "CANCELLED";
  }
  if (errorCodes.includes("MIGRATION_LIMIT_EXCEEDED")) {
    return "MIGRATION_LIMIT_EXCEEDED";
  }
  if (errorCodes.includes("ATOMIC_PUBLISH_UNSUPPORTED")) {
    return "ATOMIC_PUBLISH_UNSUPPORTED";
  }
  if (errorCodes.includes("PERMISSION_DENIED")) {
    return "PERMISSION_DENIED";
  }
  if (errorCodes.includes("READ_ERROR")) {
    return "READ_ERROR";
  }
  if (errorCodes.includes("ASSISTANT_ACTIVE")) {
    return "ASSISTANT_ACTIVE";
  }
  return "FAILED";
}

function coalescePendingOps(
  existing: readonly AssistantWorkspacePendingOp[] | undefined,
  nextOp: AssistantWorkspacePendingOp,
): AssistantWorkspacePendingOp[] {
  const list = existing ? [...existing] : [];
  if (
    nextOp.kind === "set_default_root" ||
    nextOp.kind === "reset_default_root"
  ) {
    return [
      ...list.filter(
        (op) =>
          op.kind !== "set_default_root" && op.kind !== "reset_default_root",
      ),
      nextOp,
    ];
  }
  if (nextOp.kind === "ensure_agent") {
    const hasAgentOp = list.some(
      (op) =>
        (op.kind === "set_custom_path" ||
          op.kind === "clear_custom_path" ||
          op.kind === "ensure_agent") &&
        op.agentId === nextOp.agentId,
    );
    return hasAgentOp ? list : [...list, nextOp];
  }
  return [
    ...list.filter(
      (op) =>
        !(
          (op.kind === "set_custom_path" ||
            op.kind === "clear_custom_path" ||
            op.kind === "ensure_agent") &&
          op.agentId === nextOp.agentId
        ),
    ),
    nextOp,
  ];
}

function synthesizeFallbackPendingOps(
  saved: AssistantWorkspacesScopedConfig,
): AssistantWorkspacePendingOp[] {
  const ops: AssistantWorkspacePendingOp[] = [];
  if (saved.defaultRoot) {
    ops.push({ kind: "set_default_root", path: saved.defaultRoot });
  }
  for (const [agentId, entry] of Object.entries(saved.overrides ?? {})) {
    if (!isValidOpaqueAgentId(agentId)) continue;
    if (entry.customPath) {
      ops.push({
        kind: "set_custom_path",
        agentId,
        ...(entry.folderName ? { displayName: entry.folderName } : {}),
        path: entry.customPath,
      });
    } else if (entry.folderName) {
      ops.push({
        kind: "ensure_agent",
        agentId,
        displayName: entry.folderName,
      });
    }
  }
  return ops;
}

function pendingOpToDaemonPayload(
  op: AssistantWorkspacePendingOp,
): Record<string, unknown> {
  switch (op.kind) {
    case "set_default_root":
      return { set_default_root: op.path };
    case "reset_default_root":
      return { reset_default_root: true };
    case "set_custom_path":
      return {
        agent_id: op.agentId,
        ...(op.displayName ? { display_name: op.displayName } : {}),
        set_custom_path: op.path,
      };
    case "clear_custom_path":
      return {
        agent_id: op.agentId,
        clear_custom_path: true,
      };
    case "ensure_agent":
      return {
        agent_id: op.agentId,
        ...(op.displayName ? { display_name: op.displayName } : {}),
        ensure_agent: true,
      };
  }
}

function isMacOsSystemAlias(
  prefix: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (platform !== "darwin" || (prefix !== "/var" && prefix !== "/tmp")) {
    return Promise.resolve(false);
  }
  return fs
    .readlink(prefix)
    .then((target) =>
      prefix === "/var"
        ? target === "private/var" || target === "/private/var"
        : target === "private/tmp" || target === "/private/tmp",
    )
    .catch(() => false);
}

/**
 * Walks every existing path ancestor from the volume root down to `candidate`
 * and refuses any symbolic link, Windows junction/reparse point, or non-directory.
 */
async function verifyNoSymlinkAncestors(
  candidate: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const parsed = pathImpl.parse(candidate);
  const root = parsed.root;
  const rest = candidate.slice(root.length);
  const segments = rest.split(/[\\/]+/u).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = pathImpl.join(current, segment);
    let info;
    try {
      info = await fs.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw err;
    }
    if (info.isSymbolicLink()) {
      if (await isMacOsSystemAlias(current, platform)) {
        continue;
      }
      throw new Error(
        "Refusing symlink or reparse point in workspace folder path",
      );
    }
    if (!info.isDirectory()) {
      throw new Error("Workspace path component is not a directory");
    }
  }
}

async function resolveDeepestExistingPath(candidate: string): Promise<string> {
  let current = candidate;
  const tail: string[] = [];
  while (true) {
    try {
      await fs.lstat(current);
      const real = await fs.realpath(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return candidate;
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function ownerKeyForAgent(agentId: string): string {
  return `agent:${agentId}`;
}

function cloneAutoGrantRefs(
  refs: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!refs) return out;
  for (const [grantId, owners] of Object.entries(refs)) {
    const unique = Array.from(new Set(owners.filter(Boolean)));
    if (unique.length > 0) {
      out[grantId] = unique;
    }
  }
  return out;
}

/**
 * Updates `autoGrantRefs` when `ownerKey` switches to `nextAutoGrantId` (or
 * `undefined` when resetting/using a user-owned grant). Returns the updated
 * refs map plus any `grantId`s whose refcount dropped to zero.
 */
function updateOwnerGrantRef(
  currentRefs: Readonly<Record<string, readonly string[]>> | undefined,
  ownerKey: string,
  nextAutoGrantId: string | undefined,
): {
  readonly nextRefs: Record<string, string[]>;
  readonly orphanedGrantIds: readonly string[];
} {
  const nextRefs = cloneAutoGrantRefs(currentRefs);
  const orphaned: string[] = [];

  for (const [grantId, owners] of Object.entries(nextRefs)) {
    if (grantId === nextAutoGrantId) continue;
    const filtered = owners.filter((o) => o !== ownerKey);
    if (filtered.length === 0) {
      delete nextRefs[grantId];
      orphaned.push(grantId);
    } else {
      nextRefs[grantId] = filtered;
    }
  }

  if (nextAutoGrantId) {
    const existing = nextRefs[nextAutoGrantId] ?? [];
    if (!existing.includes(ownerKey)) {
      nextRefs[nextAutoGrantId] = [...existing, ownerKey];
    }
  }

  return { nextRefs, orphanedGrantIds: orphaned };
}

export class AssistantWorkspacesBridge {
  readonly #options: AssistantWorkspacesBridgeOptions;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;
  readonly #scopes = new Map<string, ScopeRuntimeState>();

  constructor(options: AssistantWorkspacesBridgeOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => Date.now());
  }

  #getScope(instanceId: string): ScopeRuntimeState {
    let scope = this.#scopes.get(instanceId);
    if (!scope) {
      scope = {
        generation: 0,
        confirmedRevision: 0,
        pendingSync: false,
        mutationChain: Promise.resolve(),
        lastMigrationDestByAgent: new Map(),
        migrationDestById: new Map(),
      };
      this.#scopes.set(instanceId, scope);
    }
    return scope;
  }

  #enqueueInstanceMutation<T>(
    instanceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const scope = this.#getScope(instanceId);
    const run = scope.mutationChain.then(fn, fn);
    scope.mutationChain = run.catch(() => undefined);
    return run;
  }

  #recordTrackedMigration(
    scope: ScopeRuntimeState,
    agentId: string,
    destinationPath: string,
  ): string {
    const migrationId = `mig_${randomUUID()}`;
    scope.lastMigrationDestByAgent.set(agentId, destinationPath);
    scope.migrationDestById.set(migrationId, {
      agentId,
      path: destinationPath,
    });
    while (scope.migrationDestById.size > MAX_TRACKED_MIGRATIONS) {
      const oldestKey = scope.migrationDestById.keys().next().value;
      if (!oldestKey) break;
      scope.migrationDestById.delete(oldestKey);
    }
    return migrationId;
  }

  #builtInDefaultRoot(): string {
    const pathImpl = this.#platform === "win32" ? path.win32 : path.posix;
    return pathImpl.join(
      this.#options.homeDir,
      DEFAULT_ASSISTANTS_PARENT,
      DEFAULT_ASSISTANTS_CHILD,
    );
  }

  async #resolveActiveLingerHome(): Promise<string> {
    if (this.#options.resolveLingerHome) {
      const resolved = await Promise.resolve(this.#options.resolveLingerHome());
      if (typeof resolved === "string" && resolved.trim().length > 0) {
        return resolved.trim();
      }
    }
    return this.#options.lingerHomeDir;
  }

  async #computeInstanceId(): Promise<string> {
    const activeHome = await this.#resolveActiveLingerHome();
    const daemonStateDir = this.#options.resolveDaemonStateDir?.() ?? "";
    const instanceName = this.#options.instanceName ?? LOCAL_INSTANCE;
    return computeAssistantWorkspacesInstanceId({
      instanceName,
      activeHome,
      daemonStateDir,
    });
  }

  async #isStillActiveInstance(instanceId: string): Promise<boolean> {
    return (await this.#computeInstanceId()) === instanceId;
  }

  async #validationOptions(): Promise<ValidateWorkspaceGrantPathOptions> {
    const activeHome = await this.#resolveActiveLingerHome();
    const protectedPaths: string[] = [this.#options.userDataDir, activeHome];
    const daemonStateDir = this.#options.resolveDaemonStateDir?.();
    if (daemonStateDir) {
      protectedPaths.push(daemonStateDir);
    }
    return {
      platform: this.#platform,
      homeDir: this.#options.homeDir,
      protectedPaths,
    };
  }

  async #validateDirectoryPath(rawPath: string): Promise<string> {
    const opts = await this.#validationOptions();
    validateWorkspaceGrantPath(rawPath, opts);
    await verifyNoSymlinkAncestors(rawPath, this.#platform);
    const resolved = normalizeWorkspacePath(
      await resolveDeepestExistingPath(rawPath),
      this.#platform,
    );
    validateWorkspaceGrantPath(resolved, opts);
    const realHome = await fs
      .realpath(this.#options.homeDir)
      .catch(() => this.#options.homeDir);
    if (realHome && realHome !== this.#options.homeDir) {
      validateWorkspaceGrantPath(resolved, {
        ...opts,
        homeDir: realHome,
      });
    }
    return resolved;
  }

  #readScopedConfig(instanceId: string): AssistantWorkspacesScopedConfig {
    const saved = this.#options.config?.get().assistantWorkspaces;
    return resolveScopedAssistantWorkspacesConfig(saved, instanceId);
  }

  #writeScopedConfig(
    instanceId: string,
    entry: AssistantWorkspacesScopedConfig,
  ): void {
    const configStore = this.#options.config;
    if (!configStore) return;
    const prevAll = configStore.get().assistantWorkspaces;
    const cleanOverrides = entry.overrides
      ? reconcileOfflineFolderCollisions(entry.overrides)
      : undefined;
    const cleanRefs = entry.autoGrantRefs
      ? cloneAutoGrantRefs(entry.autoGrantRefs)
      : undefined;
    const cleanPendingOps =
      entry.pendingOps && entry.pendingOps.length > 0
        ? [...entry.pendingOps]
        : undefined;
    const cleanEntry: AssistantWorkspacesScopedConfig = {
      ...(entry.defaultRoot ? { defaultRoot: entry.defaultRoot } : {}),
      ...(cleanOverrides && Object.keys(cleanOverrides).length > 0
        ? { overrides: cleanOverrides }
        : {}),
      ...(entry.pendingSync ? { pendingSync: true } : {}),
      ...(cleanPendingOps ? { pendingOps: cleanPendingOps } : {}),
      ...(cleanRefs && Object.keys(cleanRefs).length > 0
        ? { autoGrantRefs: cleanRefs }
        : {}),
    };
    const nextScoped: Record<string, AssistantWorkspacesScopedConfig> = {
      ...(prevAll?.scoped ?? {}),
    };
    // Preserve any legacy pre-scoped top-level entry under its original instanceId
    // before switching exclusively to per-instance `scoped` storage.
    if (
      prevAll &&
      (!prevAll.scoped || Object.keys(prevAll.scoped).length === 0) &&
      prevAll.instanceId &&
      prevAll.instanceId !== instanceId &&
      (prevAll.defaultRoot || prevAll.overrides || prevAll.autoGrantRefs)
    ) {
      nextScoped[prevAll.instanceId] = {
        ...(prevAll.defaultRoot ? { defaultRoot: prevAll.defaultRoot } : {}),
        ...(prevAll.overrides ? { overrides: prevAll.overrides } : {}),
        ...(prevAll.pendingSync ? { pendingSync: true } : {}),
        ...(prevAll.autoGrantRefs
          ? { autoGrantRefs: cloneAutoGrantRefs(prevAll.autoGrantRefs) }
          : {}),
      };
    }
    nextScoped[instanceId] = cleanEntry;
    // Never write a mutable global top-level copy that could leak one
    // activeHome's settings into another instance on daemon restart/rewrite.
    const next: AssistantWorkspacesConfig = {
      scoped: nextScoped,
    };
    configStore.update({ assistantWorkspaces: next });
  }

  #parseDaemonSummary(
    raw: RawDaemonAssistantWorkspacesSummary,
    instanceId: string,
  ): DesktopAssistantWorkspacesSummary {
    const defaultRoot =
      asString(raw.default_root) || this.#builtInDefaultRoot();
    const effectiveDefaultRoot =
      asString(raw.effective_default_root) || defaultRoot;
    const assistants: DesktopAssistantWorkspaceItem[] = [];
    for (const entry of Array.isArray(raw.assistants) ? raw.assistants : []) {
      const agentId = asString(entry?.agent_id);
      if (!isValidOpaqueAgentId(agentId)) continue;
      const rawLegacy = entry.legacy;
      const legacy: DesktopAssistantWorkspaceLegacyInfo = {
        hasLegacyOutputs: rawLegacy?.has_legacy_outputs === true,
        bytes: asNonNegInt(rawLegacy?.bytes),
        fileCount: asNonNegInt(rawLegacy?.file_count),
        incomplete: rawLegacy?.incomplete === true,
        ...(asString(rawLegacy?.legacy_path)
          ? { legacyPath: asString(rawLegacy?.legacy_path) }
          : {}),
        ...(asNonNegInt(rawLegacy?.last_migrated_at_ms) > 0
          ? { lastMigratedAtMs: asNonNegInt(rawLegacy?.last_migrated_at_ms) }
          : {}),
        ...(asString(rawLegacy?.last_migrated_to)
          ? { lastMigratedTo: asString(rawLegacy?.last_migrated_to) }
          : {}),
      };
      assistants.push({
        agentId,
        ...(asString(entry.display_name)
          ? { displayName: asString(entry.display_name) }
          : {}),
        folderName:
          asString(entry.folder_name) || sanitizeOfflineFolderName(agentId),
        effectivePath: asString(entry.effective_path),
        isCustomOverride: entry.is_custom_override === true,
        ...(asString(entry.custom_path)
          ? { customPath: asString(entry.custom_path) }
          : {}),
        exists: entry.exists === true,
        bytes: asNonNegInt(entry.bytes),
        entryCount: asNonNegInt(entry.entry_count),
        incomplete: entry.incomplete === true,
        ...(asNonNegInt(entry.last_active_at_ms) > 0
          ? { lastActiveAtMs: asNonNegInt(entry.last_active_at_ms) }
          : {}),
        activeTask: entry.active_task === true,
        legacy,
      });
    }
    return {
      scannedAtMs: asNonNegInt(raw.scanned_at_ms) || this.#now(),
      instanceId,
      configRevision: asNonNegInt(raw.config_revision),
      hasPendingSync: false,
      daemonStatus: "online",
      defaultRoot,
      effectiveDefaultRoot,
      isCustomDefaultRoot: raw.is_custom_default_root === true,
      incomplete: raw.incomplete === true,
      assistants,
    };
  }

  #buildOfflineSummary(
    instanceId: string,
    daemonError?: string,
    daemonStatus: "online" | "offline" = "offline",
  ): DesktopAssistantWorkspacesSummary {
    const defaultRoot = this.#builtInDefaultRoot();
    const saved = this.#readScopedConfig(instanceId);
    const scope = this.#getScope(instanceId);
    const effectiveDefaultRoot = saved.defaultRoot || defaultRoot;
    const isCustomDefaultRoot =
      Boolean(saved.defaultRoot) &&
      normalizeWorkspacePath(effectiveDefaultRoot, this.#platform) !==
        normalizeWorkspacePath(defaultRoot, this.#platform);
    const pathImpl = this.#platform === "win32" ? path.win32 : path.posix;
    const overrides = reconcileOfflineFolderCollisions(saved.overrides ?? {});
    const assistants: DesktopAssistantWorkspaceItem[] = [];
    for (const [agentId, entry] of Object.entries(overrides)) {
      if (!isValidOpaqueAgentId(agentId)) continue;
      const folderName =
        entry.folderName || allocateOfflineFolderName(overrides, agentId);
      const isCustomOverride = Boolean(entry.customPath);
      const effectivePath =
        entry.customPath || pathImpl.join(effectiveDefaultRoot, folderName);
      assistants.push({
        agentId,
        folderName,
        effectivePath,
        isCustomOverride,
        ...(entry.customPath ? { customPath: entry.customPath } : {}),
        exists: false,
        bytes: 0,
        entryCount: 0,
        incomplete: true,
        activeTask: false,
        legacy: {
          hasLegacyOutputs: false,
          bytes: 0,
          fileCount: 0,
          incomplete: true,
        },
      });
    }
    return {
      scannedAtMs: this.#now(),
      instanceId,
      configRevision: scope.confirmedRevision,
      hasPendingSync: Boolean(
        saved.pendingSync ||
        scope.pendingSync ||
        (saved.pendingOps?.length ?? 0) > 0,
      ),
      daemonStatus,
      ...(daemonError ? { daemonError } : {}),
      defaultRoot,
      effectiveDefaultRoot,
      isCustomDefaultRoot,
      incomplete: true,
      assistants,
    };
  }

  #syncConfigFromSummary(
    summary: DesktopAssistantWorkspacesSummary,
    instanceId: string,
  ): void {
    const prev = this.#readScopedConfig(instanceId);
    const overrides: Record<string, AssistantWorkspaceOverrideConfig> = {};
    for (const item of summary.assistants) {
      if (!isValidOpaqueAgentId(item.agentId)) continue;
      if (item.isCustomOverride && item.customPath) {
        overrides[item.agentId] = {
          customPath: item.customPath,
          folderName: item.folderName,
        };
      } else if (item.folderName) {
        overrides[item.agentId] = {
          folderName: item.folderName,
        };
      }
    }
    this.#writeScopedConfig(instanceId, {
      ...(summary.isCustomDefaultRoot
        ? { defaultRoot: summary.effectiveDefaultRoot }
        : {}),
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      pendingSync: false,
      ...(prev.autoGrantRefs ? { autoGrantRefs: prev.autoGrantRefs } : {}),
    });
  }

  #persistScopedPatch(
    instanceId: string,
    patch: {
      readonly setDefaultRoot?: string | null;
      readonly agentId?: string;
      readonly displayName?: string;
      readonly setCustomPath?: string | null;
      readonly ownerKey?: string;
      readonly nextAutoGrantId?: string;
      readonly updateGrantRef?: boolean;
      readonly pendingSync?: boolean;
      readonly pendingOps?: readonly AssistantWorkspacePendingOp[];
    },
  ): {
    readonly previous: AssistantWorkspacesScopedConfig;
    readonly orphanedGrantIds: readonly string[];
  } {
    const previous = this.#readScopedConfig(instanceId);
    const overrides: Record<string, AssistantWorkspaceOverrideConfig> =
      reconcileOfflineFolderCollisions(previous.overrides ?? {});
    let defaultRoot = previous.defaultRoot;
    if (patch.setDefaultRoot !== undefined) {
      defaultRoot = patch.setDefaultRoot ?? undefined;
    }
    if (patch.agentId && patch.setCustomPath !== undefined) {
      const folderName = allocateOfflineFolderName(
        overrides,
        patch.agentId,
        patch.displayName,
      );
      if (patch.setCustomPath) {
        overrides[patch.agentId] = {
          customPath: patch.setCustomPath,
          folderName,
        };
      } else {
        overrides[patch.agentId] = { folderName };
      }
    }

    let autoGrantRefs = cloneAutoGrantRefs(previous.autoGrantRefs);
    let orphanedGrantIds: readonly string[] = [];
    if (patch.updateGrantRef && patch.ownerKey) {
      const updated = updateOwnerGrantRef(
        autoGrantRefs,
        patch.ownerKey,
        patch.nextAutoGrantId,
      );
      autoGrantRefs = updated.nextRefs;
      orphanedGrantIds = updated.orphanedGrantIds;
    }

    const nextPendingOps =
      patch.pendingOps !== undefined ? patch.pendingOps : previous.pendingOps;
    this.#writeScopedConfig(instanceId, {
      ...(defaultRoot ? { defaultRoot } : {}),
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      ...(patch.pendingSync !== undefined
        ? { pendingSync: patch.pendingSync }
        : previous.pendingSync
          ? { pendingSync: true }
          : {}),
      ...(nextPendingOps && nextPendingOps.length > 0
        ? { pendingOps: [...nextPendingOps] }
        : {}),
      ...(Object.keys(autoGrantRefs).length > 0 ? { autoGrantRefs } : {}),
    });
    return { previous, orphanedGrantIds };
  }

  #isGrantStillReferencedGlobally(grantId: string): boolean {
    const all = this.#options.config?.get().assistantWorkspaces;
    if (!all) return false;
    const grants = this.#options.workspaceGrants?.list?.();
    const matchedGrant = grants?.find((g) => g.grantId === grantId);
    if (matchedGrant) {
      return isAssistantAutoGrantReferencedAcrossConfig(
        all,
        matchedGrant,
        this.#platform,
      );
    }
    const entries =
      all.scoped && Object.keys(all.scoped).length > 0
        ? Object.values(all.scoped)
        : [
            {
              ...(all.autoGrantRefs
                ? { autoGrantRefs: all.autoGrantRefs }
                : {}),
            },
          ];
    for (const entry of entries) {
      if ((entry.autoGrantRefs?.[grantId]?.length ?? 0) > 0) {
        return true;
      }
    }
    return false;
  }

  async #revokeOrphanedAutoGrants(grantIds: readonly string[]): Promise<void> {
    if (!this.#options.workspaceGrants?.revokeAutoManaged) return;
    for (const grantId of grantIds) {
      if (this.#isGrantStillReferencedGlobally(grantId)) {
        continue;
      }
      await this.#options.workspaceGrants
        .revokeAutoManaged(grantId)
        .catch(() => false);
    }
  }

  /**
   * Reconciles all `assistant_workspaces` auto-managed grants across EVERY
   * persisted instance, reclaiming crash-orphaned auto-grants without ever
   * removing user-added grants or grants still used by another instance.
   */
  async reconcileAutoGrants(): Promise<readonly string[]> {
    const wg = this.#options.workspaceGrants;
    if (!wg) return [];
    if (wg.reconcileOrphanedAssistantAutoGrants) {
      return wg.reconcileOrphanedAssistantAutoGrants();
    }
    if (!wg.list || !wg.revokeAutoManaged) return [];
    const allConfig = this.#options.config?.get().assistantWorkspaces;
    const removed: string[] = [];
    for (const grant of wg.list()) {
      if (grant.managedBy !== "assistant_workspaces") continue;
      if (
        !isAssistantAutoGrantReferencedAcrossConfig(
          allConfig,
          grant,
          this.#platform,
        )
      ) {
        const revoked = await wg
          .revokeAutoManaged(grant.grantId)
          .catch(() => false);
        if (revoked) removed.push(grant.grantId);
      }
    }
    return removed;
  }

  async #pathsMatchForPlatform(a: string, b: string): Promise<boolean> {
    const normA = normalizeWorkspacePath(a, this.#platform);
    const normB = normalizeWorkspacePath(b, this.#platform);
    if (normA === normB) return true;
    const [realA, realB] = await Promise.all([
      fs.realpath(a).catch(() => a),
      fs.realpath(b).catch(() => b),
    ]);
    return (
      normalizeWorkspacePath(realA, this.#platform) ===
      normalizeWorkspacePath(realB, this.#platform)
    );
  }

  async #opMatchesSummary(
    op: AssistantWorkspacePendingOp,
    summary: DesktopAssistantWorkspacesSummary,
  ): Promise<boolean> {
    switch (op.kind) {
      case "set_default_root":
        return this.#pathsMatchForPlatform(
          summary.effectiveDefaultRoot,
          op.path,
        );
      case "reset_default_root":
        return !summary.isCustomDefaultRoot;
      case "set_custom_path": {
        const item = summary.assistants.find((a) => a.agentId === op.agentId);
        if (!item?.isCustomOverride || !item.customPath) return false;
        return this.#pathsMatchForPlatform(item.customPath, op.path);
      }
      case "clear_custom_path": {
        const item = summary.assistants.find((a) => a.agentId === op.agentId);
        return !item || !item.isCustomOverride;
      }
      case "ensure_agent":
        return summary.assistants.some((a) => a.agentId === op.agentId);
    }
  }

  async #replayPendingSyncLocked(
    reqInstanceId: string,
  ): Promise<DesktopAssistantWorkspacesSummary> {
    const scope = this.#getScope(reqInstanceId);
    if (!(await this.#isStillActiveInstance(reqInstanceId))) {
      const activeId = await this.#computeInstanceId();
      const activeScope = this.#getScope(activeId);
      return activeScope.summary ?? this.#buildOfflineSummary(activeId);
    }
    const saved = this.#readScopedConfig(reqInstanceId);
    const hasPending = Boolean(
      saved.pendingSync ||
      scope.pendingSync ||
      (saved.pendingOps?.length ?? 0) > 0,
    );
    if (!hasPending) {
      return this.#fetchLiveSummary(reqInstanceId);
    }
    if (!this.#options.requestDaemon) {
      return this.#buildOfflineSummary(
        reqInstanceId,
        "Local helper service is unavailable",
      );
    }
    const ops =
      saved.pendingOps && saved.pendingOps.length > 0
        ? [...saved.pendingOps]
        : synthesizeFallbackPendingOps(saved);
    if (ops.length === 0) {
      scope.pendingSync = false;
      this.#writeScopedConfig(reqInstanceId, {
        ...saved,
        pendingSync: false,
      });
      return this.#fetchLiveSummary(reqInstanceId);
    }

    let lastParsed: DesktopAssistantWorkspacesSummary | undefined;
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i]!;
      try {
        const res = await this.#options.requestDaemon(
          "PUT",
          "/v1/storage/assistant-workspaces/config",
          pendingOpToDaemonPayload(op),
        );
        if (!(await this.#isStillActiveInstance(reqInstanceId))) {
          const activeId = await this.#computeInstanceId();
          const activeScope = this.#getScope(activeId);
          return activeScope.summary ?? this.#buildOfflineSummary(activeId);
        }
        if (
          res.status >= 200 &&
          res.status < 300 &&
          res.body &&
          typeof res.body === "object"
        ) {
          lastParsed = this.#parseDaemonSummary(res.body, reqInstanceId);
          continue;
        }
        const errInfo = extractDaemonError(res.body, res.status);
        const remaining = ops.slice(i);
        scope.pendingSync = true;
        this.#writeScopedConfig(reqInstanceId, {
          ...saved,
          pendingSync: true,
          pendingOps: remaining,
        });
        const preserved = this.#buildOfflineSummary(
          reqInstanceId,
          errInfo.message,
          "online",
        );
        scope.summary = preserved;
        return preserved;
      } catch (err) {
        if (!(await this.#isStillActiveInstance(reqInstanceId))) {
          const activeId = await this.#computeInstanceId();
          const activeScope = this.#getScope(activeId);
          return activeScope.summary ?? this.#buildOfflineSummary(activeId);
        }
        const remaining = ops.slice(i);
        scope.pendingSync = true;
        this.#writeScopedConfig(reqInstanceId, {
          ...saved,
          pendingSync: true,
          pendingOps: remaining,
        });
        const msg =
          err instanceof Error
            ? err.message
            : "Local helper service is offline";
        const preserved = this.#buildOfflineSummary(
          reqInstanceId,
          msg,
          classifyDaemonError(err) === "offline" ? "offline" : "online",
        );
        scope.summary = preserved;
        return preserved;
      }
    }

    if (lastParsed) {
      scope.generation += 1;
      scope.confirmedRevision = Math.max(
        scope.confirmedRevision,
        lastParsed.configRevision,
      );
      scope.pendingSync = false;
      scope.summary = lastParsed;
      this.#syncConfigFromSummary(lastParsed, reqInstanceId);
      return lastParsed;
    }
    return this.#fetchLiveSummary(reqInstanceId);
  }

  async #fetchLiveSummary(
    reqInstanceId: string,
  ): Promise<DesktopAssistantWorkspacesSummary> {
    const scope = this.#getScope(reqInstanceId);
    const reqGeneration = scope.generation;
    if (!this.#options.requestDaemon) {
      return this.#buildOfflineSummary(
        reqInstanceId,
        "Local helper service is unavailable",
      );
    }
    try {
      const res = await this.#options.requestDaemon(
        "GET",
        "/v1/storage/assistant-workspaces",
      );
      if (!(await this.#isStillActiveInstance(reqInstanceId))) {
        // activeHome switched while GET was in flight; never cross-contaminate caches.
        const activeId = await this.#computeInstanceId();
        const activeScope = this.#getScope(activeId);
        return activeScope.summary ?? this.#buildOfflineSummary(activeId);
      }
      if (
        res.status >= 200 &&
        res.status < 300 &&
        res.body &&
        typeof res.body === "object"
      ) {
        const parsed = this.#parseDaemonSummary(res.body, reqInstanceId);
        const latestSaved = this.#readScopedConfig(reqInstanceId);
        if (
          scope.pendingSync ||
          latestSaved.pendingSync ||
          (latestSaved.pendingOps?.length ?? 0) > 0
        ) {
          return (
            scope.summary ??
            this.#buildOfflineSummary(reqInstanceId, undefined, "online")
          );
        }
        // Reject stale GET responses that arrived after a newer mutation or
        // carry a lower configRevision than already confirmed for this scope.
        if (
          scope.generation !== reqGeneration ||
          parsed.configRevision < scope.confirmedRevision
        ) {
          return scope.summary ?? parsed;
        }
        scope.confirmedRevision = Math.max(
          scope.confirmedRevision,
          parsed.configRevision,
        );
        scope.pendingSync = false;
        scope.summary = parsed;
        this.#syncConfigFromSummary(parsed, reqInstanceId);
        return parsed;
      }
      const errInfo = extractDaemonError(res.body, res.status);
      return this.#buildOfflineSummary(reqInstanceId, errInfo.message);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Local helper service is offline";
      return this.#buildOfflineSummary(reqInstanceId, msg);
    }
  }

  async getSummary(
    _request?: DesktopAssistantWorkspacesGetSummaryRequest,
  ): Promise<DesktopAssistantWorkspacesSummary> {
    const reqInstanceId = await this.#computeInstanceId();
    const scope = this.#getScope(reqInstanceId);
    const saved = this.#readScopedConfig(reqInstanceId);
    if (
      saved.pendingSync ||
      scope.pendingSync ||
      (saved.pendingOps?.length ?? 0) > 0
    ) {
      return this.#enqueueInstanceMutation(reqInstanceId, () =>
        this.#replayPendingSyncLocked(reqInstanceId),
      );
    }
    return this.#fetchLiveSummary(reqInstanceId);
  }

  async pickAndSetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult> {
    const picked = await this.#options.pickDirectory();
    if (!picked) {
      return { ok: false, canceled: true, code: "CANCELLED" };
    }
    let validatedPath: string;
    try {
      validatedPath = await this.#validateDirectoryPath(picked);
    } catch (err) {
      return {
        ok: false,
        code: "UNSAFE_PATH",
        message:
          err instanceof Error
            ? err.message
            : "Selected folder cannot be used as an assistant workspace",
      };
    }

    const instanceId = await this.#computeInstanceId();
    return this.#enqueueInstanceMutation(instanceId, async () => {
      if (!(await this.#isStillActiveInstance(instanceId))) {
        return {
          ok: false,
          code: "FAILED",
          message: "Active home changed before applying folder setting",
        };
      }
      let grantResult: EnsureAuthorizedPathResult | undefined;
      if (this.#options.workspaceGrants) {
        try {
          grantResult =
            await this.#options.workspaceGrants.ensureAuthorizedPath(
              validatedPath,
              { managedBy: "assistant_workspaces" },
            );
        } catch (err) {
          if (err instanceof WorkspaceGrantReadOnlyConflictError) {
            return {
              ok: false,
              code: "READ_ONLY_GRANT",
              message: err.message,
            };
          }
          return {
            ok: false,
            code: "UNSAFE_PATH",
            message:
              err instanceof Error
                ? err.message
                : "Could not authorize selected folder",
          };
        }
      }

      const autoGrantId =
        grantResult &&
        (grantResult.created ||
          grantResult.grant.managedBy === "assistant_workspaces")
          ? grantResult.grant.grantId
          : undefined;
      const { previous, orphanedGrantIds } = this.#persistScopedPatch(
        instanceId,
        {
          setDefaultRoot: validatedPath,
          ownerKey: OWNER_DEFAULT_ROOT,
          updateGrantRef: true,
          ...(autoGrantId ? { nextAutoGrantId: autoGrantId } : {}),
        },
      );
      return this.#pushConfigUpdateLocked(
        instanceId,
        { kind: "set_default_root", path: validatedPath },
        previous,
        orphanedGrantIds,
        grantResult?.created ? grantResult.grant.grantId : undefined,
      );
    });
  }

  async resetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult> {
    const instanceId = await this.#computeInstanceId();
    return this.#enqueueInstanceMutation(instanceId, async () => {
      if (!(await this.#isStillActiveInstance(instanceId))) {
        return {
          ok: false,
          code: "FAILED",
          message: "Active home changed before resetting folder setting",
        };
      }
      const defaultRoot = this.#builtInDefaultRoot();
      let grantResult: EnsureAuthorizedPathResult | undefined;
      if (this.#options.workspaceGrants) {
        await fs
          .mkdir(defaultRoot, { recursive: true, mode: 0o755 })
          .catch(() => undefined);
        try {
          grantResult =
            await this.#options.workspaceGrants.ensureAuthorizedPath(
              defaultRoot,
              { managedBy: "assistant_workspaces" },
            );
        } catch (err) {
          if (err instanceof WorkspaceGrantReadOnlyConflictError) {
            return {
              ok: false,
              code: "READ_ONLY_GRANT",
              message: err.message,
            };
          }
        }
      }
      const autoGrantId =
        grantResult &&
        (grantResult.created ||
          grantResult.grant.managedBy === "assistant_workspaces")
          ? grantResult.grant.grantId
          : undefined;
      const { previous, orphanedGrantIds } = this.#persistScopedPatch(
        instanceId,
        {
          setDefaultRoot: null,
          ownerKey: OWNER_DEFAULT_ROOT,
          updateGrantRef: true,
          ...(autoGrantId ? { nextAutoGrantId: autoGrantId } : {}),
        },
      );
      return this.#pushConfigUpdateLocked(
        instanceId,
        { kind: "reset_default_root" },
        previous,
        orphanedGrantIds,
        grantResult?.created ? grantResult.grant.grantId : undefined,
      );
    });
  }

  async pickAndSetAssistantOverride(
    request: DesktopAssistantWorkspacePickOverrideRequest,
  ): Promise<DesktopAssistantWorkspaceActionResult> {
    if (!isValidOpaqueAgentId(request.agentId)) {
      return {
        ok: false,
        code: "INVALID_AGENT_ID",
        message: "Invalid assistant identifier",
      };
    }
    const picked = await this.#options.pickDirectory();
    if (!picked) {
      return { ok: false, canceled: true, code: "CANCELLED" };
    }
    let validatedPath: string;
    try {
      validatedPath = await this.#validateDirectoryPath(picked);
    } catch (err) {
      return {
        ok: false,
        code: "UNSAFE_PATH",
        message:
          err instanceof Error
            ? err.message
            : "Selected folder cannot be used as an assistant workspace",
      };
    }

    const instanceId = await this.#computeInstanceId();
    return this.#enqueueInstanceMutation(instanceId, async () => {
      if (!(await this.#isStillActiveInstance(instanceId))) {
        return {
          ok: false,
          code: "FAILED",
          message: "Active home changed before applying folder override",
        };
      }
      let grantResult: EnsureAuthorizedPathResult | undefined;
      if (this.#options.workspaceGrants) {
        try {
          grantResult =
            await this.#options.workspaceGrants.ensureAuthorizedPath(
              validatedPath,
              { managedBy: "assistant_workspaces" },
            );
        } catch (err) {
          if (err instanceof WorkspaceGrantReadOnlyConflictError) {
            return {
              ok: false,
              code: "READ_ONLY_GRANT",
              message: err.message,
            };
          }
          return {
            ok: false,
            code: "UNSAFE_PATH",
            message:
              err instanceof Error
                ? err.message
                : "Could not authorize selected folder",
          };
        }
      }

      const autoGrantId =
        grantResult &&
        (grantResult.created ||
          grantResult.grant.managedBy === "assistant_workspaces")
          ? grantResult.grant.grantId
          : undefined;
      const { previous, orphanedGrantIds } = this.#persistScopedPatch(
        instanceId,
        {
          agentId: request.agentId,
          ...(request.displayName ? { displayName: request.displayName } : {}),
          setCustomPath: validatedPath,
          ownerKey: ownerKeyForAgent(request.agentId),
          updateGrantRef: true,
          ...(autoGrantId ? { nextAutoGrantId: autoGrantId } : {}),
        },
      );
      return this.#pushConfigUpdateLocked(
        instanceId,
        {
          kind: "set_custom_path",
          agentId: request.agentId,
          ...(request.displayName ? { displayName: request.displayName } : {}),
          path: validatedPath,
        },
        previous,
        orphanedGrantIds,
        grantResult?.created ? grantResult.grant.grantId : undefined,
      );
    });
  }

  async clearAssistantOverride(
    request: DesktopAssistantWorkspaceClearOverrideRequest,
  ): Promise<DesktopAssistantWorkspaceActionResult> {
    if (!isValidOpaqueAgentId(request.agentId)) {
      return {
        ok: false,
        code: "INVALID_AGENT_ID",
        message: "Invalid assistant identifier",
      };
    }
    const instanceId = await this.#computeInstanceId();
    return this.#enqueueInstanceMutation(instanceId, async () => {
      if (!(await this.#isStillActiveInstance(instanceId))) {
        return {
          ok: false,
          code: "FAILED",
          message: "Active home changed before clearing folder override",
        };
      }
      const { previous, orphanedGrantIds } = this.#persistScopedPatch(
        instanceId,
        {
          agentId: request.agentId,
          setCustomPath: null,
          ownerKey: ownerKeyForAgent(request.agentId),
          updateGrantRef: true,
        },
      );
      return this.#pushConfigUpdateLocked(
        instanceId,
        {
          kind: "clear_custom_path",
          agentId: request.agentId,
        },
        previous,
        orphanedGrantIds,
        undefined,
      );
    });
  }

  async #pushConfigUpdateLocked(
    instanceId: string,
    op: AssistantWorkspacePendingOp,
    previousScoped: AssistantWorkspacesScopedConfig,
    orphanedGrantIds: readonly string[],
    newlyCreatedGrantId: string | undefined,
  ): Promise<DesktopAssistantWorkspaceActionResult> {
    const scope = this.#getScope(instanceId);
    const reqGen = ++scope.generation;

    const rollbackFailure = async () => {
      this.#writeScopedConfig(instanceId, previousScoped);
      if (newlyCreatedGrantId) {
        await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
      }
    };

    const persistPending = async (msg: string) => {
      scope.pendingSync = true;
      const current = this.#readScopedConfig(instanceId);
      const nextPendingOps = coalescePendingOps(current.pendingOps, op);
      this.#writeScopedConfig(instanceId, {
        ...current,
        pendingSync: true,
        pendingOps: nextPendingOps,
      });
      await this.#revokeOrphanedAutoGrants(orphanedGrantIds);
      const offlineSummary = this.#buildOfflineSummary(instanceId, msg);
      scope.summary = offlineSummary;
      return offlineSummary;
    };

    if (!this.#options.requestDaemon) {
      const offlineSummary = await persistPending(
        "Local helper service is offline; saved for next launch",
      );
      return {
        ok: true,
        syncState: "pending_sync",
        summary: offlineSummary,
      };
    }

    const hadEarlierPending = Boolean(
      previousScoped.pendingSync ||
      scope.pendingSync ||
      (previousScoped.pendingOps?.length ?? 0) > 0,
    );
    const opsToSend = hadEarlierPending
      ? coalescePendingOps(
          previousScoped.pendingOps && previousScoped.pendingOps.length > 0
            ? previousScoped.pendingOps
            : synthesizeFallbackPendingOps(previousScoped),
          op,
        )
      : [op];

    const verifyUncertainCommit = async (
      errMessage: string,
    ): Promise<DesktopAssistantWorkspaceActionResult> => {
      try {
        const readBack = await this.#options.requestDaemon!(
          "GET",
          "/v1/storage/assistant-workspaces",
        );
        if (
          !(await this.#isStillActiveInstance(instanceId)) ||
          scope.generation !== reqGen
        ) {
          return {
            ok: false,
            code: "FAILED",
            message: "Active home changed while verifying update",
          };
        }
        if (
          readBack.status >= 200 &&
          readBack.status < 300 &&
          readBack.body &&
          typeof readBack.body === "object"
        ) {
          const verified = this.#parseDaemonSummary(readBack.body, instanceId);
          if (await this.#opMatchesSummary(op, verified)) {
            scope.confirmedRevision = Math.max(
              scope.confirmedRevision,
              verified.configRevision,
            );
            scope.pendingSync = false;
            scope.summary = verified;
            this.#syncConfigFromSummary(verified, instanceId);
            await this.#revokeOrphanedAutoGrants(orphanedGrantIds);
            return { ok: true, syncState: "synced", summary: verified };
          }
          await rollbackFailure();
          if (!previousScoped.pendingSync) {
            scope.confirmedRevision = Math.max(
              scope.confirmedRevision,
              verified.configRevision,
            );
            scope.summary = verified;
            this.#syncConfigFromSummary(verified, instanceId);
          }
          return {
            ok: false,
            code: "FAILED",
            message: errMessage,
            summary: verified,
          };
        }
      } catch {
        // Read-back also failed; outcome remains uncertain.
      }
      if (
        !(await this.#isStillActiveInstance(instanceId)) ||
        scope.generation !== reqGen
      ) {
        return {
          ok: false,
          code: "FAILED",
          message: "Active home changed while verifying update",
        };
      }
      // Do NOT blindly revoke newlyCreatedGrantId when Daemon outcome is unknown.
      const preservedSummary = await persistPending(errMessage);
      return {
        ok: false,
        code: "OUTCOME_UNKNOWN",
        syncState: "pending_sync",
        message: errMessage,
        summary: preservedSummary,
      };
    };

    try {
      let lastParsed: DesktopAssistantWorkspacesSummary | undefined;
      for (let i = 0; i < opsToSend.length; i += 1) {
        const currentOp = opsToSend[i]!;
        const payload = pendingOpToDaemonPayload(currentOp);
        if (!hadEarlierPending && i === 0 && scope.confirmedRevision > 0) {
          payload.expected_revision = scope.confirmedRevision;
        }
        const res = await this.#options.requestDaemon(
          "PUT",
          "/v1/storage/assistant-workspaces/config",
          payload,
        );
        if (
          !(await this.#isStillActiveInstance(instanceId)) ||
          scope.generation !== reqGen
        ) {
          // Active home switched while PUT was in flight; discard without
          // mutating the newly active instance.
          return {
            ok: false,
            code: "FAILED",
            message: "Active home changed during update",
          };
        }
        if (
          res.status >= 200 &&
          res.status < 300 &&
          res.body &&
          typeof res.body === "object"
        ) {
          lastParsed = this.#parseDaemonSummary(res.body, instanceId);
          scope.confirmedRevision = Math.max(
            scope.confirmedRevision,
            lastParsed.configRevision,
          );
          continue;
        }
        const errInfo = extractDaemonError(res.body, res.status);
        if (res.status >= 500) {
          return verifyUncertainCommit(errInfo.message);
        }
        await rollbackFailure();
        const mappedCode =
          errInfo.code === "invalid_agent_id"
            ? "INVALID_AGENT_ID"
            : errInfo.code === "unsafe_workspace_path"
              ? "UNSAFE_PATH"
              : errInfo.code === "CONFIG_CONFLICT" || res.status === 409
                ? "CONFIG_CONFLICT"
                : "FAILED";
        return {
          ok: false,
          code: mappedCode,
          message: errInfo.message,
        };
      }
      if (lastParsed) {
        scope.pendingSync = false;
        scope.summary = lastParsed;
        this.#syncConfigFromSummary(lastParsed, instanceId);
        await this.#revokeOrphanedAutoGrants(orphanedGrantIds);
        return { ok: true, syncState: "synced", summary: lastParsed };
      }
      return {
        ok: false,
        code: "FAILED",
        message: "Empty response from local helper service",
      };
    } catch (err) {
      if (
        !(await this.#isStillActiveInstance(instanceId)) ||
        scope.generation !== reqGen
      ) {
        return {
          ok: false,
          code: "FAILED",
          message: "Active home changed during update",
        };
      }
      if (classifyDaemonError(err) === "offline") {
        const msg =
          err instanceof Error
            ? err.message
            : "Local helper service is offline; saved for next launch";
        const offlineSummary = await persistPending(msg);
        return {
          ok: true,
          syncState: "pending_sync",
          summary: offlineSummary,
        };
      }
      const errMsg =
        err instanceof Error
          ? err.message
          : "Failed to update assistant workspace configuration";
      return verifyUncertainCommit(errMsg);
    }
  }

  async openFolder(
    request: DesktopAssistantWorkspaceOpenFolderRequest,
  ): Promise<DesktopAssistantWorkspaceOpenFolderResult> {
    const target = request.target;
    if (!ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS.includes(target)) {
      return {
        ok: false,
        code: "INVALID_TARGET",
        message: "Unknown assistant folder target",
      };
    }

    if (target === "default_root") {
      const summary = await this.getSummary();
      return this.#openVerifiedVisibleDirectory(
        summary.effectiveDefaultRoot,
        true,
      );
    }

    if (!isValidOpaqueAgentId(request.agentId)) {
      return {
        ok: false,
        code: "INVALID_AGENT_ID",
        message: "Valid assistant ID is required",
      };
    }

    if (target === "assistant_migrated") {
      const instanceId = await this.#computeInstanceId();
      const scope = this.#getScope(instanceId);
      let migratedPath: string | undefined;
      if (request.migrationId) {
        const tracked = scope.migrationDestById.get(request.migrationId);
        if (!tracked || tracked.agentId !== request.agentId) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: "No migrated folder found for this migration receipt",
          };
        }
        migratedPath = tracked.path;
      } else {
        migratedPath = scope.lastMigrationDestByAgent.get(request.agentId);
        if (!migratedPath) {
          const summary = await this.getSummary();
          const found = summary.assistants.find(
            (item) => item.agentId === request.agentId,
          );
          migratedPath = found?.legacy.lastMigratedTo;
        }
      }
      if (!migratedPath) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "No migrated folder found for this assistant",
        };
      }
      const pathImpl = this.#platform === "win32" ? path.win32 : path.posix;
      if (!pathImpl.basename(migratedPath).startsWith("Migrated-")) {
        return {
          ok: false,
          code: "UNSAFE_PATH",
          message: "Migrated destination folder name is invalid",
        };
      }
      return this.#openVerifiedVisibleDirectory(migratedPath, false);
    }

    if (target === "assistant_current") {
      const instanceId = await this.#computeInstanceId();
      const targetPath = await this.#enqueueInstanceMutation(
        instanceId,
        async (): Promise<string | null> => {
          if (!(await this.#isStillActiveInstance(instanceId))) {
            return null;
          }
          const scope = this.#getScope(instanceId);
          const agentId = request.agentId!;
          if (this.#options.requestDaemon) {
            try {
              const reqGen = ++scope.generation;
              const ensured = await this.#options.requestDaemon(
                "PUT",
                "/v1/storage/assistant-workspaces/config",
                {
                  agent_id: agentId,
                  ...(request.displayName
                    ? { display_name: request.displayName }
                    : {}),
                  ensure_agent: true,
                },
              );
              if (
                !(await this.#isStillActiveInstance(instanceId)) ||
                scope.generation !== reqGen
              ) {
                return null;
              }
              if (
                ensured.status >= 200 &&
                ensured.status < 300 &&
                ensured.body &&
                typeof ensured.body === "object"
              ) {
                const parsed = this.#parseDaemonSummary(
                  ensured.body,
                  instanceId,
                );
                scope.confirmedRevision = Math.max(
                  scope.confirmedRevision,
                  parsed.configRevision,
                );
                const latestSaved = this.#readScopedConfig(instanceId);
                if (!latestSaved.pendingSync && !scope.pendingSync) {
                  scope.summary = parsed;
                  this.#syncConfigFromSummary(parsed, instanceId);
                }
                const found = parsed.assistants.find(
                  (item) => item.agentId === agentId,
                );
                if (found?.effectivePath) {
                  return found.effectivePath;
                }
              }
            } catch {
              if (!(await this.#isStillActiveInstance(instanceId))) {
                return null;
              }
              // Fall back to offline deduplicated persisted allocation below.
            }
          }

          // Daemon offline or did not return an item: deterministically allocate
          // a collision-free folder name and PERSIST it into scoped[instanceId]
          // so two unregistered same-name assistants never collide offline.
          const saved = this.#readScopedConfig(instanceId);
          const overrides = reconcileOfflineFolderCollisions(
            saved.overrides ?? {},
          );
          const existing = overrides[agentId];
          const pathImpl = this.#platform === "win32" ? path.win32 : path.posix;
          const effectiveDefaultRoot =
            saved.defaultRoot || this.#builtInDefaultRoot();
          if (existing?.customPath) {
            return existing.customPath;
          }
          const folderName = allocateOfflineFolderName(
            overrides,
            agentId,
            request.displayName,
          );
          if (!existing || existing.folderName !== folderName) {
            overrides[agentId] = {
              ...(existing ?? {}),
              folderName,
            };
            const nextPendingOps = coalescePendingOps(saved.pendingOps, {
              kind: "ensure_agent",
              agentId,
              ...(request.displayName
                ? { displayName: request.displayName }
                : {}),
            });
            scope.pendingSync = true;
            this.#writeScopedConfig(instanceId, {
              ...saved,
              overrides,
              pendingSync: true,
              pendingOps: nextPendingOps,
            });
            scope.summary = this.#buildOfflineSummary(instanceId);
          }
          return pathImpl.join(effectiveDefaultRoot, folderName);
        },
      );
      if (!targetPath) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: "Active home changed while opening folder",
        };
      }
      return this.#openVerifiedVisibleDirectory(targetPath, true);
    }

    // target === "assistant_legacy": strictly allowlisted under <daemonStateDir>/context-views!
    const summary = await this.getSummary();
    const found = summary.assistants.find(
      (item) => item.agentId === request.agentId,
    );
    const legacyPath = found?.legacy.legacyPath;
    if (!legacyPath) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "No legacy output folder found for this assistant",
      };
    }
    return this.#openVerifiedLegacyDirectory(legacyPath);
  }

  async #openVerifiedVisibleDirectory(
    dirPath: string,
    createIfMissing: boolean,
  ): Promise<DesktopAssistantWorkspaceOpenFolderResult> {
    if (!dirPath) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Folder path unavailable",
      };
    }
    let validated: string;
    try {
      validated = await this.#validateDirectoryPath(dirPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Folder path is unsafe";
      return {
        ok: false,
        code: /symlink|reparse/i.test(msg) ? "SYMLINK_BLOCKED" : "UNSAFE_PATH",
        message: msg,
      };
    }

    try {
      const info = await fs.lstat(validated);
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          code: "SYMLINK_BLOCKED",
          message: "Refusing to open symlinked directory",
        };
      }
      if (!info.isDirectory()) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "Target is not a directory",
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (!createIfMissing) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "Folder does not exist yet",
        };
      }
      try {
        await fs.mkdir(validated, { recursive: true, mode: 0o755 });
        const post = await fs.lstat(validated);
        if (post.isSymbolicLink() || !post.isDirectory()) {
          return {
            ok: false,
            code: "SYMLINK_BLOCKED",
            message: "Created directory target is unsafe",
          };
        }
      } catch (mkErr) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: mkErr instanceof Error ? mkErr.message : String(mkErr),
        };
      }
    }

    const openErr = await this.#options.openPath(validated);
    if (openErr) {
      return { ok: false, code: "OPEN_FAILED", message: openErr };
    }
    return { ok: true, path: validated };
  }

  async #openVerifiedLegacyDirectory(
    legacyPath: string,
  ): Promise<DesktopAssistantWorkspaceOpenFolderResult> {
    const daemonStateDir = this.#options.resolveDaemonStateDir?.();
    if (!daemonStateDir) {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Daemon state directory is unavailable",
      };
    }
    const cvRoot = path.join(daemonStateDir, "context-views");
    let cvRootReal: string;
    try {
      cvRootReal = await fs.realpath(cvRoot);
    } catch {
      return {
        ok: false,
        code: "NOT_FOUND",
        message: "Legacy folder root does not exist",
      };
    }
    try {
      await verifyNoSymlinkAncestors(legacyPath, this.#platform);
      const info = await fs.lstat(legacyPath);
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          code: "SYMLINK_BLOCKED",
          message: "Refusing to open symlinked legacy folder",
        };
      }
      if (!info.isDirectory()) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "Legacy path is not a directory",
        };
      }
      const realLegacy = await fs.realpath(legacyPath);
      if (!isWithinWorkspaceGrant(cvRootReal, realLegacy, this.#platform)) {
        return {
          ok: false,
          code: "UNSAFE_PATH",
          message: "Legacy path escapes managed context directory",
        };
      }
      const openErr = await this.#options.openPath(realLegacy);
      if (openErr) {
        return { ok: false, code: "OPEN_FAILED", message: openErr };
      }
      return { ok: true, path: realLegacy };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "Legacy folder no longer exists",
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code: /symlink|reparse/i.test(msg) ? "SYMLINK_BLOCKED" : "OPEN_FAILED",
        message: msg,
      };
    }
  }

  async migrateLegacyOutputs(
    request: DesktopAssistantWorkspaceMigrateRequest,
  ): Promise<DesktopAssistantWorkspaceMigrateResult> {
    if (!isValidOpaqueAgentId(request.agentId)) {
      return {
        ok: false,
        status: "failed",
        code: "INVALID_AGENT_ID",
        message: "Invalid assistant identifier",
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errorCodes: ["INVALID_AGENT_ID"],
        errors: [],
      };
    }
    if (!this.#options.requestDaemon) {
      return {
        ok: false,
        status: "failed",
        code: "DAEMON_OFFLINE",
        message: "Local helper service is unavailable",
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errorCodes: ["DAEMON_OFFLINE"],
        errors: [],
      };
    }
    const instanceId = await this.#computeInstanceId();
    const scope = this.#getScope(instanceId);
    scope.generation += 1;
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        "/v1/storage/assistant-workspaces/migrate",
        {
          agent_id: request.agentId,
          ...(request.displayName ? { display_name: request.displayName } : {}),
          ...(request.expectedConfigRevision !== undefined
            ? { expected_config_revision: request.expectedConfigRevision }
            : {}),
          ...(request.expectedTargetPath
            ? { expected_target_path: request.expectedTargetPath }
            : {}),
        },
        { timeoutMs: 60_000 },
      );
      if (!(await this.#isStillActiveInstance(instanceId))) {
        return {
          ok: false,
          status: "failed",
          code: "FAILED",
          message: "Active home changed during migration",
          copiedFiles: 0,
          copiedBytes: 0,
          skippedItems: 0,
          errorCodes: ["FAILED"],
          errors: [],
        };
      }
      if (
        res.status >= 200 &&
        res.status < 300 &&
        res.body &&
        typeof res.body === "object"
      ) {
        const raw = res.body as RawDaemonMigrateResult;
        const errors = Array.isArray(raw.errors)
          ? raw.errors.filter((e): e is string => typeof e === "string")
          : [];
        const errorCodes = Array.isArray(raw.error_codes)
          ? raw.error_codes.filter((e): e is string => typeof e === "string")
          : errors;
        const copiedFiles = asNonNegInt(raw.copied_files);
        const copiedBytes = asNonNegInt(raw.copied_bytes);
        const skippedItems = asNonNegInt(raw.skipped_items);
        const destinationPath = asString(raw.destination_path);
        const status = parseMigrationStatus(
          raw.status,
          copiedFiles,
          Math.max(errors.length, errorCodes.length),
        );
        let migrationId: string | undefined;
        if (copiedFiles > 0 && destinationPath) {
          migrationId = this.#recordTrackedMigration(
            scope,
            request.agentId,
            destinationPath,
          );
        }
        const summary = await this.getSummary({ forceRefresh: true }).catch(
          () => undefined,
        );
        if (status === "failed") {
          const failureCode = mapMigrationFailureCode(errorCodes);
          return {
            ok: false,
            status: "failed",
            code: failureCode,
            copiedFiles,
            copiedBytes,
            skippedItems,
            errorCodes,
            errors,
            ...(summary ? { summary } : {}),
          };
        }
        return {
          ok: true,
          status,
          ...(migrationId ? { migrationId } : {}),
          ...(destinationPath ? { destinationPath } : {}),
          copiedFiles,
          copiedBytes,
          skippedItems,
          errorCodes,
          errors,
          ...(summary ? { summary } : {}),
        };
      }
      const errInfo = extractDaemonError(res.body, res.status);
      if (errInfo.code === "CONFIG_CONFLICT") {
        return {
          ok: false,
          status: "failed",
          code: "CONFIG_CONFLICT",
          message: errInfo.message,
          copiedFiles: 0,
          copiedBytes: 0,
          skippedItems: 0,
          errorCodes: ["CONFIG_CONFLICT"],
          errors: ["CONFIG_CONFLICT"],
        };
      }
      if (res.status === 409 || errInfo.code === "ASSISTANT_ACTIVE") {
        return {
          ok: false,
          status: "failed",
          code: "ASSISTANT_ACTIVE",
          message: errInfo.message,
          copiedFiles: 0,
          copiedBytes: 0,
          skippedItems: 0,
          errorCodes: ["ASSISTANT_ACTIVE"],
          errors: ["ASSISTANT_ACTIVE"],
        };
      }
      if (res.status >= 500) {
        return {
          ok: false,
          status: "failed",
          code: "OUTCOME_UNKNOWN",
          message: errInfo.message,
          copiedFiles: 0,
          copiedBytes: 0,
          skippedItems: 0,
          errorCodes: ["OUTCOME_UNKNOWN"],
          errors: ["OUTCOME_UNKNOWN"],
        };
      }
      const mappedCode =
        errInfo.code === "invalid_agent_id"
          ? "INVALID_AGENT_ID"
          : errInfo.code === "unsafe_workspace_path"
            ? "UNSAFE_PATH"
            : "FAILED";
      return {
        ok: false,
        status: "failed",
        code: mappedCode,
        message: errInfo.message,
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errorCodes: [mappedCode],
        errors: [mappedCode],
      };
    } catch (err) {
      const kind = classifyDaemonError(err);
      const code = kind === "offline" ? "DAEMON_OFFLINE" : "OUTCOME_UNKNOWN";
      const message =
        err instanceof Error ? err.message : "Migration request failed";
      return {
        ok: false,
        status: "failed",
        code,
        message,
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errorCodes: [code],
        errors: [code],
      };
    }
  }
}
