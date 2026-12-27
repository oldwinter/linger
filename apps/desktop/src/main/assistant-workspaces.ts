import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";

import {
  ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS,
  type AssistantWorkspaceMigrationStatus,
  type AssistantWorkspaceSyncErrorCode,
  type DesktopAssistantDropInboxStatus,
  type DesktopAssistantDropInboxUpdateRequest,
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
import { requestDropInbox } from "./assistant-drop-inbox.js";
import {
  ASSISTANT_WORKSPACES_MAX_PENDING_OPS,
  ASSISTANT_WORKSPACES_MAX_RETAINED_GRANTS,
  assistantWorkspacesScopedEntry,
  type AssistantWorkspaceOverrideConfig,
  type AssistantWorkspacePendingOp,
  type AssistantWorkspacesConfig,
  type AssistantWorkspacesScopedConfig,
  type ConfigStore,
  type WorkspaceGrant,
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
  readonly registered?: unknown;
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
  readonly instance_id?: unknown;
  readonly config_revision?: unknown;
  readonly default_root?: unknown;
  readonly effective_default_root?: unknown;
  readonly is_custom_default_root?: unknown;
  readonly incomplete?: unknown;
  readonly assistants?: readonly RawDaemonAssistantWorkspaceItem[];
}

export const DEFAULT_MAX_FOLDER_COLLISION_PROBES = 1024;

export class AssistantFolderAllocationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantFolderAllocationError";
  }
}

interface ConfirmedBaselineSnapshot {
  readonly hasConfirmedBaseline: boolean;
  readonly defaultRoot?: string;
  readonly overrides?: Readonly<
    Record<string, AssistantWorkspaceOverrideConfig>
  >;
}

function cloneOverridesMap(
  overrides:
    | Readonly<Record<string, AssistantWorkspaceOverrideConfig>>
    | undefined,
): Record<string, AssistantWorkspaceOverrideConfig> | undefined {
  if (!overrides) return undefined;
  const out: Record<string, AssistantWorkspaceOverrideConfig> = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (!v) continue;
    out[k] = {
      ...(v.customPath ? { customPath: v.customPath } : {}),
      ...(v.folderName ? { folderName: v.folderName } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function confirmedBaselineFromScoped(
  scoped: AssistantWorkspacesScopedConfig,
): ConfirmedBaselineSnapshot {
  if (scoped.hasConfirmedBaseline) {
    return {
      hasConfirmedBaseline: true,
      ...(scoped.confirmedDefaultRoot
        ? { defaultRoot: scoped.confirmedDefaultRoot }
        : {}),
      ...(scoped.confirmedOverrides
        ? { overrides: cloneOverridesMap(scoped.confirmedOverrides) }
        : {}),
    };
  }
  if (
    !scoped.pendingSync &&
    (!scoped.pendingOps || scoped.pendingOps.length === 0) &&
    typeof scoped.baseRevision === "number"
  ) {
    return {
      hasConfirmedBaseline: true,
      ...(scoped.defaultRoot ? { defaultRoot: scoped.defaultRoot } : {}),
      ...(scoped.overrides
        ? { overrides: cloneOverridesMap(scoped.overrides) }
        : {}),
    };
  }
  return { hasConfirmedBaseline: false };
}

function confirmedBaselineFromSummary(
  summary: DesktopAssistantWorkspacesSummary,
): ConfirmedBaselineSnapshot {
  const overrides: Record<string, AssistantWorkspaceOverrideConfig> = {};
  for (const item of summary.assistants) {
    if (!isValidOpaqueAgentId(item.agentId)) continue;
    if (item.isCustomOverride && item.customPath) {
      overrides[item.agentId] = {
        customPath: item.customPath,
        folderName: item.folderName,
      };
    } else if (item.folderName && item.registered !== false) {
      overrides[item.agentId] = { folderName: item.folderName };
    }
  }
  return {
    hasConfirmedBaseline: true,
    ...(summary.isCustomDefaultRoot
      ? { defaultRoot: summary.effectiveDefaultRoot }
      : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

function baselineFieldsFromScoped(
  scoped: AssistantWorkspacesScopedConfig,
): Pick<
  AssistantWorkspacesScopedConfig,
  "hasConfirmedBaseline" | "confirmedDefaultRoot" | "confirmedOverrides"
> {
  if (!scoped.hasConfirmedBaseline) {
    return {};
  }
  const cloned = cloneOverridesMap(scoped.confirmedOverrides);
  return {
    hasConfirmedBaseline: true,
    ...(scoped.confirmedDefaultRoot
      ? { confirmedDefaultRoot: scoped.confirmedDefaultRoot }
      : {}),
    ...(cloned ? { confirmedOverrides: cloned } : {}),
  };
}

function scopedWithConfirmedBaseline(
  base: AssistantWorkspacesScopedConfig,
  baseline: ConfirmedBaselineSnapshot,
): AssistantWorkspacesScopedConfig {
  const {
    hasConfirmedBaseline: _h,
    confirmedDefaultRoot: _r,
    confirmedOverrides: _o,
    ...rest
  } = base;
  if (!baseline.hasConfirmedBaseline) {
    return rest;
  }
  const cloned = cloneOverridesMap(baseline.overrides);
  return {
    ...rest,
    hasConfirmedBaseline: true,
    ...(baseline.defaultRoot
      ? { confirmedDefaultRoot: baseline.defaultRoot }
      : {}),
    ...(cloned ? { confirmedOverrides: cloned } : {}),
  };
}

function sameFolderNameForPlatform(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  return platform === "darwin" || platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function mapDaemonErrorCode(
  code: string,
  status: number,
): NonNullable<DesktopAssistantWorkspaceActionResult["code"]> {
  if (code === "folder_allocation_exhausted") {
    return "FOLDER_ALLOCATION_EXHAUSTED";
  }
  if (code === "INSTANCE_MISMATCH") {
    return "INSTANCE_MISMATCH";
  }
  if (code === "invalid_agent_id") {
    return "INVALID_AGENT_ID";
  }
  if (code === "unsafe_workspace_path") {
    return "UNSAFE_PATH";
  }
  if (code === "CONFIG_CONFLICT" || status === 409) {
    return "CONFIG_CONFLICT";
  }
  return "FAILED";
}

function mapSyncErrorCode(
  code: string,
  status: number,
): AssistantWorkspaceSyncErrorCode {
  if (code === "folder_allocation_exhausted") {
    return "FOLDER_ALLOCATION_EXHAUSTED";
  }
  if (code === "INSTANCE_MISMATCH") {
    return "INSTANCE_MISMATCH";
  }
  if (code === "CONFIG_CONFLICT" || status === 409) {
    return "CONFIG_CONFLICT";
  }
  if (code === "PENDING_QUEUE_FULL") {
    return "PENDING_QUEUE_FULL";
  }
  return "FAILED";
}

interface RawDaemonMigrateResult {
  readonly instance_id?: unknown;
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
  confirmedRevision: number | undefined;
  mutationInFlight: number;
  summary?: DesktopAssistantWorkspacesSummary;
  pendingSync: boolean;
  mutationChain: Promise<unknown>;
  readonly lastMigrationDestByAgent: Map<string, string>;
  readonly migrationDestById: Map<string, TrackedMigrationDestination>;
}

function updateConfirmedRevision(scope: ScopeRuntimeState, rev: number): void {
  scope.confirmedRevision =
    scope.confirmedRevision === undefined
      ? rev
      : Math.max(scope.confirmedRevision, rev);
}

function resolveMinConfirmedRevision(
  scope: ScopeRuntimeState,
  saved: AssistantWorkspacesScopedConfig,
): number | undefined {
  const persistedRev =
    saved.hasConfirmedBaseline && typeof saved.baseRevision === "number"
      ? saved.baseRevision
      : undefined;
  if (scope.confirmedRevision === undefined) return persistedRev;
  if (persistedRev === undefined) return scope.confirmedRevision;
  return Math.max(scope.confirmedRevision, persistedRev);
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
 * `config.scoped[instanceId]`. Pure extraction and cloning ONLY (never throws
 * allocation errors on persisted configs, Round 7 P2-06). When `instanceId` is
 * specified, legacy top-level fallback is permitted ONLY when `saved.instanceId`
 * explicitly equals `instanceId` so unowned top-level fields never leak onto an
 * unrelated scoped instance (Round 7 P1-02).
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
      const overrides = cloneOverridesMap(scopedEntry.overrides);
      const confirmedOv = cloneOverridesMap(scopedEntry.confirmedOverrides);
      return {
        ...(scopedEntry.defaultRoot
          ? { defaultRoot: scopedEntry.defaultRoot }
          : {}),
        ...(overrides ? { overrides } : {}),
        ...(scopedEntry.hasConfirmedBaseline
          ? { hasConfirmedBaseline: true }
          : {}),
        ...(scopedEntry.confirmedDefaultRoot
          ? { confirmedDefaultRoot: scopedEntry.confirmedDefaultRoot }
          : {}),
        ...(confirmedOv ? { confirmedOverrides: confirmedOv } : {}),
        ...(scopedEntry.pendingSync ? { pendingSync: true } : {}),
        ...(scopedEntry.hasConfirmedConflict
          ? { hasConfirmedConflict: true }
          : {}),
        ...(scopedEntry.pendingOps && scopedEntry.pendingOps.length > 0
          ? { pendingOps: [...scopedEntry.pendingOps] }
          : {}),
        ...(typeof scopedEntry.baseRevision === "number"
          ? { baseRevision: scopedEntry.baseRevision }
          : {}),
        ...(scopedEntry.autoGrantRefs
          ? { autoGrantRefs: cloneAutoGrantRefs(scopedEntry.autoGrantRefs) }
          : {}),
        ...(scopedEntry.pendingRetainedGrantIds &&
        scopedEntry.pendingRetainedGrantIds.length > 0
          ? {
              pendingRetainedGrantIds: Array.from(
                new Set(scopedEntry.pendingRetainedGrantIds.filter(Boolean)),
              ),
            }
          : {}),
      };
    }
    if (!hasScoped && saved.instanceId === instanceId) {
      const overrides = cloneOverridesMap(saved.overrides);
      return {
        ...(saved.defaultRoot ? { defaultRoot: saved.defaultRoot } : {}),
        ...(overrides ? { overrides } : {}),
        ...(saved.pendingSync ? { pendingSync: true } : {}),
        ...(saved.autoGrantRefs
          ? { autoGrantRefs: cloneAutoGrantRefs(saved.autoGrantRefs) }
          : {}),
      };
    }
    return {};
  }
  if (!hasScoped) {
    const overrides = cloneOverridesMap(saved.overrides);
    return {
      ...(saved.defaultRoot ? { defaultRoot: saved.defaultRoot } : {}),
      ...(overrides ? { overrides } : {}),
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
  readonly resolveRealPath?: (targetPath: string) => Promise<string>;
  readonly maxFolderCollisionProbes?: number;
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

function samePlatformPath(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  let normLeft = normalizeWorkspacePath(left, platform);
  let normRight = normalizeWorkspacePath(right, platform);
  if (platform === "darwin") {
    const stripPrivateAlias = (p: string): string => {
      if (p.startsWith("/private/var/") || p === "/private/var") {
        return p.slice("/private".length);
      }
      if (p.startsWith("/private/tmp/") || p === "/private/tmp") {
        return p.slice("/private".length);
      }
      return p;
    };
    normLeft = stripPrivateAlias(normLeft);
    normRight = stripPrivateAlias(normRight);
  }
  return platform === "darwin" || platform === "win32"
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

function folderCollidesWithOtherCustomPath(
  overrides: Readonly<Record<string, AssistantWorkspaceOverrideConfig>>,
  agentId: string,
  candFolder: string,
  effectiveRoot: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!effectiveRoot) return false;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const candPath = pathImpl.join(effectiveRoot, candFolder);
  for (const [otherId, other] of Object.entries(overrides)) {
    if (otherId === agentId || !other.customPath) continue;
    if (samePlatformPath(other.customPath, candPath, platform)) {
      return true;
    }
  }
  return false;
}

function pickUnclaimedOfflineFolderName(
  base: string,
  agentId: string,
  isClaimed: (cand: string) => boolean,
  maxProbes: number = DEFAULT_MAX_FOLDER_COLLISION_PROBES,
): string {
  const limit = maxProbes > 0 ? maxProbes : DEFAULT_MAX_FOLDER_COLLISION_PROBES;
  for (let hashLen = 6; hashLen <= 16; hashLen += 2) {
    const suffix = `-${stableShortAgentHash(agentId, hashLen)}`;
    const trimmedBase =
      truncateFolderName(
        base,
        MAX_FOLDER_RUNES - suffix.length,
        MAX_FOLDER_UTF8_BYTES - suffix.length,
      ).replace(/^[.\s]+|[.\s]+$/gu, "") || "Assistant";
    const cand = `${trimmedBase}${suffix}`;
    if (sanitizeOfflineFolderName(cand) === cand && !isClaimed(cand)) {
      return cand;
    }
  }
  for (let seq = 2; seq <= limit; seq += 1) {
    const suffix = `-${seq}`;
    const trimmedBase =
      truncateFolderName(
        base,
        MAX_FOLDER_RUNES - suffix.length,
        MAX_FOLDER_UTF8_BYTES - suffix.length,
      ).replace(/^[.\s]+|[.\s]+$/gu, "") || "Assistant";
    const cand = `${trimmedBase}${suffix}`;
    if (sanitizeOfflineFolderName(cand) === cand && !isClaimed(cand)) {
      return cand;
    }
  }
  throw new AssistantFolderAllocationError(
    "Could not allocate a non-colliding assistant folder name",
  );
}

/**
 * Guarantees no two distinct `agentId`s share the same case-folded folder name
 * or collide with another assistant's `customPath` under `effectiveRoot` in
 * offline config, deterministically probing hash suffixes then bounded
 * sequential numbers and NEVER returning an already-claimed folder name (F12).
 */
export function reconcileOfflineFolderCollisions(
  overrides: Readonly<Record<string, AssistantWorkspaceOverrideConfig>>,
  effectiveRoot?: string,
  platform: NodeJS.Platform = process.platform,
  maxProbes: number = DEFAULT_MAX_FOLDER_COLLISION_PROBES,
): Record<string, AssistantWorkspaceOverrideConfig> {
  const out: Record<string, AssistantWorkspaceOverrideConfig> = {};
  const ids = Object.keys(overrides)
    .filter((id) => isValidOpaqueAgentId(id))
    .sort();
  const claimed = new Map<string, string>();
  const needsRename: string[] = [];

  // Two-phase reconciliation (P1-09):
  // Phase 1 claims EVERY valid non-colliding persisted folder name across all
  // sorted agents so renaming an earlier-sorted colliding agent can NEVER steal
  // a later-sorted agent's existing valid folder (e.g. "Analyst-2").
  for (const agentId of ids) {
    const entry = overrides[agentId]!;
    if (!entry.folderName) {
      out[agentId] = { ...entry };
      continue;
    }
    const key = entry.folderName.toLowerCase();
    const owner = claimed.get(key);
    const customCollision = folderCollidesWithOtherCustomPath(
      overrides,
      agentId,
      entry.folderName,
      effectiveRoot,
      platform,
    );
    if ((!owner || owner === agentId) && !customCollision) {
      claimed.set(key, agentId);
      out[agentId] = { ...entry };
      continue;
    }
    needsRename.push(agentId);
  }

  // Phase 2 allocates non-colliding replacements ONLY for colliding agents
  // against the complete claimed map + all custom paths.
  for (const agentId of needsRename) {
    const entry = overrides[agentId]!;
    const base = sanitizeOfflineFolderName(entry.folderName);
    const chosen = pickUnclaimedOfflineFolderName(
      base,
      agentId,
      (cand) =>
        claimed.has(cand.toLowerCase()) ||
        folderCollidesWithOtherCustomPath(
          overrides,
          agentId,
          cand,
          effectiveRoot,
          platform,
        ),
      maxProbes,
    );
    claimed.set(chosen.toLowerCase(), agentId);
    out[agentId] = { ...entry, folderName: chosen };
  }
  return out;
}

function allocateOfflineFolderName(
  overrides: Readonly<Record<string, AssistantWorkspaceOverrideConfig>>,
  agentId: string,
  displayName?: string,
  effectiveRoot?: string,
  platform: NodeJS.Platform = process.platform,
  maxProbes: number = DEFAULT_MAX_FOLDER_COLLISION_PROBES,
): string {
  const reconciled = reconcileOfflineFolderCollisions(
    overrides,
    effectiveRoot,
    platform,
    maxProbes,
  );
  const claimedByOther = (cand: string): boolean => {
    const lower = cand.toLowerCase();
    for (const [otherId, entry] of Object.entries(reconciled)) {
      if (otherId === agentId) continue;
      if (entry.folderName && entry.folderName.toLowerCase() === lower) {
        return true;
      }
    }
    return folderCollidesWithOtherCustomPath(
      reconciled,
      agentId,
      cand,
      effectiveRoot,
      platform,
    );
  };

  const existingFolder = reconciled[agentId]?.folderName;
  if (existingFolder && !claimedByOther(existingFolder)) {
    return existingFolder;
  }

  const base = sanitizeOfflineFolderName(displayName ?? agentId);
  if (!claimedByOther(base)) {
    return base;
  }
  return pickUnclaimedOfflineFolderName(
    base,
    agentId,
    claimedByOther,
    maxProbes,
  );
}

/**
 * Synchronizes `allocatedFolderName` on queued per-agent operations whenever
 * offline collision reconciliation renames a folder (e.g. after changing
 * defaultRoot onto a directory holding another assistant's customPath, F6).
 * Returns a map from each returned op back to its original pre-sync op so
 * partial-success rollback still matches exact prior op identities (P1-05).
 */
function syncPendingOpsAllocatedFolders(
  ops: readonly AssistantWorkspacePendingOp[] | undefined,
  reconciledOverrides: Readonly<
    Record<string, AssistantWorkspaceOverrideConfig>
  >,
): {
  readonly ops: AssistantWorkspacePendingOp[];
  readonly priorOpByUpdated: Map<
    AssistantWorkspacePendingOp,
    AssistantWorkspacePendingOp
  >;
} {
  const priorOpByUpdated = new Map<
    AssistantWorkspacePendingOp,
    AssistantWorkspacePendingOp
  >();
  if (!ops || ops.length === 0) {
    return { ops: [], priorOpByUpdated };
  }
  const updated: AssistantWorkspacePendingOp[] = ops.map((op) => {
    if (
      op.kind === "ensure_agent" ||
      op.kind === "set_custom_path" ||
      op.kind === "clear_custom_path"
    ) {
      const reconciledFolder = reconciledOverrides[op.agentId]?.folderName;
      if (reconciledFolder && reconciledFolder !== op.allocatedFolderName) {
        const nextOp: AssistantWorkspacePendingOp = {
          ...op,
          allocatedFolderName: reconciledFolder,
        };
        priorOpByUpdated.set(nextOp, op);
        return nextOp;
      }
    }
    priorOpByUpdated.set(op, op);
    return op;
  });
  return { ops: updated, priorOpByUpdated };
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
  if (errorCodes.includes("METADATA_SAVE_FAILED")) {
    return "METADATA_SAVE_FAILED";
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
  let enrichedNextOp = nextOp;
  if (
    nextOp.kind === "set_custom_path" ||
    nextOp.kind === "clear_custom_path"
  ) {
    const priorForAgent = list.find(
      (op) =>
        (op.kind === "ensure_agent" ||
          op.kind === "set_custom_path" ||
          op.kind === "clear_custom_path") &&
        op.agentId === nextOp.agentId,
    );
    if (
      priorForAgent &&
      (priorForAgent.kind === "ensure_agent" ||
        priorForAgent.kind === "set_custom_path" ||
        priorForAgent.kind === "clear_custom_path")
    ) {
      enrichedNextOp = {
        ...nextOp,
        ...(!nextOp.displayName && priorForAgent.displayName
          ? { displayName: priorForAgent.displayName }
          : {}),
        ...(!nextOp.allocatedFolderName && priorForAgent.allocatedFolderName
          ? { allocatedFolderName: priorForAgent.allocatedFolderName }
          : {}),
      };
    }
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
    enrichedNextOp,
  ];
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
        ...(op.allocatedFolderName
          ? { preferred_folder_name: op.allocatedFolderName }
          : {}),
        set_custom_path: op.path,
      };
    case "clear_custom_path":
      return {
        agent_id: op.agentId,
        ...(op.displayName ? { display_name: op.displayName } : {}),
        ...(op.allocatedFolderName
          ? { preferred_folder_name: op.allocatedFolderName }
          : {}),
        clear_custom_path: true,
      };
    case "ensure_agent":
      return {
        agent_id: op.agentId,
        ...(op.displayName ? { display_name: op.displayName } : {}),
        ...(op.allocatedFolderName
          ? { preferred_folder_name: op.allocatedFolderName }
          : {}),
        ensure_agent: true,
      };
  }
}

/**
 * Reconstructs desired scoped `defaultRoot` and `overrides` when rolling back
 * a failed new op after an earlier prefix succeeded: starts from the confirmed
 * Daemon `baseSummary` and re-applies fields belonging to `remainingPriorOps`
 * from `previousScoped` so superseded offline edits (e.g. Y1) are never lost.
 */
function buildOverlayScopedFromRemainingOps(
  baseSummary: DesktopAssistantWorkspacesSummary,
  remainingPriorOps: readonly AssistantWorkspacePendingOp[],
  previousScoped: AssistantWorkspacesScopedConfig,
): {
  readonly defaultRoot?: string;
  readonly overrides?: Record<string, AssistantWorkspaceOverrideConfig>;
} {
  let defaultRoot: string | undefined = baseSummary.isCustomDefaultRoot
    ? baseSummary.effectiveDefaultRoot
    : undefined;
  const overrides: Record<string, AssistantWorkspaceOverrideConfig> = {};
  for (const item of baseSummary.assistants) {
    if (!isValidOpaqueAgentId(item.agentId)) continue;
    if (item.isCustomOverride && item.customPath) {
      overrides[item.agentId] = {
        customPath: item.customPath,
        folderName: item.folderName,
      };
    } else if (item.folderName && item.registered !== false) {
      overrides[item.agentId] = { folderName: item.folderName };
    }
  }
  for (const op of remainingPriorOps) {
    switch (op.kind) {
      case "set_default_root":
        defaultRoot = op.path;
        break;
      case "reset_default_root":
        defaultRoot = undefined;
        break;
      case "set_custom_path": {
        const prevEntry = previousScoped.overrides?.[op.agentId];
        const folderName =
          op.allocatedFolderName ??
          prevEntry?.folderName ??
          overrides[op.agentId]?.folderName;
        overrides[op.agentId] = {
          customPath: op.path,
          ...(folderName ? { folderName } : {}),
        };
        break;
      }
      case "clear_custom_path": {
        const prevEntry = previousScoped.overrides?.[op.agentId];
        const folderName =
          op.allocatedFolderName ??
          prevEntry?.folderName ??
          overrides[op.agentId]?.folderName;
        if (folderName) {
          overrides[op.agentId] = { folderName };
        } else {
          delete overrides[op.agentId];
        }
        break;
      }
      case "ensure_agent": {
        const prevEntry = previousScoped.overrides?.[op.agentId];
        const folderName =
          op.allocatedFolderName ??
          prevEntry?.folderName ??
          overrides[op.agentId]?.folderName;
        if (folderName) {
          overrides[op.agentId] = {
            ...(overrides[op.agentId] ?? {}),
            folderName,
          };
        }
        break;
      }
    }
  }
  return {
    ...(defaultRoot ? { defaultRoot } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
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
        confirmedRevision: undefined,
        mutationInFlight: 0,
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
    const wrapped = async (): Promise<T> => {
      scope.mutationInFlight += 1;
      scope.generation += 1;
      try {
        return await fn();
      } finally {
        scope.mutationInFlight = Math.max(0, scope.mutationInFlight - 1);
        scope.generation += 1;
      }
    };
    const run = scope.mutationChain.then(wrapped, wrapped);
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

  #tryWriteScopedConfig(
    instanceId: string,
    entry: AssistantWorkspacesScopedConfig,
  ):
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code:
          | "PENDING_QUEUE_FULL"
          | "FOLDER_ALLOCATION_EXHAUSTED"
          | "FAILED";
        readonly message: string;
      } {
    const configStore = this.#options.config;
    if (!configStore) return { ok: true };
    const prevAll = configStore.get().assistantWorkspaces;
    const effectiveRoot = entry.defaultRoot || this.#builtInDefaultRoot();
    const maxProbes =
      this.#options.maxFolderCollisionProbes ??
      DEFAULT_MAX_FOLDER_COLLISION_PROBES;
    let cleanOverrides:
      | Record<string, AssistantWorkspaceOverrideConfig>
      | undefined;
    try {
      cleanOverrides = entry.overrides
        ? reconcileOfflineFolderCollisions(
            entry.overrides,
            effectiveRoot,
            this.#platform,
            maxProbes,
          )
        : undefined;
    } catch (err) {
      if (err instanceof AssistantFolderAllocationError) {
        return {
          ok: false,
          code: "FOLDER_ALLOCATION_EXHAUSTED",
          message: err.message,
        };
      }
      throw err;
    }
    const cleanConfirmedOverrides = cloneOverridesMap(entry.confirmedOverrides);
    const cleanRefs = entry.autoGrantRefs
      ? cloneAutoGrantRefs(entry.autoGrantRefs)
      : undefined;
    const cleanPendingOps =
      entry.pendingOps && entry.pendingOps.length > 0
        ? [...entry.pendingOps]
        : undefined;
    const hasCleanPending = Boolean(
      cleanPendingOps && cleanPendingOps.length > 0,
    );
    const cleanRetainedGrants =
      entry.pendingRetainedGrantIds && entry.pendingRetainedGrantIds.length > 0
        ? Array.from(new Set(entry.pendingRetainedGrantIds.filter(Boolean)))
        : undefined;
    if (
      (cleanPendingOps?.length ?? 0) > ASSISTANT_WORKSPACES_MAX_PENDING_OPS ||
      (cleanRetainedGrants?.length ?? 0) >
        ASSISTANT_WORKSPACES_MAX_RETAINED_GRANTS
    ) {
      return {
        ok: false,
        code: "PENDING_QUEUE_FULL",
        message:
          "Too many unsynced folder changes are waiting. Reconnect and refresh before making more changes.",
      };
    }
    const cleanEntry: AssistantWorkspacesScopedConfig = {
      ...(entry.defaultRoot ? { defaultRoot: entry.defaultRoot } : {}),
      ...(cleanOverrides && Object.keys(cleanOverrides).length > 0
        ? { overrides: cleanOverrides }
        : {}),
      ...(entry.hasConfirmedBaseline ? { hasConfirmedBaseline: true } : {}),
      ...(entry.confirmedDefaultRoot
        ? { confirmedDefaultRoot: entry.confirmedDefaultRoot }
        : {}),
      ...(cleanConfirmedOverrides
        ? { confirmedOverrides: cleanConfirmedOverrides }
        : {}),
      // Strict modern invariant (Round 6): `pendingSync: true` ONLY coexists
      // with non-empty `pendingOps`. Empty queues NEVER persist pendingSync: true.
      ...(hasCleanPending
        ? { pendingSync: true, pendingOps: cleanPendingOps }
        : {}),
      ...(entry.hasConfirmedConflict ? { hasConfirmedConflict: true } : {}),
      ...(typeof entry.baseRevision === "number"
        ? { baseRevision: entry.baseRevision }
        : {}),
      ...(cleanRefs && Object.keys(cleanRefs).length > 0
        ? { autoGrantRefs: cleanRefs }
        : {}),
      ...(hasCleanPending && cleanRetainedGrants
        ? { pendingRetainedGrantIds: cleanRetainedGrants }
        : {}),
    };
    // Validate the new scoped entry BEFORE touching ConfigStore so a schema
    // overflow can NEVER trigger Zod `.catch(undefined)` and wipe all instances (P1-07).
    const parsedEntry = assistantWorkspacesScopedEntry.safeParse(cleanEntry);
    if (!parsedEntry.success) {
      return {
        ok: false,
        code: "PENDING_QUEUE_FULL",
        message:
          "Folder configuration update exceeded storage limits. Reconnect and refresh before making more changes.",
      };
    }
    const nextScoped: Record<string, AssistantWorkspacesScopedConfig> = {
      ...(prevAll?.scoped ?? {}),
    };
    // Preserve any pre-scoped top-level entry under its original instanceId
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
        ...(prevAll.autoGrantRefs
          ? { autoGrantRefs: cloneAutoGrantRefs(prevAll.autoGrantRefs) }
          : {}),
      };
    }
    nextScoped[instanceId] = parsedEntry.data;
    // Never write a mutable global top-level copy that could leak one
    // activeHome's settings into another instance on daemon restart/rewrite.
    const next: AssistantWorkspacesConfig = {
      scoped: nextScoped,
    };
    configStore.update({ assistantWorkspaces: next });
    return { ok: true };
  }

  #writeScopedConfig(
    instanceId: string,
    entry: AssistantWorkspacesScopedConfig,
  ): void {
    this.#tryWriteScopedConfig(instanceId, entry);
  }

  #daemonHeaders(instanceId: string): Readonly<Record<string, string>> {
    return { "X-Linger-Assistant-Instance-ID": instanceId };
  }

  #responseMatchesInstance(
    raw: { readonly instance_id?: unknown },
    expectedInstanceId: string,
  ): boolean {
    const reported = asString(raw.instance_id);
    if (expectedInstanceId) {
      // Instanced Desktop MUST require an explicit matching non-empty
      // instance_id from Daemon so an older/uninstanced Daemon can NEVER
      // pollute this instance's config or receipts (P1-02).
      return Boolean(reported) && reported === expectedInstanceId;
    }
    return !reported;
  }

  #parseDaemonSummary(
    raw: RawDaemonAssistantWorkspacesSummary,
    instanceId: string,
  ): DesktopAssistantWorkspacesSummary {
    const reportedInstanceId = asString(raw.instance_id);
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
        ...(typeof entry.registered === "boolean"
          ? { registered: entry.registered }
          : {}),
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
      instanceId: reportedInstanceId || instanceId,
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
    syncErrorCode?: AssistantWorkspaceSyncErrorCode,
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
    const maxProbes =
      this.#options.maxFolderCollisionProbes ??
      DEFAULT_MAX_FOLDER_COLLISION_PROBES;
    const rawOverrides = saved.overrides ?? {};
    let effectiveSyncErrorCode = syncErrorCode;
    // Preserve persisted CONFIG_CONFLICT over generic non-blocking errors
    // (including FAILED from HTTP 202 / HTTP 500, DAEMON_OFFLINE, OUTCOME_UNKNOWN,
    // or absent code), while keeping more specific blocking error codes
    // (INSTANCE_MISMATCH / FOLDER_ALLOCATION_EXHAUSTED / PENDING_QUEUE_FULL)
    // intact (Round 12 R12-1).
    if (
      saved.hasConfirmedConflict &&
      effectiveSyncErrorCode !== "INSTANCE_MISMATCH" &&
      effectiveSyncErrorCode !== "FOLDER_ALLOCATION_EXHAUSTED" &&
      effectiveSyncErrorCode !== "PENDING_QUEUE_FULL"
    ) {
      effectiveSyncErrorCode = "CONFIG_CONFLICT";
    }
    const unavailableAgentIds = new Set<string>();
    let overrides: Record<string, AssistantWorkspaceOverrideConfig>;
    try {
      overrides = reconcileOfflineFolderCollisions(
        rawOverrides,
        effectiveDefaultRoot,
        this.#platform,
        maxProbes,
      );
    } catch (err) {
      if (!(err instanceof AssistantFolderAllocationError)) {
        throw err;
      }
      // Never silently return a colliding folder path when candidates are
      // exhausted (P2-06): keep non-colliding entries intact and mark only
      // exhausted entries as `allocationUnavailable: true`.
      effectiveSyncErrorCode = "FOLDER_ALLOCATION_EXHAUSTED";
      overrides = {};
      const ids = Object.keys(rawOverrides)
        .filter((id) => isValidOpaqueAgentId(id))
        .sort();
      const claimed = new Map<string, string>();
      const needsRename: string[] = [];
      for (const id of ids) {
        const entry = rawOverrides[id]!;
        if (!entry.folderName) {
          overrides[id] = { ...entry };
          continue;
        }
        const key = entry.folderName.toLowerCase();
        const owner = claimed.get(key);
        const customCollision = folderCollidesWithOtherCustomPath(
          rawOverrides,
          id,
          entry.folderName,
          effectiveDefaultRoot,
          this.#platform,
        );
        if ((!owner || owner === id) && !customCollision) {
          claimed.set(key, id);
          overrides[id] = { ...entry };
        } else {
          needsRename.push(id);
        }
      }
      for (const id of needsRename) {
        const entry = rawOverrides[id]!;
        const base = sanitizeOfflineFolderName(entry.folderName);
        try {
          const chosen = pickUnclaimedOfflineFolderName(
            base,
            id,
            (cand) =>
              claimed.has(cand.toLowerCase()) ||
              folderCollidesWithOtherCustomPath(
                rawOverrides,
                id,
                cand,
                effectiveDefaultRoot,
                this.#platform,
              ),
            maxProbes,
          );
          claimed.set(chosen.toLowerCase(), id);
          overrides[id] = { ...entry, folderName: chosen };
        } catch {
          unavailableAgentIds.add(id);
          overrides[id] = {
            ...(entry.customPath ? { customPath: entry.customPath } : {}),
          };
        }
      }
    }
    const assistants: DesktopAssistantWorkspaceItem[] = [];
    for (const [agentId, entry] of Object.entries(overrides)) {
      if (!isValidOpaqueAgentId(agentId)) continue;
      let folderName = entry.folderName ?? "";
      let allocationUnavailable = unavailableAgentIds.has(agentId);
      if (!allocationUnavailable && !folderName) {
        try {
          folderName = allocateOfflineFolderName(
            overrides,
            agentId,
            undefined,
            effectiveDefaultRoot,
            this.#platform,
            maxProbes,
          );
        } catch (err) {
          if (err instanceof AssistantFolderAllocationError) {
            allocationUnavailable = true;
            folderName = "";
            effectiveSyncErrorCode = "FOLDER_ALLOCATION_EXHAUSTED";
          } else {
            throw err;
          }
        }
      }
      const isCustomOverride = Boolean(entry.customPath);
      const effectivePath = entry.customPath
        ? entry.customPath
        : allocationUnavailable || !folderName
          ? ""
          : pathImpl.join(effectiveDefaultRoot, folderName);
      assistants.push({
        agentId,
        folderName,
        ...(allocationUnavailable ? { allocationUnavailable: true } : {}),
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
      configRevision: scope.confirmedRevision ?? saved.baseRevision ?? 0,
      hasPendingSync: (saved.pendingOps?.length ?? 0) > 0,
      ...(effectiveSyncErrorCode
        ? { syncErrorCode: effectiveSyncErrorCode }
        : {}),
      daemonStatus,
      ...(daemonError ? { daemonError } : {}),
      defaultRoot,
      effectiveDefaultRoot,
      isCustomDefaultRoot,
      incomplete: true,
      assistants,
    };
  }

  async #computeAutoGrantRefsFromSummary(
    summary: DesktopAssistantWorkspacesSummary,
  ): Promise<{
    readonly computed: boolean;
    readonly nextRefs: Record<string, string[]> | undefined;
  }> {
    const wg = this.#options.workspaceGrants;
    if (!wg?.list) {
      return { computed: false, nextRefs: undefined };
    }
    const resolveReal =
      this.#options.resolveRealPath ?? ((p: string) => fs.realpath(p));
    const autoGrants = await Promise.all(
      wg
        .list()
        .filter((g) => g.managedBy === "assistant_workspaces")
        .map(async (grant) => ({
          grantId: grant.grantId,
          normPath: normalizeWorkspacePath(grant.path, this.#platform),
          normRealPath: normalizeWorkspacePath(
            await resolveReal(grant.path).catch(() => grant.path),
            this.#platform,
          ),
        })),
    );
    const nextRefs: Record<string, string[]> = {};
    const addOwner = (grantId: string, ownerKey: string) => {
      const arr = nextRefs[grantId] ?? [];
      if (!arr.includes(ownerKey)) {
        arr.push(ownerKey);
        nextRefs[grantId] = arr;
      }
    };
    const matchTargetPath = async (targetPath: string, ownerKey: string) => {
      const normTarget = normalizeWorkspacePath(targetPath, this.#platform);
      const normRealTarget = normalizeWorkspacePath(
        await resolveReal(targetPath).catch(() => targetPath),
        this.#platform,
      );
      for (const grant of autoGrants) {
        if (
          normTarget === grant.normPath ||
          isWithinWorkspaceGrant(grant.normPath, normTarget, this.#platform) ||
          normRealTarget === grant.normRealPath ||
          isWithinWorkspaceGrant(
            grant.normRealPath,
            normRealTarget,
            this.#platform,
          )
        ) {
          addOwner(grant.grantId, ownerKey);
        }
      }
    };

    if (summary.effectiveDefaultRoot) {
      await matchTargetPath(summary.effectiveDefaultRoot, OWNER_DEFAULT_ROOT);
    }
    for (const item of summary.assistants) {
      if (
        isValidOpaqueAgentId(item.agentId) &&
        item.isCustomOverride &&
        item.customPath
      ) {
        await matchTargetPath(item.customPath, ownerKeyForAgent(item.agentId));
      }
    }

    return {
      computed: true,
      nextRefs: Object.keys(nextRefs).length > 0 ? nextRefs : undefined,
    };
  }

  #commitConfirmedSummarySync(
    summary: DesktopAssistantWorkspacesSummary,
    instanceId: string,
    grantCalc: {
      readonly computed: boolean;
      readonly nextRefs: Record<string, string[]> | undefined;
    },
  ):
    | { readonly ok: true; readonly lostGrantIds: readonly string[] }
    | {
        readonly ok: false;
        readonly code:
          | "PENDING_QUEUE_FULL"
          | "FOLDER_ALLOCATION_EXHAUSTED"
          | "FAILED";
        readonly message: string;
      } {
    const prev = this.#readScopedConfig(instanceId);
    const overrides: Record<string, AssistantWorkspaceOverrideConfig> = {};
    for (const item of summary.assistants) {
      if (!isValidOpaqueAgentId(item.agentId)) continue;
      if (item.isCustomOverride && item.customPath) {
        overrides[item.agentId] = {
          customPath: item.customPath,
          folderName: item.folderName,
        };
      } else if (item.folderName && item.registered !== false) {
        overrides[item.agentId] = {
          folderName: item.folderName,
        };
      }
    }
    const nextRefs = grantCalc.computed
      ? grantCalc.nextRefs
      : prev.autoGrantRefs
        ? cloneAutoGrantRefs(prev.autoGrantRefs)
        : undefined;
    const lostGrantIds: string[] = [];
    if (grantCalc.computed && prev.autoGrantRefs) {
      for (const grantId of Object.keys(prev.autoGrantRefs)) {
        if (!nextRefs || !(grantId in nextRefs)) {
          lostGrantIds.push(grantId);
        }
      }
    }
    const hasOverrides = Object.keys(overrides).length > 0;
    const confirmedOverrides = hasOverrides
      ? cloneOverridesMap(overrides)
      : undefined;
    const writeRes = this.#tryWriteScopedConfig(instanceId, {
      ...(summary.isCustomDefaultRoot
        ? { defaultRoot: summary.effectiveDefaultRoot }
        : {}),
      ...(hasOverrides ? { overrides } : {}),
      hasConfirmedBaseline: true,
      ...(summary.isCustomDefaultRoot
        ? { confirmedDefaultRoot: summary.effectiveDefaultRoot }
        : {}),
      ...(confirmedOverrides ? { confirmedOverrides } : {}),
      // Persist confirmed configRevision (including 0) across restarts so
      // subsequent offline edits or direct ensure_agent never omit expected_revision (P1-02).
      baseRevision: summary.configRevision,
      ...(nextRefs ? { autoGrantRefs: nextRefs } : {}),
    });
    if (!writeRes.ok) {
      return writeRes;
    }
    return { ok: true, lostGrantIds };
  }

  async #syncConfigFromSummary(
    summary: DesktopAssistantWorkspacesSummary,
    instanceId: string,
  ): Promise<readonly string[]> {
    // Rebuild this instance's autoGrantRefs from the confirmed live summary so
    // externally cleared assistant overrides release stale grant references and
    // allow userAccess: "read_only" grants to downgrade back to read_only (F8).
    const grantCalc = await this.#computeAutoGrantRefsFromSummary(summary);
    const commitRes = this.#commitConfirmedSummarySync(
      summary,
      instanceId,
      grantCalc,
    );
    return commitRes.ok ? commitRes.lostGrantIds : [];
  }

  /**
   * Atomically writes the complete write-ahead pending record BEFORE sending
   * any PUT request: target path, updated `autoGrantRefs`, `pendingSync: true`,
   * `pendingOps`, `baseRevision`, last confirmed baseline, and
   * `pendingRetainedGrantIds` (retaining old grants until Daemon confirms).
   * Rejects with `PENDING_QUEUE_FULL` or `FOLDER_ALLOCATION_EXHAUSTED` without
   * mutating ConfigStore if capacity or folder-collision bounds are exceeded.
   */
  #stageWriteAheadPatch(
    instanceId: string,
    op: AssistantWorkspacePendingOp,
    patch: {
      readonly setDefaultRoot?: string | null;
      readonly agentId?: string;
      readonly displayName?: string;
      readonly setCustomPath?: string | null;
      readonly ownerKey?: string;
      readonly nextAutoGrantId?: string;
      readonly updateGrantRef?: boolean;
    },
  ):
    | {
        readonly ok: true;
        readonly previous: AssistantWorkspacesScopedConfig;
        readonly staged: AssistantWorkspacesScopedConfig;
        readonly finalOp: AssistantWorkspacePendingOp;
        readonly priorOpByUpdated: Map<
          AssistantWorkspacePendingOp,
          AssistantWorkspacePendingOp
        >;
        readonly orphanedGrantIds: readonly string[];
        readonly allRetainedOnPending: readonly string[];
      }
    | {
        readonly ok: false;
        readonly code:
          | "PENDING_QUEUE_FULL"
          | "FOLDER_ALLOCATION_EXHAUSTED"
          | "FAILED";
        readonly message: string;
      } {
    const previous = this.#readScopedConfig(instanceId);
    const scope = this.#getScope(instanceId);
    const maxProbes =
      this.#options.maxFolderCollisionProbes ??
      DEFAULT_MAX_FOLDER_COLLISION_PROBES;
    let defaultRoot = previous.defaultRoot;
    if (patch.setDefaultRoot !== undefined) {
      defaultRoot = patch.setDefaultRoot ?? undefined;
    }
    const effectiveRoot = defaultRoot || this.#builtInDefaultRoot();
    let overrides: Record<string, AssistantWorkspaceOverrideConfig>;
    let finalOp = op;
    try {
      overrides = reconcileOfflineFolderCollisions(
        previous.overrides ?? {},
        effectiveRoot,
        this.#platform,
        maxProbes,
      );
      if (patch.agentId && patch.setCustomPath !== undefined) {
        if (patch.setCustomPath) {
          const folderName = allocateOfflineFolderName(
            overrides,
            patch.agentId,
            patch.displayName,
            effectiveRoot,
            this.#platform,
            maxProbes,
          );
          overrides[patch.agentId] = {
            customPath: patch.setCustomPath,
            folderName,
          };
          if (op.kind === "set_custom_path") {
            finalOp = { ...op, allocatedFolderName: folderName };
          }
          // Re-reconcile in case the new customPath sits under effectiveRoot
          // and collides with another assistant's previously allocated folder (F6).
          overrides = reconcileOfflineFolderCollisions(
            overrides,
            effectiveRoot,
            this.#platform,
            maxProbes,
          );
        } else {
          const priorFolder = overrides[patch.agentId]?.folderName;
          if (priorFolder) {
            overrides[patch.agentId] = { folderName: priorFolder };
            if (op.kind === "clear_custom_path") {
              finalOp = { ...op, allocatedFolderName: priorFolder };
            }
          } else {
            delete overrides[patch.agentId];
          }
        }
      }
    } catch (err) {
      if (err instanceof AssistantFolderAllocationError) {
        return {
          ok: false,
          code: "FOLDER_ALLOCATION_EXHAUSTED",
          message: err.message,
        };
      }
      throw err;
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

    const allRetainedOnPending = Array.from(
      new Set([
        ...(previous.pendingRetainedGrantIds ?? []),
        ...orphanedGrantIds,
      ]),
    );
    // Synchronize allocatedFolderName on any existing queued ops that were
    // renamed by collision reconciliation above (F6).
    const syncedPrior = syncPendingOpsAllocatedFolders(
      previous.pendingOps,
      overrides,
    );
    const writeAheadPendingOps = coalescePendingOps(syncedPrior.ops, finalOp);
    const writeAheadBaseRevision =
      previous.baseRevision ?? scope.confirmedRevision;
    const baselineFields = previous.hasConfirmedBaseline
      ? baselineFieldsFromScoped(previous)
      : (!previous.pendingOps || previous.pendingOps.length === 0) &&
          typeof writeAheadBaseRevision === "number"
        ? {
            hasConfirmedBaseline: true,
            ...(previous.defaultRoot
              ? { confirmedDefaultRoot: previous.defaultRoot }
              : {}),
            ...(cloneOverridesMap(previous.overrides)
              ? { confirmedOverrides: cloneOverridesMap(previous.overrides) }
              : {}),
          }
        : {};

    const staged: AssistantWorkspacesScopedConfig = {
      ...(defaultRoot ? { defaultRoot } : {}),
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
      ...baselineFields,
      pendingSync: true,
      pendingOps: writeAheadPendingOps,
      ...(previous.hasConfirmedConflict ? { hasConfirmedConflict: true } : {}),
      ...(typeof writeAheadBaseRevision === "number"
        ? { baseRevision: writeAheadBaseRevision }
        : {}),
      ...(Object.keys(autoGrantRefs).length > 0 ? { autoGrantRefs } : {}),
      ...(allRetainedOnPending.length > 0
        ? { pendingRetainedGrantIds: allRetainedOnPending }
        : {}),
    };
    const writeRes = this.#tryWriteScopedConfig(instanceId, staged);
    if (!writeRes.ok) {
      return writeRes;
    }
    scope.pendingSync = true;
    return {
      ok: true,
      previous,
      staged,
      finalOp,
      priorOpByUpdated: syncedPrior.priorOpByUpdated,
      orphanedGrantIds,
      allRetainedOnPending,
    };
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
      if (
        (entry.autoGrantRefs?.[grantId]?.length ?? 0) > 0 ||
        (entry.pendingRetainedGrantIds?.includes(grantId) ?? false)
      ) {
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
        if (
          !item ||
          item.registered !== true ||
          !item.isCustomOverride ||
          !item.customPath
        ) {
          return false;
        }
        if (!(await this.#pathsMatchForPlatform(item.customPath, op.path))) {
          return false;
        }
        if (
          op.allocatedFolderName &&
          !sameFolderNameForPlatform(
            item.folderName,
            op.allocatedFolderName,
            this.#platform,
          )
        ) {
          return false;
        }
        return true;
      }
      case "clear_custom_path": {
        const item = summary.assistants.find((a) => a.agentId === op.agentId);
        if (op.allocatedFolderName) {
          return Boolean(
            item &&
            item.registered === true &&
            !item.isCustomOverride &&
            sameFolderNameForPlatform(
              item.folderName,
              op.allocatedFolderName,
              this.#platform,
            ),
          );
        }
        return !item || !item.isCustomOverride;
      }
      case "ensure_agent": {
        const item = summary.assistants.find((a) => a.agentId === op.agentId);
        // Strictly reject preview-only entries (`registered !== true`) and
        // ALWAYS verify `allocatedFolderName` using platform case semantics
        // even when the assistant currently has a custom override (P1-06, F7).
        if (!item || item.registered !== true) return false;
        if (
          op.allocatedFolderName &&
          !sameFolderNameForPlatform(
            item.folderName,
            op.allocatedFolderName,
            this.#platform,
          )
        ) {
          return false;
        }
        return true;
      }
    }
  }

  /**
   * Returns true if `op` was already satisfied by the saved confirmed baseline
   * (so it could NOT have caused a revision increment on Daemon, F1).
   */
  async #opAlreadySatisfiedByBaseline(
    op: AssistantWorkspacePendingOp,
    baseline: ConfirmedBaselineSnapshot,
  ): Promise<boolean> {
    if (!baseline.hasConfirmedBaseline) return false;
    switch (op.kind) {
      case "set_default_root": {
        const baseRoot = baseline.defaultRoot || this.#builtInDefaultRoot();
        return this.#pathsMatchForPlatform(baseRoot, op.path);
      }
      case "reset_default_root":
        return !baseline.defaultRoot;
      case "set_custom_path": {
        const prev = baseline.overrides?.[op.agentId];
        if (!prev?.customPath) return false;
        if (!(await this.#pathsMatchForPlatform(prev.customPath, op.path))) {
          return false;
        }
        if (
          op.allocatedFolderName &&
          prev.folderName &&
          !sameFolderNameForPlatform(
            prev.folderName,
            op.allocatedFolderName,
            this.#platform,
          )
        ) {
          return false;
        }
        return true;
      }
      case "clear_custom_path": {
        const prev = baseline.overrides?.[op.agentId];
        if (prev?.customPath) return false;
        if (
          op.allocatedFolderName &&
          (!prev?.folderName ||
            !sameFolderNameForPlatform(
              prev.folderName,
              op.allocatedFolderName,
              this.#platform,
            ))
        ) {
          return false;
        }
        return true;
      }
      case "ensure_agent": {
        const prev = baseline.overrides?.[op.agentId];
        if (!prev?.folderName) return false;
        if (
          op.allocatedFolderName &&
          !sameFolderNameForPlatform(
            prev.folderName,
            op.allocatedFolderName,
            this.#platform,
          )
        ) {
          return false;
        }
        return true;
      }
    }
  }

  /**
   * Checks whether any field targeted by an unconfirmed tail op drifted on
   * Daemon relative to our saved confirmed baseline (F1). Returns true when
   * no confirmed baseline exists OR the live Daemon field differs from baseline.
   */
  async #tailOpFieldDriftedFromBaseline(
    op: AssistantWorkspacePendingOp,
    baseline: ConfirmedBaselineSnapshot,
    liveSummary: DesktopAssistantWorkspacesSummary,
  ): Promise<boolean> {
    if (!baseline.hasConfirmedBaseline) return true;
    switch (op.kind) {
      case "set_default_root":
      case "reset_default_root": {
        const baseRoot = baseline.defaultRoot || this.#builtInDefaultRoot();
        return !(await this.#pathsMatchForPlatform(
          baseRoot,
          liveSummary.effectiveDefaultRoot,
        ));
      }
      case "set_custom_path":
      case "clear_custom_path": {
        const baseEntry = baseline.overrides?.[op.agentId];
        const liveItem = liveSummary.assistants.find(
          (a) => a.agentId === op.agentId,
        );
        const baseCustom = baseEntry?.customPath;
        const liveCustom =
          liveItem?.isCustomOverride && liveItem.customPath
            ? liveItem.customPath
            : undefined;
        if (Boolean(baseCustom) !== Boolean(liveCustom)) {
          return true;
        }
        if (
          baseCustom &&
          liveCustom &&
          !(await this.#pathsMatchForPlatform(baseCustom, liveCustom))
        ) {
          return true;
        }
        const baseFolder = baseEntry?.folderName;
        const liveFolder =
          liveItem?.registered === true ? liveItem.folderName : undefined;
        if (Boolean(baseFolder) !== Boolean(liveFolder)) {
          return true;
        }
        if (
          baseFolder &&
          liveFolder &&
          !sameFolderNameForPlatform(baseFolder, liveFolder, this.#platform)
        ) {
          return true;
        }
        return false;
      }
      case "ensure_agent": {
        const baseEntry = baseline.overrides?.[op.agentId];
        const liveItem = liveSummary.assistants.find(
          (a) => a.agentId === op.agentId,
        );
        if (liveItem?.registered !== true) {
          return Boolean(baseEntry?.folderName);
        }
        if (!baseEntry?.folderName) {
          return true;
        }
        if (
          !sameFolderNameForPlatform(
            baseEntry.folderName,
            liveItem.folderName,
            this.#platform,
          )
        ) {
          return true;
        }
        const baseCustom = baseEntry.customPath;
        const liveCustom =
          liveItem.isCustomOverride && liveItem.customPath
            ? liveItem.customPath
            : undefined;
        if (Boolean(baseCustom) !== Boolean(liveCustom)) {
          return true;
        }
        if (
          baseCustom &&
          liveCustom &&
          !(await this.#pathsMatchForPlatform(baseCustom, liveCustom))
        ) {
          return true;
        }
        return false;
      }
    }
  }

  async #anyTailOpDriftedFromBaseline(
    tailOps: readonly AssistantWorkspacePendingOp[],
    baseline: ConfirmedBaselineSnapshot,
    liveSummary: DesktopAssistantWorkspacesSummary,
  ): Promise<boolean> {
    if (tailOps.length === 0) return false;
    if (!baseline.hasConfirmedBaseline) return true;
    for (const tailOp of tailOps) {
      if (
        await this.#tailOpFieldDriftedFromBaseline(
          tailOp,
          baseline,
          liveSummary,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Checks whether an unbaselined offline op conflicts with a DIFFERENT
   * pre-existing customization or registered folder on Daemon so replay never
   * silently clobbers settings or drops offline folder bindings (P1-02, P1-08).
   */
  async #opConflictsWithLiveCustomization(
    op: AssistantWorkspacePendingOp,
    liveSummary: DesktopAssistantWorkspacesSummary,
  ): Promise<boolean> {
    switch (op.kind) {
      case "set_default_root":
        return (
          liveSummary.isCustomDefaultRoot &&
          !(await this.#pathsMatchForPlatform(
            liveSummary.effectiveDefaultRoot,
            op.path,
          ))
        );
      case "reset_default_root":
        return liveSummary.isCustomDefaultRoot;
      case "set_custom_path": {
        const item = liveSummary.assistants.find(
          (a) => a.agentId === op.agentId,
        );
        return Boolean(
          item?.isCustomOverride &&
          item.customPath &&
          !(await this.#pathsMatchForPlatform(item.customPath, op.path)),
        );
      }
      case "clear_custom_path": {
        const item = liveSummary.assistants.find(
          (a) => a.agentId === op.agentId,
        );
        return Boolean(item?.isCustomOverride);
      }
      case "ensure_agent": {
        // If Daemon already formally registered a DIFFERENT folder name for
        // this assistant (respecting platform case sensitivity, including when
        // it also has a custom override), treat as a conflict rather than
        // silently dropping the offline folder binding (P1-08).
        const item = liveSummary.assistants.find(
          (a) => a.agentId === op.agentId,
        );
        if (!item || item.registered !== true) {
          return false;
        }
        if (
          op.allocatedFolderName &&
          !sameFolderNameForPlatform(
            item.folderName,
            op.allocatedFolderName,
            this.#platform,
          )
        ) {
          return true;
        }
        return false;
      }
    }
  }

  async #executeOpQueueLocked(
    instanceId: string,
    reqGen: number,
    ops: readonly AssistantWorkspacePendingOp[],
    initialExpectedRevision: number | undefined,
    onPrefixConfirmed: (
      remainingOps: readonly AssistantWorkspacePendingOp[],
      parsedSummary: DesktopAssistantWorkspacesSummary,
    ) => void,
    options?: {
      readonly reconcileOnConflict?: boolean;
      readonly confirmedBaseline?: ConfirmedBaselineSnapshot;
    },
  ): Promise<
    | {
        readonly kind: "synced";
        readonly summary: DesktopAssistantWorkspacesSummary;
      }
    | {
        readonly kind: "rejected_4xx";
        readonly code: NonNullable<
          DesktopAssistantWorkspaceActionResult["code"]
        >;
        readonly message: string;
        readonly completedPrefixCount: number;
        readonly remainingOps: readonly AssistantWorkspacePendingOp[];
        readonly lastSummary?: DesktopAssistantWorkspacesSummary;
        readonly conflictSummary?: DesktopAssistantWorkspacesSummary;
        readonly preserveBaseRevisionOnConflict?: boolean;
      }
    | {
        readonly kind: "confirmed_not_applied";
        readonly message: string;
        readonly completedPrefixCount: number;
        readonly remainingOps: readonly AssistantWorkspacePendingOp[];
        readonly verifiedSummary: DesktopAssistantWorkspacesSummary;
        readonly lastSummary?: DesktopAssistantWorkspacesSummary;
      }
    | {
        readonly kind: "offline";
        readonly message: string;
        readonly completedPrefixCount: number;
        readonly remainingOps: readonly AssistantWorkspacePendingOp[];
        readonly lastSummary?: DesktopAssistantWorkspacesSummary;
      }
    | {
        readonly kind: "outcome_unknown";
        readonly message: string;
        readonly completedPrefixCount: number;
        readonly remainingOps: readonly AssistantWorkspacePendingOp[];
        readonly lastSummary?: DesktopAssistantWorkspacesSummary;
      }
    | {
        readonly kind: "instance_changed";
      }
  > {
    const scope = this.#getScope(instanceId);
    let expectedRev = initialExpectedRevision;
    let lastParsed: DesktopAssistantWorkspacesSummary | undefined;
    let completedPrefixCount = 0;
    let currentBaseline: ConfirmedBaselineSnapshot =
      options?.confirmedBaseline ?? { hasConfirmedBaseline: false };
    const reqHeaders = this.#daemonHeaders(instanceId);

    for (let i = 0; i < ops.length; ) {
      if (
        !(await this.#isStillActiveInstance(instanceId)) ||
        scope.generation !== reqGen
      ) {
        return { kind: "instance_changed" };
      }
      const currentOp = ops[i]!;
      const payload = pendingOpToDaemonPayload(currentOp);
      if (expectedRev !== undefined) {
        payload.expected_revision = expectedRev;
      }

      const verifyCurrentOp = async (
        errMessage: string,
      ): Promise<
        | {
            readonly landed: true;
            readonly verified: DesktopAssistantWorkspacesSummary;
          }
        | {
            readonly landed: false;
            readonly terminal:
              | { readonly kind: "instance_changed" }
              | {
                  readonly kind: "confirmed_not_applied";
                  readonly message: string;
                  readonly completedPrefixCount: number;
                  readonly remainingOps: readonly AssistantWorkspacePendingOp[];
                  readonly verifiedSummary: DesktopAssistantWorkspacesSummary;
                  readonly lastSummary?: DesktopAssistantWorkspacesSummary;
                }
              | {
                  readonly kind: "outcome_unknown";
                  readonly message: string;
                  readonly completedPrefixCount: number;
                  readonly remainingOps: readonly AssistantWorkspacePendingOp[];
                  readonly lastSummary?: DesktopAssistantWorkspacesSummary;
                };
          }
      > => {
        if (
          !(await this.#isStillActiveInstance(instanceId)) ||
          scope.generation !== reqGen
        ) {
          return { landed: false, terminal: { kind: "instance_changed" } };
        }
        try {
          const readBack = await this.#options.requestDaemon!(
            "GET",
            "/v1/storage/assistant-workspaces",
            undefined,
            { headers: reqHeaders },
          );
          if (
            !(await this.#isStillActiveInstance(instanceId)) ||
            scope.generation !== reqGen
          ) {
            return { landed: false, terminal: { kind: "instance_changed" } };
          }
          if (
            readBack.status >= 200 &&
            readBack.status < 300 &&
            readBack.body &&
            typeof readBack.body === "object"
          ) {
            if (!this.#responseMatchesInstance(readBack.body, instanceId)) {
              return { landed: false, terminal: { kind: "instance_changed" } };
            }
            const verified = this.#parseDaemonSummary(
              readBack.body,
              instanceId,
            );
            // Verify THIS exact currentOp (never a later/tail op!).
            if (await this.#opMatchesSummary(currentOp, verified)) {
              return { landed: true, verified };
            }
            return {
              landed: false,
              terminal: {
                kind: "confirmed_not_applied",
                message: errMessage,
                completedPrefixCount,
                remainingOps: ops.slice(i),
                verifiedSummary: verified,
                ...(lastParsed ? { lastSummary: lastParsed } : {}),
              },
            };
          }
        } catch {
          // Read-back also failed; outcome remains uncertain.
        }
        if (
          !(await this.#isStillActiveInstance(instanceId)) ||
          scope.generation !== reqGen
        ) {
          return { landed: false, terminal: { kind: "instance_changed" } };
        }
        return {
          landed: false,
          terminal: {
            kind: "outcome_unknown",
            message: errMessage,
            completedPrefixCount,
            remainingOps: ops.slice(i),
            ...(lastParsed ? { lastSummary: lastParsed } : {}),
          },
        };
      };

      const confirmSingleStepAdvance = async (
        liveSummary: DesktopAssistantWorkspacesSummary,
        mode: "put_2xx" | "readback_after_uncertain",
        errMessage: string,
      ): Promise<
        | { readonly kind: "advance" }
        | {
            readonly kind: "halt_conflict";
            readonly terminal: {
              readonly kind: "rejected_4xx";
              readonly code: "CONFIG_CONFLICT";
              readonly message: string;
              readonly completedPrefixCount: number;
              readonly remainingOps: readonly AssistantWorkspacePendingOp[];
              readonly lastSummary?: DesktopAssistantWorkspacesSummary;
              readonly conflictSummary: DesktopAssistantWorkspacesSummary;
              readonly preserveBaseRevisionOnConflict: true;
            };
          }
      > => {
        // Unified strict prefix confirmation (P1-03, P1-08, P2-01):
        // 1. Verify this exact op actually took effect as expected.
        //    - For `ensure_agent`, strictly require `registered === true` AND
        //      exact platform-cased `allocatedFolderName` match (P1-08).
        //    - For `set_custom_path` on direct `put_2xx`, verify `registered`,
        //      `isCustomOverride`, and `customPath` (allowing Daemon to retain
        //      an assistant's pre-existing default `folderName` without false
        //      conflict after committing `customPath`).
        let currentMatches: boolean;
        if (mode === "put_2xx" && currentOp.kind === "set_custom_path") {
          const item = liveSummary.assistants.find(
            (a) => a.agentId === currentOp.agentId,
          );
          currentMatches = Boolean(
            item &&
            item.registered === true &&
            item.isCustomOverride &&
            item.customPath &&
            (await this.#pathsMatchForPlatform(
              item.customPath,
              currentOp.path,
            )),
          );
        } else {
          currentMatches = await this.#opMatchesSummary(currentOp, liveSummary);
        }
        if (!currentMatches) {
          return {
            kind: "halt_conflict",
            terminal: {
              kind: "rejected_4xx",
              code: "CONFIG_CONFLICT",
              message: errMessage,
              completedPrefixCount,
              remainingOps: ops.slice(i),
              ...(lastParsed ? { lastSummary: lastParsed } : {}),
              conflictSummary: liveSummary,
              preserveBaseRevisionOnConflict: true,
            },
          };
        }
        // 2. If this was the final op in the queue, we are done.
        if (i + 1 >= ops.length) {
          return { kind: "advance" };
        }
        // 3. Tail ops remain: NEVER replace currentBaseline or advance
        //    expectedRev when revision jumped past expectedRev + 1, when any
        //    tail field drifted relative to the OLD baseline, or (on uncertain
        //    readback) when the head op was already satisfied by the baseline.
        const exactSingleStep =
          expectedRev !== undefined &&
          liveSummary.configRevision === expectedRev + 1;
        const headAlreadySatisfied =
          mode === "readback_after_uncertain"
            ? await this.#opAlreadySatisfiedByBaseline(
                currentOp,
                currentBaseline,
              )
            : false;
        const tailDrifted = await this.#anyTailOpDriftedFromBaseline(
          ops.slice(i + 1),
          currentBaseline,
          liveSummary,
        );
        if (!exactSingleStep || headAlreadySatisfied || tailDrifted) {
          return {
            kind: "halt_conflict",
            terminal: {
              kind: "rejected_4xx",
              code: "CONFIG_CONFLICT",
              message: errMessage,
              completedPrefixCount: i + 1,
              remainingOps: ops.slice(i + 1),
              ...(lastParsed ? { lastSummary: lastParsed } : {}),
              conflictSummary: liveSummary,
              preserveBaseRevisionOnConflict: true,
            },
          };
        }
        return { kind: "advance" };
      };

      try {
        const res = await this.#options.requestDaemon!(
          "PUT",
          "/v1/storage/assistant-workspaces/config",
          payload,
          { headers: reqHeaders },
        );
        if (
          !(await this.#isStillActiveInstance(instanceId)) ||
          scope.generation !== reqGen
        ) {
          return { kind: "instance_changed" };
        }
        if (
          res.status >= 200 &&
          res.status < 300 &&
          res.body &&
          typeof res.body === "object"
        ) {
          if (!this.#responseMatchesInstance(res.body, instanceId)) {
            return { kind: "instance_changed" };
          }
          const parsed = this.#parseDaemonSummary(res.body, instanceId);
          const stepCheck = await confirmSingleStepAdvance(
            parsed,
            "put_2xx",
            "Folder settings changed concurrently; refresh and retry",
          );
          if (stepCheck.kind === "halt_conflict") {
            return stepCheck.terminal;
          }
          lastParsed = parsed;
          currentBaseline = confirmedBaselineFromSummary(lastParsed);
          updateConfirmedRevision(scope, lastParsed.configRevision);
          expectedRev = lastParsed.configRevision;
          i += 1;
          completedPrefixCount = i;
          onPrefixConfirmed(ops.slice(i), lastParsed);
          continue;
        }
        const errInfo = extractDaemonError(res.body, res.status);
        if (errInfo.code === "INSTANCE_MISMATCH") {
          return { kind: "instance_changed" };
        }
        if (errInfo.code === "folder_allocation_exhausted") {
          // Dedicated exhaustion error (P2-06): NEVER treat as version conflict!
          return {
            kind: "rejected_4xx",
            code: "FOLDER_ALLOCATION_EXHAUSTED",
            message: errInfo.message,
            completedPrefixCount,
            remainingOps: ops.slice(i),
            ...(lastParsed ? { lastSummary: lastParsed } : {}),
          };
        }
        if (res.status >= 500) {
          const check = await verifyCurrentOp(errInfo.message);
          if (!check.landed) return check.terminal;
          const stepCheck = await confirmSingleStepAdvance(
            check.verified,
            "readback_after_uncertain",
            "Folder settings changed concurrently; refresh and retry",
          );
          if (stepCheck.kind === "halt_conflict") {
            return stepCheck.terminal;
          }
          lastParsed = check.verified;
          currentBaseline = confirmedBaselineFromSummary(lastParsed);
          updateConfirmedRevision(scope, lastParsed.configRevision);
          expectedRev = lastParsed.configRevision;
          i += 1;
          completedPrefixCount = i;
          onPrefixConfirmed(ops.slice(i), lastParsed);
          continue;
        }
        const isConflict =
          errInfo.code === "CONFIG_CONFLICT" || res.status === 409;
        let conflictSummary: DesktopAssistantWorkspacesSummary | undefined;
        if (isConflict && options?.reconcileOnConflict) {
          // 409 self-healing reconciliation (P1-01, P1-03, F1, F2, P2-01):
          // read back the live Daemon summary, track whether the head op was
          // ALREADY satisfied by baseline independently from later matches,
          // and check EVERY unconfirmed tail op against the OLD baseline!
          try {
            if (
              !(await this.#isStillActiveInstance(instanceId)) ||
              scope.generation !== reqGen
            ) {
              return { kind: "instance_changed" };
            }
            const liveRes = await this.#options.requestDaemon!(
              "GET",
              "/v1/storage/assistant-workspaces",
              undefined,
              { headers: reqHeaders },
            );
            if (
              !(await this.#isStillActiveInstance(instanceId)) ||
              scope.generation !== reqGen
            ) {
              return { kind: "instance_changed" };
            }
            if (
              liveRes.status >= 200 &&
              liveRes.status < 300 &&
              liveRes.body &&
              typeof liveRes.body === "object"
            ) {
              if (!this.#responseMatchesInstance(liveRes.body, instanceId)) {
                return { kind: "instance_changed" };
              }
              const liveSummary = this.#parseDaemonSummary(
                liveRes.body,
                instanceId,
              );
              conflictSummary = liveSummary;
              const priorExpectedRev = expectedRev;
              const headAlreadySatisfiedByBaseline =
                await this.#opAlreadySatisfiedByBaseline(
                  ops[i]!,
                  currentBaseline,
                );
              let matchedCount = 0;
              let actualChangeMatches = 0;
              while (
                i + matchedCount < ops.length &&
                (await this.#opMatchesSummary(
                  ops[i + matchedCount]!,
                  liveSummary,
                ))
              ) {
                if (
                  !(await this.#opAlreadySatisfiedByBaseline(
                    ops[i + matchedCount]!,
                    currentBaseline,
                  ))
                ) {
                  actualChangeMatches += 1;
                }
                matchedCount += 1;
              }
              if (matchedCount > 0) {
                i += matchedCount;
                completedPrefixCount = i;
                if (i >= ops.length) {
                  lastParsed = liveSummary;
                  currentBaseline = confirmedBaselineFromSummary(liveSummary);
                  updateConfirmedRevision(scope, liveSummary.configRevision);
                  onPrefixConfirmed([], liveSummary);
                  break;
                }
                // Check EVERY remaining tail op against OLD currentBaseline AND
                // independently reject when the head op was already satisfied
                // by baseline (P2-01 — never offset by subsequent matches!).
                const tailDrifted = await this.#anyTailOpDriftedFromBaseline(
                  ops.slice(i),
                  currentBaseline,
                  liveSummary,
                );
                if (
                  !headAlreadySatisfiedByBaseline &&
                  !tailDrifted &&
                  priorExpectedRev !== undefined &&
                  actualChangeMatches > 0 &&
                  liveSummary.configRevision > priorExpectedRev &&
                  liveSummary.configRevision <=
                    priorExpectedRev + actualChangeMatches
                ) {
                  lastParsed = liveSummary;
                  currentBaseline = confirmedBaselineFromSummary(liveSummary);
                  updateConfirmedRevision(scope, liveSummary.configRevision);
                  expectedRev = liveSummary.configRevision;
                  onPrefixConfirmed(ops.slice(i), liveSummary);
                  continue;
                }
                // Extra concurrent edits, baseline-satisfied head, or tail drift
                // occurred on Daemon: pass `conflictSummary` to caller/rollback
                // (F2, P1-06) and halt before remaining ops without bumping baseRevision!
                return {
                  kind: "rejected_4xx",
                  code: "CONFIG_CONFLICT",
                  message: errInfo.message,
                  completedPrefixCount,
                  remainingOps: ops.slice(i),
                  ...(lastParsed ? { lastSummary: lastParsed } : {}),
                  conflictSummary: liveSummary,
                  preserveBaseRevisionOnConflict: true,
                };
              }
            }
          } catch {
            // Fall through and surface CONFIG_CONFLICT while keeping queue intact.
          }
        }
        const mappedCode = mapDaemonErrorCode(errInfo.code, res.status);
        return {
          kind: "rejected_4xx",
          code: mappedCode,
          message: errInfo.message,
          completedPrefixCount,
          remainingOps: ops.slice(i),
          ...(lastParsed ? { lastSummary: lastParsed } : {}),
          ...(conflictSummary ? { conflictSummary } : {}),
          ...(isConflict ? { preserveBaseRevisionOnConflict: true } : {}),
        };
      } catch (err) {
        if (
          !(await this.#isStillActiveInstance(instanceId)) ||
          scope.generation !== reqGen
        ) {
          return { kind: "instance_changed" };
        }
        if (classifyDaemonError(err) === "offline") {
          const msg =
            err instanceof Error
              ? err.message
              : "Local helper service is offline; saved for next launch";
          return {
            kind: "offline",
            message: msg,
            completedPrefixCount,
            remainingOps: ops.slice(i),
            ...(lastParsed ? { lastSummary: lastParsed } : {}),
          };
        }
        const errMsg =
          err instanceof Error
            ? err.message
            : "Failed to update assistant workspace configuration";
        const check = await verifyCurrentOp(errMsg);
        if (!check.landed) return check.terminal;
        const stepCheck = await confirmSingleStepAdvance(
          check.verified,
          "readback_after_uncertain",
          "Folder settings changed concurrently; refresh and retry",
        );
        if (stepCheck.kind === "halt_conflict") {
          return stepCheck.terminal;
        }
        lastParsed = check.verified;
        currentBaseline = confirmedBaselineFromSummary(lastParsed);
        updateConfirmedRevision(scope, lastParsed.configRevision);
        expectedRev = lastParsed.configRevision;
        i += 1;
        completedPrefixCount = i;
        onPrefixConfirmed(ops.slice(i), lastParsed);
      }
    }

    if (!lastParsed) {
      return {
        kind: "outcome_unknown",
        message: "Empty response from local helper service",
        completedPrefixCount,
        remainingOps: [],
      };
    }
    return { kind: "synced", summary: lastParsed };
  }

  async #replayPendingSyncLocked(
    reqInstanceId: string,
  ): Promise<DesktopAssistantWorkspacesSummary> {
    const scope = this.#getScope(reqInstanceId);
    const reqGen = ++scope.generation;
    if (!(await this.#isStillActiveInstance(reqInstanceId))) {
      const activeId = await this.#computeInstanceId();
      const activeScope = this.#getScope(activeId);
      return activeScope.summary ?? this.#buildOfflineSummary(activeId);
    }
    const saved = this.#readScopedConfig(reqInstanceId);
    const hasPendingOps = (saved.pendingOps?.length ?? 0) > 0;
    if (!hasPendingOps) {
      // Strict modern invariant (Round 6): never synthesize blind destructive
      // diffs from an empty pending queue. Clear any orphaned `pendingSync`
      // flag safely by syncing from the live Daemon summary.
      scope.pendingSync = false;
      return this.#fetchLiveSummary(reqInstanceId, {
        allowInsideMutation: true,
      });
    }
    if (!this.#options.requestDaemon) {
      return this.#buildOfflineSummary(
        reqInstanceId,
        "Local helper service is unavailable",
        "offline",
        "DAEMON_OFFLINE",
      );
    }

    let ops: AssistantWorkspacePendingOp[] = [...saved.pendingOps!];
    // Prefer persisted saved.baseRevision over in-memory confirmedRevision so a
    // conflict halt never silently bumps the baseline on the next refresh.
    let expectedRevision: number | undefined =
      saved.baseRevision ?? scope.confirmedRevision;
    let confirmedBaseline = confirmedBaselineFromScoped(saved);
    const reqHeaders = this.#daemonHeaders(reqInstanceId);

    if (expectedRevision === undefined) {
      // Offline ops were queued before Desktop ever obtained a Daemon
      // baseline: fetch live summary first to verify conflicts & obtain an
      // authoritative expected_revision (P1-02, P1-08).
      try {
        const liveRes = await this.#options.requestDaemon(
          "GET",
          "/v1/storage/assistant-workspaces",
          undefined,
          { headers: reqHeaders },
        );
        if (!(await this.#isStillActiveInstance(reqInstanceId))) {
          const activeId = await this.#computeInstanceId();
          const activeScope = this.#getScope(activeId);
          return activeScope.summary ?? this.#buildOfflineSummary(activeId);
        }
        if (
          liveRes.status < 200 ||
          liveRes.status >= 300 ||
          !liveRes.body ||
          typeof liveRes.body !== "object"
        ) {
          const errInfo = extractDaemonError(liveRes.body, liveRes.status);
          const syncCode = mapSyncErrorCode(errInfo.code, liveRes.status);
          scope.pendingSync = true;
          const preserved = this.#buildOfflineSummary(
            reqInstanceId,
            errInfo.message,
            syncCode === "INSTANCE_MISMATCH" ? "offline" : "online",
            syncCode,
          );
          scope.summary = preserved;
          return preserved;
        }
        if (!this.#responseMatchesInstance(liveRes.body, reqInstanceId)) {
          scope.pendingSync = true;
          const preserved = this.#buildOfflineSummary(
            reqInstanceId,
            "Local helper service instance mismatch; restart required",
            "offline",
            "INSTANCE_MISMATCH",
          );
          scope.summary = preserved;
          return preserved;
        }
        const liveSummary = this.#parseDaemonSummary(
          liveRes.body,
          reqInstanceId,
        );
        let matched = 0;
        while (
          matched < ops.length &&
          (await this.#opMatchesSummary(ops[matched]!, liveSummary))
        ) {
          matched += 1;
        }
        ops = ops.slice(matched);
        if (ops.length === 0) {
          const retainedToRevoke = saved.pendingRetainedGrantIds ?? [];
          scope.pendingSync = false;
          updateConfirmedRevision(scope, liveSummary.configRevision);
          scope.summary = liveSummary;
          const lostGrantIds = await this.#syncConfigFromSummary(
            liveSummary,
            reqInstanceId,
          );
          await this.#revokeOrphanedAutoGrants([
            ...retainedToRevoke,
            ...lostGrantIds,
          ]);
          return liveSummary;
        }
        for (const remOp of ops) {
          if (
            await this.#opConflictsWithLiveCustomization(remOp, liveSummary)
          ) {
            scope.pendingSync = true;
            this.#tryWriteScopedConfig(reqInstanceId, {
              ...saved,
              pendingSync: true,
              pendingOps: ops,
              hasConfirmedConflict: true,
            });
            const preserved = this.#buildOfflineSummary(
              reqInstanceId,
              "Folder settings changed elsewhere; refresh to resolve conflict",
              "online",
              "CONFIG_CONFLICT",
            );
            scope.summary = preserved;
            return preserved;
          }
        }
        expectedRevision = liveSummary.configRevision;
        confirmedBaseline = confirmedBaselineFromSummary(liveSummary);
        updateConfirmedRevision(scope, liveSummary.configRevision);
        const preWrite = this.#tryWriteScopedConfig(reqInstanceId, {
          ...scopedWithConfirmedBaseline(saved, confirmedBaseline),
          pendingSync: true,
          pendingOps: ops,
          baseRevision: expectedRevision,
        });
        if (!preWrite.ok) {
          scope.pendingSync = true;
          const preserved = this.#buildOfflineSummary(
            reqInstanceId,
            preWrite.message,
            "online",
            preWrite.code,
          );
          scope.summary = preserved;
          return preserved;
        }
      } catch (err) {
        if (!(await this.#isStillActiveInstance(reqInstanceId))) {
          const activeId = await this.#computeInstanceId();
          const activeScope = this.#getScope(activeId);
          return activeScope.summary ?? this.#buildOfflineSummary(activeId);
        }
        scope.pendingSync = true;
        const msg =
          err instanceof Error
            ? err.message
            : "Local helper service is offline";
        const isOffline = classifyDaemonError(err) === "offline";
        const preserved = this.#buildOfflineSummary(
          reqInstanceId,
          msg,
          isOffline ? "offline" : "online",
          isOffline ? "DAEMON_OFFLINE" : "OUTCOME_UNKNOWN",
        );
        scope.summary = preserved;
        return preserved;
      }
    }

    const latestBase = this.#readScopedConfig(reqInstanceId);
    const outcome = await this.#executeOpQueueLocked(
      reqInstanceId,
      reqGen,
      ops,
      expectedRevision,
      (remainingOps, parsed) => {
        if (remainingOps.length > 0) {
          const nextBaseline = confirmedBaselineFromSummary(parsed);
          // Atomically replace all confirmed baseline fields (P1-04) so a
          // confirmed reset_default_root clears confirmedDefaultRoot cleanly!
          this.#writeScopedConfig(reqInstanceId, {
            ...scopedWithConfirmedBaseline(latestBase, nextBaseline),
            pendingSync: true,
            pendingOps: [...remainingOps],
            baseRevision: parsed.configRevision,
          });
        }
      },
      { reconcileOnConflict: true, confirmedBaseline },
    );

    if (outcome.kind === "instance_changed") {
      if (!(await this.#isStillActiveInstance(reqInstanceId))) {
        const activeId = await this.#computeInstanceId();
        const activeScope = this.#getScope(activeId);
        return activeScope.summary ?? this.#buildOfflineSummary(activeId);
      }
      const preserved = this.#buildOfflineSummary(
        reqInstanceId,
        "Local helper service instance mismatch; restart required",
        "offline",
        "INSTANCE_MISMATCH",
      );
      scope.summary = preserved;
      return preserved;
    }

    if (outcome.kind === "synced") {
      const retainedToRevoke = latestBase.pendingRetainedGrantIds ?? [];
      scope.pendingSync = false;
      updateConfirmedRevision(scope, outcome.summary.configRevision);
      scope.summary = outcome.summary;
      const lostGrantIds = await this.#syncConfigFromSummary(
        outcome.summary,
        reqInstanceId,
      );
      await this.#revokeOrphanedAutoGrants([
        ...retainedToRevoke,
        ...lostGrantIds,
      ]);
      return outcome.summary;
    }

    // Hard invariant (F2, P1-06): never persist an empty queue as pendingSync: true,
    // and choose the fresher verified summary when clearing the queue!
    if (outcome.remainingOps.length === 0) {
      const conflictSum =
        outcome.kind === "rejected_4xx" ? outcome.conflictSummary : undefined;
      const resolvedSummary =
        conflictSum &&
        (!outcome.lastSummary ||
          conflictSum.configRevision >= outcome.lastSummary.configRevision)
          ? conflictSum
          : outcome.lastSummary;
      if (resolvedSummary) {
        const retainedToRevoke = latestBase.pendingRetainedGrantIds ?? [];
        scope.pendingSync = false;
        updateConfirmedRevision(scope, resolvedSummary.configRevision);
        scope.summary = resolvedSummary;
        const lostGrantIds = await this.#syncConfigFromSummary(
          resolvedSummary,
          reqInstanceId,
        );
        await this.#revokeOrphanedAutoGrants([
          ...retainedToRevoke,
          ...lostGrantIds,
        ]);
        return resolvedSummary;
      }
      scope.pendingSync = false;
      this.#writeScopedConfig(reqInstanceId, {
        ...latestBase,
        pendingSync: false,
        pendingOps: undefined,
      });
      return this.#buildOfflineSummary(
        reqInstanceId,
        outcome.message,
        outcome.kind === "offline" ? "offline" : "online",
        outcome.kind === "offline"
          ? "DAEMON_OFFLINE"
          : outcome.kind === "rejected_4xx" &&
              (outcome.code === "FOLDER_ALLOCATION_EXHAUSTED" ||
                outcome.code === "CONFIG_CONFLICT" ||
                outcome.code === "PENDING_QUEUE_FULL" ||
                outcome.code === "INSTANCE_MISMATCH")
            ? outcome.code
            : "FAILED",
      );
    }

    const preserveBaseOnConflict =
      outcome.kind === "rejected_4xx" &&
      outcome.preserveBaseRevisionOnConflict === true;
    const nextBaseRev = preserveBaseOnConflict
      ? (outcome.lastSummary?.configRevision ?? latestBase.baseRevision)
      : (outcome.lastSummary?.configRevision ??
        latestBase.baseRevision ??
        scope.confirmedRevision);
    const updatedBaseline = outcome.lastSummary
      ? confirmedBaselineFromSummary(outcome.lastSummary)
      : confirmedBaselineFromScoped(latestBase);
    const conflictConfirmed =
      latestBase.hasConfirmedConflict === true ||
      (outcome.kind === "rejected_4xx" && outcome.code === "CONFIG_CONFLICT");
    scope.pendingSync = true;
    this.#writeScopedConfig(reqInstanceId, {
      ...scopedWithConfirmedBaseline(latestBase, updatedBaseline),
      pendingSync: true,
      pendingOps: [...outcome.remainingOps],
      ...(conflictConfirmed ? { hasConfirmedConflict: true } : {}),
      ...(typeof nextBaseRev === "number" ? { baseRevision: nextBaseRev } : {}),
    });
    const syncErrorCode: AssistantWorkspaceSyncErrorCode =
      outcome.kind === "offline"
        ? conflictConfirmed
          ? "CONFIG_CONFLICT"
          : "DAEMON_OFFLINE"
        : outcome.kind === "outcome_unknown"
          ? conflictConfirmed
            ? "CONFIG_CONFLICT"
            : "OUTCOME_UNKNOWN"
          : outcome.kind === "rejected_4xx" &&
              (outcome.code === "FOLDER_ALLOCATION_EXHAUSTED" ||
                outcome.code === "CONFIG_CONFLICT" ||
                outcome.code === "PENDING_QUEUE_FULL" ||
                outcome.code === "INSTANCE_MISMATCH")
            ? outcome.code
            : "FAILED";
    const preserved = this.#buildOfflineSummary(
      reqInstanceId,
      outcome.message,
      outcome.kind === "offline" ? "offline" : "online",
      syncErrorCode,
    );
    scope.summary = preserved;
    return preserved;
  }

  async #fetchLiveSummaryWithStatus(
    reqInstanceId: string,
    options?: { readonly allowInsideMutation?: boolean },
  ): Promise<{
    readonly summary: DesktopAssistantWorkspacesSummary;
    readonly acceptedFresh: boolean;
  }> {
    const scope = this.#getScope(reqInstanceId);
    const reqGeneration = scope.generation;
    const allowInsideMutation = options?.allowInsideMutation === true;
    if (!this.#options.requestDaemon) {
      if (!(await this.#isStillActiveInstance(reqInstanceId))) {
        const activeId = await this.#computeInstanceId();
        const activeScope = this.#getScope(activeId);
        return {
          summary: activeScope.summary ?? this.#buildOfflineSummary(activeId),
          acceptedFresh: false,
        };
      }
      return {
        summary: this.#buildOfflineSummary(
          reqInstanceId,
          "Local helper service is unavailable",
          "offline",
          "DAEMON_OFFLINE",
        ),
        acceptedFresh: false,
      };
    }
    try {
      const res = await this.#options.requestDaemon(
        "GET",
        "/v1/storage/assistant-workspaces",
        undefined,
        { headers: this.#daemonHeaders(reqInstanceId) },
      );
      if (!(await this.#isStillActiveInstance(reqInstanceId))) {
        // activeHome switched while GET was in flight; never cross-contaminate caches.
        const activeId = await this.#computeInstanceId();
        const activeScope = this.#getScope(activeId);
        return {
          summary: activeScope.summary ?? this.#buildOfflineSummary(activeId),
          acceptedFresh: false,
        };
      }
      if (res.status === 200 && res.body && typeof res.body === "object") {
        if (!this.#responseMatchesInstance(res.body, reqInstanceId)) {
          // Daemon responded without a matching instance_id (P1-02); never
          // pollute this instance's cache or ConfigStore!
          return {
            summary: this.#buildOfflineSummary(
              reqInstanceId,
              "Local helper service instance mismatch; restart required",
              "offline",
              "INSTANCE_MISMATCH",
            ),
            acceptedFresh: false,
          };
        }
        const parsed = this.#parseDaemonSummary(res.body, reqInstanceId);
        const buildRejectedSummary = (
          saved: AssistantWorkspacesScopedConfig,
          revisionRegressed: boolean,
        ): DesktopAssistantWorkspacesSummary => {
          if (saved.hasConfirmedConflict) {
            const base =
              scope.summary ??
              this.#buildOfflineSummary(
                reqInstanceId,
                "Folder settings changed elsewhere; refresh to resolve conflict",
                "online",
                "CONFIG_CONFLICT",
              );
            return {
              ...base,
              syncErrorCode: "CONFIG_CONFLICT",
              daemonError:
                base.daemonError ??
                "Folder settings changed elsewhere; refresh to resolve conflict",
            };
          }
          if (revisionRegressed) {
            return (
              scope.summary ??
              this.#buildOfflineSummary(
                reqInstanceId,
                "Folder settings changed elsewhere; refresh to resolve conflict",
                "online",
                "CONFIG_CONFLICT",
              )
            );
          }
          return scope.summary ?? parsed;
        };
        const preSaved = this.#readScopedConfig(reqInstanceId);
        if (scope.pendingSync || (preSaved.pendingOps?.length ?? 0) > 0) {
          return {
            summary: preSaved.hasConfirmedConflict
              ? buildRejectedSummary(preSaved, false)
              : (scope.summary ??
                this.#buildOfflineSummary(reqInstanceId, undefined, "online")),
            acceptedFresh: false,
          };
        }
        const preMinConfirmedRev = resolveMinConfirmedRevision(scope, preSaved);
        const preRevisionRegressed =
          preMinConfirmedRev !== undefined &&
          parsed.configRevision < preMinConfirmedRev;
        if (
          (!allowInsideMutation &&
            (scope.mutationInFlight > 0 ||
              scope.generation !== reqGeneration)) ||
          preRevisionRegressed
        ) {
          return {
            summary: buildRejectedSummary(preSaved, preRevisionRegressed),
            acceptedFresh: false,
          };
        }
        // Compute grant refs asynchronously BEFORE mutating scope or ConfigStore,
        // then re-check EVERY staleness/pending/instance guard synchronously
        // with ZERO awaits before committing (P1-07)!
        const grantCalc = await this.#computeAutoGrantRefsFromSummary(parsed);
        if (!(await this.#isStillActiveInstance(reqInstanceId))) {
          const activeId = await this.#computeInstanceId();
          const activeScope = this.#getScope(activeId);
          return {
            summary: activeScope.summary ?? this.#buildOfflineSummary(activeId),
            acceptedFresh: false,
          };
        }
        const latestSaved = this.#readScopedConfig(reqInstanceId);
        if (scope.pendingSync || (latestSaved.pendingOps?.length ?? 0) > 0) {
          return {
            summary: latestSaved.hasConfirmedConflict
              ? buildRejectedSummary(latestSaved, false)
              : (scope.summary ??
                this.#buildOfflineSummary(reqInstanceId, undefined, "online")),
            acceptedFresh: false,
          };
        }
        const latestMinConfirmedRev = resolveMinConfirmedRevision(
          scope,
          latestSaved,
        );
        const latestRevisionRegressed =
          latestMinConfirmedRev !== undefined &&
          parsed.configRevision < latestMinConfirmedRev;
        if (
          (!allowInsideMutation &&
            (scope.mutationInFlight > 0 ||
              scope.generation !== reqGeneration)) ||
          latestRevisionRegressed
        ) {
          return {
            summary: buildRejectedSummary(latestSaved, latestRevisionRegressed),
            acceptedFresh: false,
          };
        }
        const commitRes = this.#commitConfirmedSummarySync(
          parsed,
          reqInstanceId,
          grantCalc,
        );
        if (!commitRes.ok) {
          const syncCode: AssistantWorkspaceSyncErrorCode =
            commitRes.code === "FOLDER_ALLOCATION_EXHAUSTED"
              ? "FOLDER_ALLOCATION_EXHAUSTED"
              : commitRes.code === "PENDING_QUEUE_FULL"
                ? "PENDING_QUEUE_FULL"
                : latestSaved.hasConfirmedConflict
                  ? "CONFIG_CONFLICT"
                  : "OUTCOME_UNKNOWN";
          return {
            summary: this.#buildOfflineSummary(
              reqInstanceId,
              commitRes.message,
              "online",
              syncCode,
            ),
            acceptedFresh: false,
          };
        }
        updateConfirmedRevision(scope, parsed.configRevision);
        scope.pendingSync = false;
        scope.summary = parsed;
        if (commitRes.lostGrantIds.length > 0) {
          await this.#revokeOrphanedAutoGrants(commitRes.lostGrantIds);
        }
        return { summary: parsed, acceptedFresh: true };
      }
      const errInfo = extractDaemonError(res.body, res.status);
      const syncCode = mapSyncErrorCode(errInfo.code, res.status);
      return {
        summary: this.#buildOfflineSummary(
          reqInstanceId,
          errInfo.message,
          syncCode === "INSTANCE_MISMATCH" ? "offline" : "online",
          syncCode,
        ),
        acceptedFresh: false,
      };
    } catch (err) {
      if (!(await this.#isStillActiveInstance(reqInstanceId))) {
        const activeId = await this.#computeInstanceId();
        const activeScope = this.#getScope(activeId);
        return {
          summary: activeScope.summary ?? this.#buildOfflineSummary(activeId),
          acceptedFresh: false,
        };
      }
      const msg =
        err instanceof Error ? err.message : "Local helper service is offline";
      const isOffline = classifyDaemonError(err) === "offline";
      return {
        summary: this.#buildOfflineSummary(
          reqInstanceId,
          msg,
          isOffline ? "offline" : "online",
          isOffline ? "DAEMON_OFFLINE" : "OUTCOME_UNKNOWN",
        ),
        acceptedFresh: false,
      };
    }
  }

  async #fetchLiveSummary(
    reqInstanceId: string,
    options?: { readonly allowInsideMutation?: boolean },
  ): Promise<DesktopAssistantWorkspacesSummary> {
    return (await this.#fetchLiveSummaryWithStatus(reqInstanceId, options))
      .summary;
  }

  async getSummary(
    _request?: DesktopAssistantWorkspacesGetSummaryRequest,
  ): Promise<DesktopAssistantWorkspacesSummary> {
    const reqInstanceId = await this.#computeInstanceId();
    const scope = this.#getScope(reqInstanceId);
    // While an instance mutation is actively in flight (write-ahead sets
    // pendingSync before PUT), do not deadlock by queuing replay behind it;
    // `#fetchLiveSummary` observes `mutationInFlight > 0` and avoids mutating
    // staged config or scope state.
    if (scope.mutationInFlight > 0) {
      return this.#fetchLiveSummary(reqInstanceId);
    }
    const saved = this.#readScopedConfig(reqInstanceId);
    if ((saved.pendingOps?.length ?? 0) > 0) {
      return this.#enqueueInstanceMutation(reqInstanceId, () =>
        this.#replayPendingSyncLocked(reqInstanceId),
      );
    }
    return this.#fetchLiveSummary(reqInstanceId);
  }

  async pickAndSetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult> {
    const capturedInstanceId = await this.#computeInstanceId();
    const picked = await this.#options.pickDirectory();
    if (!picked) {
      return { ok: false, canceled: true, code: "CANCELLED" };
    }
    if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
      return {
        ok: false,
        canceled: true,
        code: "CANCELLED",
        message: "Active home changed while selecting folder",
      };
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

    return this.#enqueueInstanceMutation(capturedInstanceId, async () => {
      if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
        return {
          ok: false,
          canceled: true,
          code: "CANCELLED",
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

      if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
        if (grantResult?.created) {
          await this.#revokeOrphanedAutoGrants([grantResult.grant.grantId]);
        }
        return {
          ok: false,
          canceled: true,
          code: "CANCELLED",
          message: "Active home changed while authorizing folder",
        };
      }

      const autoGrantId =
        grantResult &&
        (grantResult.created ||
          grantResult.grant.managedBy === "assistant_workspaces")
          ? grantResult.grant.grantId
          : undefined;
      const stageRes = this.#stageWriteAheadPatch(
        capturedInstanceId,
        { kind: "set_default_root", path: validatedPath },
        {
          setDefaultRoot: validatedPath,
          ownerKey: OWNER_DEFAULT_ROOT,
          updateGrantRef: true,
          ...(autoGrantId ? { nextAutoGrantId: autoGrantId } : {}),
        },
      );
      if (!stageRes.ok) {
        if (grantResult?.created) {
          await this.#revokeOrphanedAutoGrants([grantResult.grant.grantId]);
        }
        return stageRes;
      }
      return this.#pushConfigUpdateLocked(
        capturedInstanceId,
        stageRes.finalOp,
        stageRes.previous,
        stageRes.staged,
        stageRes.priorOpByUpdated,
        stageRes.allRetainedOnPending,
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
      if (!(await this.#isStillActiveInstance(instanceId))) {
        if (grantResult?.created) {
          await this.#revokeOrphanedAutoGrants([grantResult.grant.grantId]);
        }
        return {
          ok: false,
          canceled: true,
          code: "CANCELLED",
          message: "Active home changed while resetting folder setting",
        };
      }
      const autoGrantId =
        grantResult &&
        (grantResult.created ||
          grantResult.grant.managedBy === "assistant_workspaces")
          ? grantResult.grant.grantId
          : undefined;
      const stageRes = this.#stageWriteAheadPatch(
        instanceId,
        { kind: "reset_default_root" },
        {
          setDefaultRoot: null,
          ownerKey: OWNER_DEFAULT_ROOT,
          updateGrantRef: true,
          ...(autoGrantId ? { nextAutoGrantId: autoGrantId } : {}),
        },
      );
      if (!stageRes.ok) {
        if (grantResult?.created) {
          await this.#revokeOrphanedAutoGrants([grantResult.grant.grantId]);
        }
        return stageRes;
      }
      return this.#pushConfigUpdateLocked(
        instanceId,
        stageRes.finalOp,
        stageRes.previous,
        stageRes.staged,
        stageRes.priorOpByUpdated,
        stageRes.allRetainedOnPending,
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
    const capturedInstanceId = await this.#computeInstanceId();
    const picked = await this.#options.pickDirectory();
    if (!picked) {
      return { ok: false, canceled: true, code: "CANCELLED" };
    }
    if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
      return {
        ok: false,
        canceled: true,
        code: "CANCELLED",
        message: "Active home changed while selecting folder",
      };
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

    return this.#enqueueInstanceMutation(capturedInstanceId, async () => {
      if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
        return {
          ok: false,
          canceled: true,
          code: "CANCELLED",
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

      if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
        if (grantResult?.created) {
          await this.#revokeOrphanedAutoGrants([grantResult.grant.grantId]);
        }
        return {
          ok: false,
          canceled: true,
          code: "CANCELLED",
          message: "Active home changed while authorizing folder override",
        };
      }

      const autoGrantId =
        grantResult &&
        (grantResult.created ||
          grantResult.grant.managedBy === "assistant_workspaces")
          ? grantResult.grant.grantId
          : undefined;
      const stageRes = this.#stageWriteAheadPatch(
        capturedInstanceId,
        {
          kind: "set_custom_path",
          agentId: request.agentId,
          ...(request.displayName ? { displayName: request.displayName } : {}),
          path: validatedPath,
        },
        {
          agentId: request.agentId,
          ...(request.displayName ? { displayName: request.displayName } : {}),
          setCustomPath: validatedPath,
          ownerKey: ownerKeyForAgent(request.agentId),
          updateGrantRef: true,
          ...(autoGrantId ? { nextAutoGrantId: autoGrantId } : {}),
        },
      );
      if (!stageRes.ok) {
        if (grantResult?.created) {
          await this.#revokeOrphanedAutoGrants([grantResult.grant.grantId]);
        }
        return stageRes;
      }
      return this.#pushConfigUpdateLocked(
        capturedInstanceId,
        stageRes.finalOp,
        stageRes.previous,
        stageRes.staged,
        stageRes.priorOpByUpdated,
        stageRes.allRetainedOnPending,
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
      const stageRes = this.#stageWriteAheadPatch(
        instanceId,
        {
          kind: "clear_custom_path",
          agentId: request.agentId,
        },
        {
          agentId: request.agentId,
          setCustomPath: null,
          ownerKey: ownerKeyForAgent(request.agentId),
          updateGrantRef: true,
        },
      );
      if (!stageRes.ok) {
        return stageRes;
      }
      return this.#pushConfigUpdateLocked(
        instanceId,
        stageRes.finalOp,
        stageRes.previous,
        stageRes.staged,
        stageRes.priorOpByUpdated,
        stageRes.allRetainedOnPending,
        undefined,
      );
    });
  }

  async #pushConfigUpdateLocked(
    instanceId: string,
    op: AssistantWorkspacePendingOp,
    previousScoped: AssistantWorkspacesScopedConfig,
    stagedScoped: AssistantWorkspacesScopedConfig,
    priorOpByUpdated: Map<
      AssistantWorkspacePendingOp,
      AssistantWorkspacePendingOp
    >,
    allRetainedOnPending: readonly string[],
    newlyCreatedGrantId: string | undefined,
  ): Promise<DesktopAssistantWorkspaceActionResult> {
    const scope = this.#getScope(instanceId);
    const reqGen = ++scope.generation;
    const reqHeaders = this.#daemonHeaders(instanceId);

    const initialBaseRevision =
      previousScoped.baseRevision ?? scope.confirmedRevision;
    let confirmedBaseline = confirmedBaselineFromScoped(stagedScoped);
    let latestConfirmedBaseline: ConfirmedBaselineSnapshot = confirmedBaseline;

    const persistPending = (
      msg: string,
      remainingOps: readonly AssistantWorkspacePendingOp[],
      baseRev: number | undefined,
      daemonStatus: "online" | "offline",
      syncErrorCode?: AssistantWorkspaceSyncErrorCode,
    ): DesktopAssistantWorkspacesSummary => {
      scope.pendingSync = true;
      // Persist the LAST confirmed prefix baseline atomically (P1-04) so a
      // confirmed reset_default_root never resurrects stale confirmedDefaultRoot!
      this.#writeScopedConfig(instanceId, {
        ...scopedWithConfirmedBaseline(stagedScoped, latestConfirmedBaseline),
        pendingSync: true,
        pendingOps: [...remainingOps],
        ...(typeof baseRev === "number" ? { baseRevision: baseRev } : {}),
        ...(allRetainedOnPending.length > 0
          ? { pendingRetainedGrantIds: [...allRetainedOnPending] }
          : {}),
      });
      // Do NOT revoke old `allRetainedOnPending` while outcome is uncertain or
      // pending_sync — Daemon may still actively run with the previous path!
      const offlineSummary = this.#buildOfflineSummary(
        instanceId,
        msg,
        daemonStatus,
        syncErrorCode,
      );
      scope.summary = offlineSummary;
      return offlineSummary;
    };

    if (!this.#options.requestDaemon) {
      const nextOps =
        stagedScoped.pendingOps && stagedScoped.pendingOps.length > 0
          ? [...stagedScoped.pendingOps]
          : [op];
      const offlineSummary = persistPending(
        "Local helper service is offline; saved for next launch",
        nextOps,
        initialBaseRevision,
        "offline",
        "DAEMON_OFFLINE",
      );
      return {
        ok: true,
        syncState: "pending_sync",
        summary: offlineSummary,
      };
    }

    // Track exact pre-coalesce priorOps so partial-success rollback never loses
    // a superseded offline edit (e.g. [X, Y1] + Y2(400) restores Y1, P1-05).
    const priorOps: readonly AssistantWorkspacePendingOp[] =
      previousScoped.pendingOps && previousScoped.pendingOps.length > 0
        ? [...previousScoped.pendingOps]
        : [];
    const opsToSend: AssistantWorkspacePendingOp[] =
      priorOps.length > 0
        ? stagedScoped.pendingOps && stagedScoped.pendingOps.length > 0
          ? [...stagedScoped.pendingOps]
          : coalescePendingOps(priorOps, op)
        : [op];
    let expectedRevision: number | undefined = initialBaseRevision;

    // If this instance has never obtained a baseline revision yet, fetch the
    // live Daemon summary BEFORE sending PUT so every online write carries an
    // explicit expected_revision (P1-02).
    if (expectedRevision === undefined) {
      try {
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
        const preflightRes = await this.#options.requestDaemon(
          "GET",
          "/v1/storage/assistant-workspaces",
          undefined,
          { headers: reqHeaders },
        );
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
        if (
          preflightRes.status >= 200 &&
          preflightRes.status < 300 &&
          preflightRes.body &&
          typeof preflightRes.body === "object"
        ) {
          if (!this.#responseMatchesInstance(preflightRes.body, instanceId)) {
            this.#writeScopedConfig(instanceId, previousScoped);
            scope.pendingSync = (previousScoped.pendingOps?.length ?? 0) > 0;
            if (newlyCreatedGrantId) {
              await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
            }
            return {
              ok: false,
              code: "INSTANCE_MISMATCH",
              message:
                "Local helper service instance mismatch; restart required",
            };
          }
          const preflightSummary = this.#parseDaemonSummary(
            preflightRes.body,
            instanceId,
          );
          if (priorOps.length > 0) {
            // Check unbaselined prior ops against live Daemon customizations
            // and formally registered folders before sending anything (P1-08).
            for (const priorOp of priorOps) {
              if (
                !(await this.#opMatchesSummary(priorOp, preflightSummary)) &&
                (await this.#opConflictsWithLiveCustomization(
                  priorOp,
                  preflightSummary,
                ))
              ) {
                this.#writeScopedConfig(instanceId, {
                  ...previousScoped,
                  hasConfirmedConflict: true,
                });
                scope.pendingSync =
                  (previousScoped.pendingOps?.length ?? 0) > 0;
                if (newlyCreatedGrantId) {
                  await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
                }
                return {
                  ok: false,
                  code: "CONFIG_CONFLICT",
                  message:
                    "Folder settings changed elsewhere; refresh to resolve conflict",
                };
              }
            }
          }
          expectedRevision = preflightSummary.configRevision;
          confirmedBaseline = confirmedBaselineFromSummary(preflightSummary);
          latestConfirmedBaseline = confirmedBaseline;
          updateConfirmedRevision(scope, expectedRevision);
          const preWrite = this.#tryWriteScopedConfig(instanceId, {
            ...scopedWithConfirmedBaseline(stagedScoped, confirmedBaseline),
            pendingSync: true,
            pendingOps: [...opsToSend],
            baseRevision: expectedRevision,
            ...(allRetainedOnPending.length > 0
              ? { pendingRetainedGrantIds: [...allRetainedOnPending] }
              : {}),
          });
          if (!preWrite.ok) {
            this.#writeScopedConfig(instanceId, previousScoped);
            scope.pendingSync = (previousScoped.pendingOps?.length ?? 0) > 0;
            if (newlyCreatedGrantId) {
              await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
            }
            return {
              ok: false,
              code: preWrite.code,
              message: preWrite.message,
            };
          }
        } else {
          const errInfo = extractDaemonError(
            preflightRes.body,
            preflightRes.status,
          );
          if (errInfo.code === "INSTANCE_MISMATCH") {
            this.#writeScopedConfig(instanceId, previousScoped);
            scope.pendingSync = (previousScoped.pendingOps?.length ?? 0) > 0;
            if (newlyCreatedGrantId) {
              await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
            }
            return {
              ok: false,
              code: "INSTANCE_MISMATCH",
              message: errInfo.message,
            };
          }
          if (preflightRes.status >= 400 && preflightRes.status < 500) {
            // PUT was never sent; roll back staged write-ahead state & grant.
            this.#writeScopedConfig(instanceId, previousScoped);
            scope.pendingSync = (previousScoped.pendingOps?.length ?? 0) > 0;
            if (newlyCreatedGrantId) {
              await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
            }
            const mappedCode = mapDaemonErrorCode(
              errInfo.code,
              preflightRes.status,
            );
            return {
              ok: false,
              code: mappedCode,
              message: errInfo.message,
            };
          }
          const preserved = persistPending(
            errInfo.message,
            opsToSend,
            undefined,
            "online",
            "OUTCOME_UNKNOWN",
          );
          return {
            ok: false,
            code: "OUTCOME_UNKNOWN",
            syncState: "pending_sync",
            message: errInfo.message,
            summary: preserved,
          };
        }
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
        const msg =
          err instanceof Error
            ? err.message
            : "Local helper service is offline; saved for next launch";
        if (classifyDaemonError(err) === "offline") {
          const offlineSummary = persistPending(
            msg,
            opsToSend,
            undefined,
            "offline",
            "DAEMON_OFFLINE",
          );
          return {
            ok: true,
            syncState: "pending_sync",
            summary: offlineSummary,
          };
        }
        const preserved = persistPending(
          msg,
          opsToSend,
          undefined,
          "online",
          "OUTCOME_UNKNOWN",
        );
        return {
          ok: false,
          code: "OUTCOME_UNKNOWN",
          syncState: "pending_sync",
          message: msg,
          summary: preserved,
        };
      }
    }

    const rollbackCurrentOp = async (
      completedPrefixCount: number,
      lastSummary?: DesktopAssistantWorkspacesSummary,
      verifiedSummary?: DesktopAssistantWorkspacesSummary,
      preserveBaseRevisionOnConflict?: boolean,
    ): Promise<void> => {
      if (completedPrefixCount === 0) {
        if (
          verifiedSummary &&
          (!previousScoped.pendingOps || previousScoped.pendingOps.length === 0)
        ) {
          // Commit the fresher verified summary FIRST so any auto-grant
          // referenced by another assistant/field in verifiedSummary is claimed
          // in autoGrantRefs BEFORE revoking the unused union (Round 7 P1-06).
          updateConfirmedRevision(scope, verifiedSummary.configRevision);
          scope.pendingSync = false;
          scope.summary = verifiedSummary;
          const lostGrantIds = await this.#syncConfigFromSummary(
            verifiedSummary,
            instanceId,
          );
          const toRevoke = Array.from(
            new Set([
              ...allRetainedOnPending,
              ...(newlyCreatedGrantId ? [newlyCreatedGrantId] : []),
              ...lostGrantIds,
            ]),
          );
          if (toRevoke.length > 0) {
            await this.#revokeOrphanedAutoGrants(toRevoke);
          }
          return;
        }
        this.#writeScopedConfig(instanceId, {
          ...previousScoped,
          ...(previousScoped.hasConfirmedConflict ||
          preserveBaseRevisionOnConflict
            ? { hasConfirmedConflict: true }
            : {}),
        });
        scope.pendingSync = (previousScoped.pendingOps?.length ?? 0) > 0;
        if (newlyCreatedGrantId) {
          await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
        }
        return;
      }
      // Compute exact unconfirmed prior ops from pre-coalesce `priorOps` by
      // subtracting ONLY the exact ops that committed (mapping collision-synced
      // ops back to their original pre-sync priorOp identity, P1-05, F6).
      const confirmedPriorSet = new Set<AssistantWorkspacePendingOp>();
      for (const sentOp of opsToSend.slice(0, completedPrefixCount)) {
        confirmedPriorSet.add(priorOpByUpdated.get(sentOp) ?? sentOp);
      }
      const remainingPriorOps = priorOps.filter(
        (p) => !confirmedPriorSet.has(p),
      );
      if (remainingPriorOps.length === 0) {
        // Every prior pending op committed; ONLY the new `op` failed!
        // Choose the fresher verified summary (P1-06: e.g. R@r+2 over X@r+1)
        // and reconcile the COMPLETE grant union (allRetainedOnPending +
        // newlyCreatedGrantId + lostGrantIds) so grants moved into retained
        // during staging are immediately revoked/downgraded (P1-06)!
        const resolvedSummary =
          verifiedSummary &&
          (!lastSummary ||
            verifiedSummary.configRevision >= lastSummary.configRevision)
            ? verifiedSummary
            : lastSummary;
        if (resolvedSummary) {
          updateConfirmedRevision(scope, resolvedSummary.configRevision);
          scope.pendingSync = false;
          scope.summary = resolvedSummary;
          const lostGrantIds = await this.#syncConfigFromSummary(
            resolvedSummary,
            instanceId,
          );
          const toRevoke = Array.from(
            new Set([
              ...allRetainedOnPending,
              ...(newlyCreatedGrantId ? [newlyCreatedGrantId] : []),
              ...lostGrantIds,
            ]),
          );
          if (toRevoke.length > 0) {
            await this.#revokeOrphanedAutoGrants(toRevoke);
          }
          return;
        }
        this.#writeScopedConfig(instanceId, {
          ...previousScoped,
          pendingSync: false,
          pendingOps: undefined,
          ...(previousScoped.autoGrantRefs
            ? {
                autoGrantRefs: cloneAutoGrantRefs(previousScoped.autoGrantRefs),
              }
            : {}),
        });
        scope.pendingSync = false;
        const toRevoke = Array.from(
          new Set([
            ...allRetainedOnPending,
            ...(newlyCreatedGrantId ? [newlyCreatedGrantId] : []),
          ]),
        );
        if (toRevoke.length > 0) {
          await this.#revokeOrphanedAutoGrants(toRevoke);
        }
        return;
      }
      const baseSummary = lastSummary ?? verifiedSummary;
      const overlay = baseSummary
        ? buildOverlayScopedFromRemainingOps(
            baseSummary,
            remainingPriorOps,
            previousScoped,
          )
        : {
            ...(previousScoped.defaultRoot
              ? { defaultRoot: previousScoped.defaultRoot }
              : {}),
            ...(previousScoped.overrides
              ? { overrides: previousScoped.overrides }
              : {}),
          };
      const restoredBaseRev = preserveBaseRevisionOnConflict
        ? (lastSummary?.configRevision ?? previousScoped.baseRevision)
        : (baseSummary?.configRevision ?? previousScoped.baseRevision);
      const restoredBaseline = lastSummary
        ? confirmedBaselineFromSummary(lastSummary)
        : confirmedBaselineFromScoped(previousScoped);
      this.#writeScopedConfig(instanceId, {
        ...scopedWithConfirmedBaseline(overlay, restoredBaseline),
        pendingSync: true,
        pendingOps: remainingPriorOps,
        ...(previousScoped.hasConfirmedConflict ||
        preserveBaseRevisionOnConflict
          ? { hasConfirmedConflict: true }
          : {}),
        ...(typeof restoredBaseRev === "number"
          ? { baseRevision: restoredBaseRev }
          : {}),
        ...(previousScoped.autoGrantRefs
          ? { autoGrantRefs: cloneAutoGrantRefs(previousScoped.autoGrantRefs) }
          : {}),
        ...(previousScoped.pendingRetainedGrantIds
          ? {
              pendingRetainedGrantIds: [
                ...previousScoped.pendingRetainedGrantIds,
              ],
            }
          : {}),
      });
      scope.pendingSync = true;
      if (newlyCreatedGrantId) {
        await this.#revokeOrphanedAutoGrants([newlyCreatedGrantId]);
      }
    };

    const outcome = await this.#executeOpQueueLocked(
      instanceId,
      reqGen,
      opsToSend,
      expectedRevision,
      (remainingOps, parsed) => {
        latestConfirmedBaseline = confirmedBaselineFromSummary(parsed);
        if (remainingOps.length > 0) {
          this.#writeScopedConfig(instanceId, {
            ...scopedWithConfirmedBaseline(
              stagedScoped,
              latestConfirmedBaseline,
            ),
            pendingSync: true,
            pendingOps: [...remainingOps],
            baseRevision: parsed.configRevision,
            ...(allRetainedOnPending.length > 0
              ? { pendingRetainedGrantIds: [...allRetainedOnPending] }
              : {}),
          });
        }
      },
      { reconcileOnConflict: true, confirmedBaseline },
    );

    switch (outcome.kind) {
      case "instance_changed":
        if (await this.#isStillActiveInstance(instanceId)) {
          return {
            ok: false,
            code: "INSTANCE_MISMATCH",
            message: "Local helper service instance mismatch; restart required",
          };
        }
        // Write-ahead staged state (pendingSync, pendingOps, baseRevision,
        // pendingRetainedGrantIds) is already safely persisted on disk for
        // `instanceId` so neither old nor new grants are lost on switch (P1-03).
        return {
          ok: false,
          code: "FAILED",
          message: "Active home changed during update",
        };
      case "synced": {
        scope.pendingSync = false;
        updateConfirmedRevision(scope, outcome.summary.configRevision);
        scope.summary = outcome.summary;
        const lostGrantIds = await this.#syncConfigFromSummary(
          outcome.summary,
          instanceId,
        );
        await this.#revokeOrphanedAutoGrants([
          ...allRetainedOnPending,
          ...lostGrantIds,
        ]);
        return { ok: true, syncState: "synced", summary: outcome.summary };
      }
      case "offline": {
        const offlineSummary = persistPending(
          outcome.message,
          outcome.remainingOps,
          outcome.lastSummary?.configRevision ?? expectedRevision,
          "offline",
          "DAEMON_OFFLINE",
        );
        return {
          ok: true,
          syncState: "pending_sync",
          summary: offlineSummary,
        };
      }
      case "outcome_unknown": {
        const preservedSummary = persistPending(
          outcome.message,
          outcome.remainingOps,
          outcome.lastSummary?.configRevision ?? expectedRevision,
          "online",
          "OUTCOME_UNKNOWN",
        );
        return {
          ok: false,
          code: "OUTCOME_UNKNOWN",
          syncState: "pending_sync",
          message: outcome.message,
          summary: preservedSummary,
        };
      }
      case "confirmed_not_applied": {
        await rollbackCurrentOp(
          outcome.completedPrefixCount,
          outcome.lastSummary,
          outcome.verifiedSummary,
        );
        const curSaved = this.#readScopedConfig(instanceId);
        const stillPending = (curSaved.pendingOps?.length ?? 0) > 0;
        if (stillPending) {
          scope.pendingSync = true;
          const preserved = this.#buildOfflineSummary(
            instanceId,
            outcome.message,
            "online",
            "FAILED",
          );
          scope.summary = preserved;
          return {
            ok: false,
            code: "FAILED",
            syncState: "pending_sync",
            message: outcome.message,
            summary: preserved,
          };
        }
        return {
          ok: false,
          code: "FAILED",
          message: outcome.message,
          summary: outcome.verifiedSummary,
        };
      }
      case "rejected_4xx":
        await rollbackCurrentOp(
          outcome.completedPrefixCount,
          outcome.lastSummary,
          outcome.conflictSummary,
          outcome.preserveBaseRevisionOnConflict,
        );
        return {
          ok: false,
          code: outcome.code,
          message: outcome.message,
        };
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

    const capturedInstanceId = await this.#computeInstanceId();

    if (target === "default_root") {
      const summary = await this.getSummary();
      if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: "Active home changed while opening folder",
        };
      }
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
      const scope = this.#getScope(capturedInstanceId);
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
          if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
            return {
              ok: false,
              code: "OPEN_FAILED",
              message: "Active home changed while opening folder",
            };
          }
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
      const openOutcome = await this.#enqueueInstanceMutation(
        capturedInstanceId,
        async (): Promise<
          | { readonly kind: "ok"; readonly path: string }
          | { readonly kind: "instance_changed" }
          | {
              readonly kind: "queue_full";
              readonly message: string;
            }
          | {
              readonly kind: "allocation_exhausted";
              readonly message: string;
            }
          | {
              readonly kind: "instance_mismatch";
              readonly message: string;
            }
          | {
              readonly kind: "config_conflict";
              readonly message: string;
            }
        > => {
          if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
            return { kind: "instance_changed" };
          }
          const scope = this.#getScope(capturedInstanceId);
          const agentId = request.agentId!;
          const savedBefore = this.#readScopedConfig(capturedInstanceId);
          const hasPendingBefore = (savedBefore.pendingOps?.length ?? 0) > 0;

          // If there are pending offline changes (e.g. deduplicated folder
          // allocations for same-name assistants), replay them FIRST in order
          // before ever sending a standalone `ensure_agent` request.
          let canCallEnsureOnline = Boolean(this.#options.requestDaemon);
          if (hasPendingBefore && this.#options.requestDaemon) {
            const replayed =
              await this.#replayPendingSyncLocked(capturedInstanceId);
            if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
              return { kind: "instance_changed" };
            }
            if (replayed.syncErrorCode === "FOLDER_ALLOCATION_EXHAUSTED") {
              return {
                kind: "allocation_exhausted",
                message:
                  replayed.daemonError ??
                  "Could not allocate a non-colliding assistant folder name",
              };
            }
            if (replayed.syncErrorCode === "INSTANCE_MISMATCH") {
              return {
                kind: "instance_mismatch",
                message:
                  replayed.daemonError ??
                  "Local helper service instance mismatch; restart required",
              };
            }
            if (replayed.syncErrorCode === "CONFIG_CONFLICT") {
              // Confirmed folder-name/config conflict during replay: never fall
              // through to offline allocation/mkdir/openPath of a stale folder
              // name (Round 7 P1-08).
              return {
                kind: "config_conflict",
                message:
                  replayed.daemonError ??
                  "Folder settings changed elsewhere; refresh to resolve conflict",
              };
            }
            if (replayed.hasPendingSync || replayed.daemonStatus !== "online") {
              canCallEnsureOnline = false;
            } else {
              const foundAfterReplay = replayed.assistants.find(
                (item) => item.agentId === agentId,
              );
              if (
                foundAfterReplay?.effectivePath &&
                foundAfterReplay.registered !== false
              ) {
                return { kind: "ok", path: foundAfterReplay.effectivePath };
              }
            }
          }

          if (canCallEnsureOnline && this.#options.requestDaemon) {
            const tryEnsure = async (
              expectedRev: number | undefined,
            ): Promise<
              | { readonly status: "ok"; readonly path: string }
              | { readonly status: "conflict" }
              | {
                  readonly status: "allocation_exhausted";
                  readonly message: string;
                }
              | {
                  readonly status: "instance_mismatch";
                  readonly message: string;
                }
              | { readonly status: "instance_changed" }
              | { readonly status: "fallback" }
            > => {
              if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
                return { status: "instance_changed" };
              }
              try {
                const reqGen = ++scope.generation;
                const payload: Record<string, unknown> = {
                  agent_id: agentId,
                  ...(request.displayName
                    ? { display_name: request.displayName }
                    : {}),
                  ensure_agent: true,
                  ...(expectedRev !== undefined
                    ? { expected_revision: expectedRev }
                    : {}),
                };
                const ensured = await this.#options.requestDaemon!(
                  "PUT",
                  "/v1/storage/assistant-workspaces/config",
                  payload,
                  { headers: this.#daemonHeaders(capturedInstanceId) },
                );
                if (
                  !(await this.#isStillActiveInstance(capturedInstanceId)) ||
                  scope.generation !== reqGen
                ) {
                  return { status: "instance_changed" };
                }
                if (
                  ensured.status >= 200 &&
                  ensured.status < 300 &&
                  ensured.body &&
                  typeof ensured.body === "object"
                ) {
                  if (
                    !this.#responseMatchesInstance(
                      ensured.body,
                      capturedInstanceId,
                    )
                  ) {
                    return {
                      status: "instance_mismatch",
                      message:
                        "Local helper service instance mismatch; restart required",
                    };
                  }
                  const parsed = this.#parseDaemonSummary(
                    ensured.body,
                    capturedInstanceId,
                  );
                  updateConfirmedRevision(scope, parsed.configRevision);
                  const latestSaved =
                    this.#readScopedConfig(capturedInstanceId);
                  if (
                    !scope.pendingSync &&
                    (latestSaved.pendingOps?.length ?? 0) === 0
                  ) {
                    scope.summary = parsed;
                    const lostGrantIds = await this.#syncConfigFromSummary(
                      parsed,
                      capturedInstanceId,
                    );
                    if (lostGrantIds.length > 0) {
                      await this.#revokeOrphanedAutoGrants(lostGrantIds);
                    }
                  }
                  const found = parsed.assistants.find(
                    (item) => item.agentId === agentId,
                  );
                  if (found?.effectivePath) {
                    return { status: "ok", path: found.effectivePath };
                  }
                  return { status: "fallback" };
                }
                const errInfo = extractDaemonError(
                  ensured.body,
                  ensured.status,
                );
                if (errInfo.code === "INSTANCE_MISMATCH") {
                  return {
                    status: "instance_mismatch",
                    message: errInfo.message,
                  };
                }
                // Check dedicated exhaustion BEFORE generic 409 conflict (P2-06)!
                if (errInfo.code === "folder_allocation_exhausted") {
                  return {
                    status: "allocation_exhausted",
                    message: errInfo.message,
                  };
                }
                if (
                  errInfo.code === "CONFIG_CONFLICT" ||
                  ensured.status === 409
                ) {
                  return { status: "conflict" };
                }
                return { status: "fallback" };
              } catch {
                if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
                  return { status: "instance_changed" };
                }
                return { status: "fallback" };
              }
            };

            const persistConfirmedConflict = () => {
              const cur = this.#readScopedConfig(capturedInstanceId);
              if (!cur.hasConfirmedConflict) {
                this.#writeScopedConfig(capturedInstanceId, {
                  ...cur,
                  hasConfirmedConflict: true,
                });
              }
            };

            const savedNow = this.#readScopedConfig(capturedInstanceId);
            let knownRev = savedNow.hasConfirmedConflict
              ? undefined
              : (scope.confirmedRevision ?? savedNow.baseRevision);
            if (knownRev === undefined) {
              // Obtain current baseline revision before first online ensure_agent (P1-02).
              const { summary: preflight, acceptedFresh: preflightAccepted } =
                await this.#fetchLiveSummaryWithStatus(capturedInstanceId, {
                  allowInsideMutation: true,
                });
              if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
                return { kind: "instance_changed" };
              }
              if (preflight.syncErrorCode === "FOLDER_ALLOCATION_EXHAUSTED") {
                return {
                  kind: "allocation_exhausted",
                  message:
                    preflight.daemonError ??
                    "Could not allocate a non-colliding assistant folder name",
                };
              }
              if (preflight.syncErrorCode === "INSTANCE_MISMATCH") {
                return {
                  kind: "instance_mismatch",
                  message:
                    preflight.daemonError ??
                    "Local helper service instance mismatch; restart required",
                };
              }
              if (preflight.syncErrorCode === "CONFIG_CONFLICT") {
                return {
                  kind: "config_conflict",
                  message:
                    preflight.daemonError ??
                    "Folder settings changed elsewhere; refresh to resolve conflict",
                };
              }
              if (
                preflightAccepted &&
                preflight.daemonStatus === "online" &&
                !preflight.syncErrorCode &&
                preflight.instanceId === capturedInstanceId
              ) {
                const alreadyRegistered = preflight.assistants.find(
                  (item) =>
                    item.agentId === agentId && item.registered === true,
                );
                if (alreadyRegistered?.effectivePath) {
                  return { kind: "ok", path: alreadyRegistered.effectivePath };
                }
                knownRev = preflight.configRevision;
              }
            }
            if (knownRev !== undefined) {
              const firstAttempt = await tryEnsure(knownRev);
              if (firstAttempt.status === "instance_changed") {
                return { kind: "instance_changed" };
              }
              if (firstAttempt.status === "instance_mismatch") {
                return {
                  kind: "instance_mismatch",
                  message: firstAttempt.message,
                };
              }
              if (firstAttempt.status === "allocation_exhausted") {
                // Never retry or fall back into offline allocation on exhaustion (P2-06)!
                return {
                  kind: "allocation_exhausted",
                  message: firstAttempt.message,
                };
              }
              if (firstAttempt.status === "ok") {
                return { kind: "ok", path: firstAttempt.path };
              }
              if (firstAttempt.status === "conflict") {
                // Persist unresolved conflict IMMEDIATELY on first 409 before
                // refreshing (Round 10 R10-1): even if refresh returns a
                // dedicated error (INSTANCE_MISMATCH / FOLDER_ALLOCATION_EXHAUSTED)
                // or rejects a regressed lower revision, offline protection is
                // never lost; only a genuinely accepted authoritative summary
                // (#commitConfirmedSummarySync) clears the flag.
                persistConfirmedConflict();
                const { summary: refreshed, acceptedFresh: refreshedAccepted } =
                  await this.#fetchLiveSummaryWithStatus(capturedInstanceId, {
                    allowInsideMutation: true,
                  });
                if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
                  return { kind: "instance_changed" };
                }
                if (refreshed.syncErrorCode === "FOLDER_ALLOCATION_EXHAUSTED") {
                  return {
                    kind: "allocation_exhausted",
                    message:
                      refreshed.daemonError ??
                      "Could not allocate a non-colliding assistant folder name",
                  };
                }
                if (refreshed.syncErrorCode === "INSTANCE_MISMATCH") {
                  return {
                    kind: "instance_mismatch",
                    message:
                      refreshed.daemonError ??
                      "Local helper service instance mismatch; restart required",
                  };
                }
                // Only treat refresh as authoritative when THIS fetch was
                // genuinely accepted and committed (refreshedAccepted === true),
                // never when a lower revision fell back to stale scope.summary
                // or on ECONNRESET / OUTCOME_UNKNOWN (Round 9 R9-2, Round 10 R10-1).
                if (
                  refreshedAccepted &&
                  refreshed.daemonStatus === "online" &&
                  !refreshed.syncErrorCode &&
                  refreshed.instanceId === capturedInstanceId
                ) {
                  const found = refreshed.assistants.find(
                    (item) =>
                      item.agentId === agentId && item.registered === true,
                  );
                  if (found?.effectivePath) {
                    return { kind: "ok", path: found.effectivePath };
                  }
                  const retry = await tryEnsure(refreshed.configRevision);
                  if (retry.status === "instance_changed") {
                    return { kind: "instance_changed" };
                  }
                  if (retry.status === "instance_mismatch") {
                    persistConfirmedConflict();
                    return {
                      kind: "instance_mismatch",
                      message: retry.message,
                    };
                  }
                  if (retry.status === "allocation_exhausted") {
                    return {
                      kind: "allocation_exhausted",
                      message: retry.message,
                    };
                  }
                  if (retry.status === "ok") {
                    return { kind: "ok", path: retry.path };
                  }
                }
                // Single unresolved-conflict persistence exit (Round 8 R8-2,
                // Round 9 R9-2, Round 10 R10-1): re-persists if refreshedAccepted
                // had temporarily cleared the flag before retry conflicted/fell back.
                persistConfirmedConflict();
                return {
                  kind: "config_conflict",
                  message:
                    refreshed.daemonError ??
                    "Folder settings changed elsewhere; refresh to resolve conflict",
                };
              }
            }
          }

          // Daemon offline, replay still pending, or ensure unavailable:
          // Never fall through into offline folder creation/opening when this
          // instance has a persisted unresolved CONFIG_CONFLICT (Round 8 R8-2).
          const saved = this.#readScopedConfig(capturedInstanceId);
          if (saved.hasConfirmedConflict) {
            return {
              kind: "config_conflict",
              message:
                "Folder settings changed elsewhere; refresh to resolve conflict",
            };
          }
          const pathImpl = this.#platform === "win32" ? path.win32 : path.posix;
          const effectiveDefaultRoot =
            saved.defaultRoot || this.#builtInDefaultRoot();
          const maxProbes =
            this.#options.maxFolderCollisionProbes ??
            DEFAULT_MAX_FOLDER_COLLISION_PROBES;
          let overrides: Record<string, AssistantWorkspaceOverrideConfig>;
          let folderName: string;
          try {
            overrides = reconcileOfflineFolderCollisions(
              saved.overrides ?? {},
              effectiveDefaultRoot,
              this.#platform,
              maxProbes,
            );
            const existing = overrides[agentId];
            if (existing?.customPath) {
              return { kind: "ok", path: existing.customPath };
            }
            folderName = allocateOfflineFolderName(
              overrides,
              agentId,
              request.displayName,
              effectiveDefaultRoot,
              this.#platform,
              maxProbes,
            );
          } catch (err) {
            if (err instanceof AssistantFolderAllocationError) {
              return { kind: "allocation_exhausted", message: err.message };
            }
            throw err;
          }
          const existing = overrides[agentId];
          if (!existing || existing.folderName !== folderName) {
            overrides[agentId] = {
              ...(existing ?? {}),
              folderName,
            };
            const syncedOps = syncPendingOpsAllocatedFolders(
              saved.pendingOps,
              overrides,
            ).ops;
            const nextPendingOps = coalescePendingOps(syncedOps, {
              kind: "ensure_agent",
              agentId,
              ...(request.displayName
                ? { displayName: request.displayName }
                : {}),
              allocatedFolderName: folderName,
            });
            const nextBaseRev = saved.baseRevision ?? scope.confirmedRevision;
            const writeRes = this.#tryWriteScopedConfig(capturedInstanceId, {
              ...saved,
              overrides,
              pendingSync: true,
              pendingOps: nextPendingOps,
              ...(typeof nextBaseRev === "number"
                ? { baseRevision: nextBaseRev }
                : {}),
            });
            if (!writeRes.ok) {
              return {
                kind:
                  writeRes.code === "PENDING_QUEUE_FULL"
                    ? "queue_full"
                    : "allocation_exhausted",
                message: writeRes.message,
              };
            }
            scope.pendingSync = true;
            scope.summary = this.#buildOfflineSummary(capturedInstanceId);
          }
          return {
            kind: "ok",
            path: pathImpl.join(effectiveDefaultRoot, folderName),
          };
        },
      );
      if (openOutcome.kind === "queue_full") {
        return {
          ok: false,
          code: "PENDING_QUEUE_FULL",
          message: openOutcome.message,
        };
      }
      if (openOutcome.kind === "allocation_exhausted") {
        return {
          ok: false,
          code: "FOLDER_ALLOCATION_EXHAUSTED",
          message: openOutcome.message,
        };
      }
      if (openOutcome.kind === "instance_mismatch") {
        return {
          ok: false,
          code: "INSTANCE_MISMATCH",
          message: openOutcome.message,
        };
      }
      if (openOutcome.kind === "config_conflict") {
        return {
          ok: false,
          code: "CONFIG_CONFLICT",
          message: openOutcome.message,
        };
      }
      if (
        openOutcome.kind !== "ok" ||
        !(await this.#isStillActiveInstance(capturedInstanceId))
      ) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: "Active home changed while opening folder",
        };
      }
      return this.#openVerifiedVisibleDirectory(openOutcome.path, true);
    }

    // target === "assistant_legacy": strictly allowlisted under <daemonStateDir>/context-views!
    const summary = await this.getSummary();
    if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: "Active home changed while opening folder",
      };
    }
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

  async getDropInbox(request: { readonly agentId: string }) {
    const instanceId = await this.#computeInstanceId();
    await this.#getScope(instanceId).mutationChain;
    return this.#dropInboxRequest(instanceId, request.agentId);
  }

  async configureDropInbox(request: DesktopAssistantDropInboxUpdateRequest) {
    const instanceId = await this.#computeInstanceId();
    return this.#enqueueInstanceMutation(instanceId, () =>
      this.#dropInboxRequest(instanceId, request.agentId, request),
    );
  }

  async #dropInboxRequest(
    instanceId: string,
    agentId: string,
    update?: DesktopAssistantDropInboxUpdateRequest,
  ): Promise<DesktopAssistantDropInboxStatus> {
    if (
      !isValidOpaqueAgentId(agentId) ||
      !this.#options.requestDaemon ||
      !(await this.#isStillActiveInstance(instanceId))
    ) {
      throw new Error("Assistant Inbox unavailable");
    }
    const status = await requestDropInbox(
      this.#options.requestDaemon,
      this.#daemonHeaders(instanceId),
      agentId,
      update,
    );
    if (
      !(await this.#isStillActiveInstance(instanceId)) ||
      (status.instance_id !== undefined &&
        !this.#responseMatchesInstance(status, instanceId))
    ) {
      throw new Error("Assistant Inbox instance changed");
    }
    return status;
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
    const capturedInstanceId = await this.#computeInstanceId();
    return this.#enqueueInstanceMutation(capturedInstanceId, async () => {
      if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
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
      const scope = this.#getScope(capturedInstanceId);
      try {
        const res = await this.#options.requestDaemon!(
          "POST",
          "/v1/storage/assistant-workspaces/migrate",
          {
            agent_id: request.agentId,
            ...(request.displayName
              ? { display_name: request.displayName }
              : {}),
            ...(request.expectedConfigRevision !== undefined
              ? { expected_config_revision: request.expectedConfigRevision }
              : {}),
            ...(request.expectedTargetPath
              ? { expected_target_path: request.expectedTargetPath }
              : {}),
          },
          {
            timeoutMs: 60_000,
            headers: this.#daemonHeaders(capturedInstanceId),
          },
        );
        if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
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
          // Strictly validate BOTH instance_id and agent_id BEFORE recording
          // any migration receipt or destination path (P1-02)!
          const reportedAgentId = asString(raw.agent_id);
          if (
            !this.#responseMatchesInstance(raw, capturedInstanceId) ||
            reportedAgentId !== request.agentId
          ) {
            return {
              ok: false,
              status: "failed",
              code: "INSTANCE_MISMATCH",
              message:
                "Local helper service migration response did not match the active instance or assistant",
              copiedFiles: 0,
              copiedBytes: 0,
              skippedItems: 0,
              errorCodes: ["INSTANCE_MISMATCH"],
              errors: ["INSTANCE_MISMATCH"],
            };
          }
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
          const rawSummary = await this.#fetchLiveSummary(capturedInstanceId, {
            allowInsideMutation: true,
          }).catch(() => undefined);
          // Never mix another instance's summary into capturedInstanceId's
          // migration receipt if activeHome switched while refreshing (P1-04).
          const summary =
            rawSummary &&
            rawSummary.instanceId === capturedInstanceId &&
            (await this.#isStillActiveInstance(capturedInstanceId))
              ? rawSummary
              : undefined;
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
        if (errInfo.code === "INSTANCE_MISMATCH") {
          return {
            ok: false,
            status: "failed",
            code: "INSTANCE_MISMATCH",
            message: errInfo.message,
            copiedFiles: 0,
            copiedBytes: 0,
            skippedItems: 0,
            errorCodes: ["INSTANCE_MISMATCH"],
            errors: ["INSTANCE_MISMATCH"],
          };
        }
        if (errInfo.code === "folder_allocation_exhausted") {
          return {
            ok: false,
            status: "failed",
            code: "FOLDER_ALLOCATION_EXHAUSTED",
            message: errInfo.message,
            copiedFiles: 0,
            copiedBytes: 0,
            skippedItems: 0,
            errorCodes: ["FOLDER_ALLOCATION_EXHAUSTED"],
            errors: ["FOLDER_ALLOCATION_EXHAUSTED"],
          };
        }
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
        if (!(await this.#isStillActiveInstance(capturedInstanceId))) {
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
    });
  }
}
