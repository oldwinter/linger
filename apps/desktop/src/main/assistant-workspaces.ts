import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";

import {
  ALLOWED_ASSISTANT_WORKSPACE_OPEN_TARGETS,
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
  AssistantWorkspacesConfig,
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
  isWithinWorkspaceGrant,
  normalizeWorkspacePath,
  validateWorkspaceGrantPath,
  type ValidateWorkspaceGrantPathOptions,
} from "./workspace-grants.js";

const DEFAULT_ASSISTANTS_PARENT = "LingerX";
const DEFAULT_ASSISTANTS_CHILD = "Assistants";
const MAX_AGENT_ID_LEN = 128;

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
  readonly default_root?: unknown;
  readonly effective_default_root?: unknown;
  readonly is_custom_default_root?: unknown;
  readonly incomplete?: unknown;
  readonly assistants?: readonly RawDaemonAssistantWorkspaceItem[];
}

interface RawDaemonMigrateResult {
  readonly agent_id?: unknown;
  readonly destination_path?: unknown;
  readonly copied_files?: unknown;
  readonly copied_bytes?: unknown;
  readonly skipped_items?: unknown;
  readonly errors?: readonly unknown[];
}

export interface AssistantWorkspacesGrantAuthorizer {
  ensureAuthorizedPath(directory: string): Promise<WorkspaceGrant>;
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

function sanitizeOfflineFolderName(displayName: string | undefined): string {
  const raw = stripControlChars(displayName ?? "")
    .replace(/[/\\:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s]+|[.\s]+$/gu, "");
  let cleaned = raw && raw !== "." && raw !== ".." ? raw : "Assistant";
  if (cleaned.length > 48) {
    cleaned = cleaned.slice(0, 48).replace(/^[.\s]+|[.\s]+$/gu, "");
  }
  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "Assistant";
  }
  const stem = (cleaned.split(".")[0] ?? cleaned).trim().toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(stem)) {
    cleaned = `${cleaned}-folder`;
  }
  return cleaned;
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

export class AssistantWorkspacesBridge {
  readonly #options: AssistantWorkspacesBridgeOptions;
  readonly #platform: NodeJS.Platform;
  readonly #now: () => number;

  constructor(options: AssistantWorkspacesBridgeOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? (() => Date.now());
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
    const digest = createHash("sha256")
      .update(`${instanceName}\0${activeHome}\0${daemonStateDir}`)
      .digest("hex")
      .slice(0, 12);
    return `${instanceName}-${digest}`;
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
  ): DesktopAssistantWorkspacesSummary {
    const defaultRoot = this.#builtInDefaultRoot();
    const saved = this.#options.config?.get().assistantWorkspaces;
    const effectiveDefaultRoot = saved?.defaultRoot || defaultRoot;
    const isCustomDefaultRoot =
      Boolean(saved?.defaultRoot) &&
      normalizeWorkspacePath(effectiveDefaultRoot, this.#platform) !==
        normalizeWorkspacePath(defaultRoot, this.#platform);
    const pathImpl = this.#platform === "win32" ? path.win32 : path.posix;
    const assistants: DesktopAssistantWorkspaceItem[] = [];
    for (const [agentId, entry] of Object.entries(saved?.overrides ?? {})) {
      if (!isValidOpaqueAgentId(agentId)) continue;
      const folderName = entry.folderName || sanitizeOfflineFolderName(agentId);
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
      daemonStatus: "offline",
      ...(daemonError ? { daemonError } : {}),
      defaultRoot,
      effectiveDefaultRoot,
      isCustomDefaultRoot,
      incomplete: true,
      assistants,
    };
  }

  #syncConfigFromSummary(summary: DesktopAssistantWorkspacesSummary): void {
    const configStore = this.#options.config;
    if (!configStore) return;
    const prev = configStore.get().assistantWorkspaces;
    const overrides: NonNullable<AssistantWorkspacesConfig["overrides"]> = {
      ...(prev?.overrides ?? {}),
    };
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
    const next: AssistantWorkspacesConfig = {
      ...(summary.isCustomDefaultRoot
        ? { defaultRoot: summary.effectiveDefaultRoot }
        : {}),
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    };
    configStore.update({ assistantWorkspaces: next });
  }

  #persistLocalConfigPatch(patch: {
    readonly setDefaultRoot?: string | null;
    readonly agentId?: string;
    readonly displayName?: string;
    readonly setCustomPath?: string | null;
  }): AssistantWorkspacesConfig | undefined {
    const configStore = this.#options.config;
    if (!configStore) return undefined;
    const previous = configStore.get().assistantWorkspaces;
    const overrides: Record<
      string,
      { readonly customPath?: string; readonly folderName?: string }
    > = {
      ...(previous?.overrides ?? {}),
    };
    let defaultRoot = previous?.defaultRoot;
    if (patch.setDefaultRoot !== undefined) {
      defaultRoot = patch.setDefaultRoot ?? undefined;
    }
    if (patch.agentId && patch.setCustomPath !== undefined) {
      const existing = overrides[patch.agentId];
      const folderName =
        existing?.folderName ??
        sanitizeOfflineFolderName(patch.displayName ?? patch.agentId);
      if (patch.setCustomPath) {
        overrides[patch.agentId] = {
          customPath: patch.setCustomPath,
          folderName,
        };
      } else {
        overrides[patch.agentId] = { folderName };
      }
    }
    const next: AssistantWorkspacesConfig = {
      ...(defaultRoot ? { defaultRoot } : {}),
      ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
    };
    configStore.update({ assistantWorkspaces: next });
    return previous;
  }

  async getSummary(
    _request?: DesktopAssistantWorkspacesGetSummaryRequest,
  ): Promise<DesktopAssistantWorkspacesSummary> {
    const instanceId = await this.#computeInstanceId();
    if (!this.#options.requestDaemon) {
      return this.#buildOfflineSummary(
        instanceId,
        "Local helper service is unavailable",
      );
    }
    try {
      const res = await this.#options.requestDaemon(
        "GET",
        "/v1/storage/assistant-workspaces",
      );
      if (
        res.status >= 200 &&
        res.status < 300 &&
        res.body &&
        typeof res.body === "object"
      ) {
        const parsed = this.#parseDaemonSummary(res.body, instanceId);
        this.#syncConfigFromSummary(parsed);
        return parsed;
      }
      const errInfo = extractDaemonError(res.body, res.status);
      return this.#buildOfflineSummary(instanceId, errInfo.message);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Local helper service is offline";
      return this.#buildOfflineSummary(instanceId, msg);
    }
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

    if (this.#options.workspaceGrants) {
      try {
        await this.#options.workspaceGrants.ensureAuthorizedPath(validatedPath);
      } catch (err) {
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

    const previous = this.#persistLocalConfigPatch({
      setDefaultRoot: validatedPath,
    });
    return this.#pushConfigUpdate(
      { set_default_root: validatedPath },
      previous,
    );
  }

  async resetDefaultRoot(): Promise<DesktopAssistantWorkspaceActionResult> {
    const defaultRoot = this.#builtInDefaultRoot();
    if (this.#options.workspaceGrants) {
      await fs
        .mkdir(defaultRoot, { recursive: true, mode: 0o755 })
        .catch(() => undefined);
      await this.#options.workspaceGrants
        .ensureAuthorizedPath(defaultRoot)
        .catch(() => undefined);
    }
    const previous = this.#persistLocalConfigPatch({ setDefaultRoot: null });
    return this.#pushConfigUpdate({ set_default_root: "" }, previous);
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

    if (this.#options.workspaceGrants) {
      try {
        await this.#options.workspaceGrants.ensureAuthorizedPath(validatedPath);
      } catch (err) {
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

    const previous = this.#persistLocalConfigPatch({
      agentId: request.agentId,
      ...(request.displayName ? { displayName: request.displayName } : {}),
      setCustomPath: validatedPath,
    });
    return this.#pushConfigUpdate(
      {
        agent_id: request.agentId,
        ...(request.displayName ? { display_name: request.displayName } : {}),
        set_custom_path: validatedPath,
      },
      previous,
    );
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
    const previous = this.#persistLocalConfigPatch({
      agentId: request.agentId,
      setCustomPath: null,
    });
    return this.#pushConfigUpdate(
      {
        agent_id: request.agentId,
        set_custom_path: "",
      },
      previous,
    );
  }

  async #pushConfigUpdate(
    payload: Record<string, unknown>,
    previousConfig: AssistantWorkspacesConfig | undefined,
  ): Promise<DesktopAssistantWorkspaceActionResult> {
    const instanceId = await this.#computeInstanceId();
    if (!this.#options.requestDaemon) {
      return {
        ok: true,
        summary: this.#buildOfflineSummary(
          instanceId,
          "Local helper service is offline; saved for next launch",
        ),
      };
    }
    try {
      const res = await this.#options.requestDaemon(
        "PUT",
        "/v1/storage/assistant-workspaces/config",
        payload,
      );
      if (
        res.status >= 200 &&
        res.status < 300 &&
        res.body &&
        typeof res.body === "object"
      ) {
        const parsed = this.#parseDaemonSummary(res.body, instanceId);
        this.#syncConfigFromSummary(parsed);
        return { ok: true, summary: parsed };
      }
      const errInfo = extractDaemonError(res.body, res.status);
      // Roll back local Desktop config on explicit Daemon 4xx validation rejection.
      if (res.status >= 400 && res.status < 500 && this.#options.config) {
        this.#options.config.update({ assistantWorkspaces: previousConfig });
      }
      const mappedCode =
        errInfo.code === "invalid_agent_id"
          ? "INVALID_AGENT_ID"
          : errInfo.code === "unsafe_workspace_path"
            ? "UNSAFE_PATH"
            : "FAILED";
      return {
        ok: false,
        code: mappedCode,
        message: errInfo.message,
      };
    } catch (err) {
      if (classifyDaemonError(err) === "offline") {
        const msg =
          err instanceof Error
            ? err.message
            : "Local helper service is offline; saved for next launch";
        return {
          ok: true,
          summary: this.#buildOfflineSummary(instanceId, msg),
        };
      }
      return {
        ok: false,
        code: "FAILED",
        message:
          err instanceof Error
            ? err.message
            : "Failed to update assistant workspace configuration",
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

    if (target === "assistant_current") {
      let targetPath = "";
      if (this.#options.requestDaemon) {
        try {
          const ensured = await this.#options.requestDaemon(
            "PUT",
            "/v1/storage/assistant-workspaces/config",
            {
              agent_id: request.agentId,
              ...(request.displayName
                ? { display_name: request.displayName }
                : {}),
              ensure_agent: true,
            },
          );
          if (
            ensured.status >= 200 &&
            ensured.status < 300 &&
            ensured.body &&
            typeof ensured.body === "object"
          ) {
            const instanceId = await this.#computeInstanceId();
            const parsed = this.#parseDaemonSummary(ensured.body, instanceId);
            this.#syncConfigFromSummary(parsed);
            const found = parsed.assistants.find(
              (item) => item.agentId === request.agentId,
            );
            if (found?.effectivePath) {
              targetPath = found.effectivePath;
            }
          }
        } catch {
          // Fall back to summary/local config resolution below when daemon is offline.
        }
      }
      if (!targetPath) {
        const summary = await this.getSummary();
        const found = summary.assistants.find(
          (item) => item.agentId === request.agentId,
        );
        if (found?.effectivePath) {
          targetPath = found.effectivePath;
        } else {
          const pathImpl = this.#platform === "win32" ? path.win32 : path.posix;
          targetPath = pathImpl.join(
            summary.effectiveDefaultRoot,
            sanitizeOfflineFolderName(request.displayName ?? request.agentId),
          );
        }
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
        code: "INVALID_AGENT_ID",
        message: "Invalid assistant identifier",
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errors: [],
      };
    }
    if (!this.#options.requestDaemon) {
      return {
        ok: false,
        code: "DAEMON_OFFLINE",
        message: "Local helper service is unavailable",
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errors: [],
      };
    }
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        "/v1/storage/assistant-workspaces/migrate",
        {
          agent_id: request.agentId,
          ...(request.displayName ? { display_name: request.displayName } : {}),
        },
        { timeoutMs: 60_000 },
      );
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
        const summary = await this.getSummary({ forceRefresh: true }).catch(
          () => undefined,
        );
        return {
          ok: true,
          ...(asString(raw.destination_path)
            ? { destinationPath: asString(raw.destination_path) }
            : {}),
          copiedFiles: asNonNegInt(raw.copied_files),
          copiedBytes: asNonNegInt(raw.copied_bytes),
          skippedItems: asNonNegInt(raw.skipped_items),
          errors,
          ...(summary ? { summary } : {}),
        };
      }
      const errInfo = extractDaemonError(res.body, res.status);
      if (res.status === 409 || errInfo.code === "ASSISTANT_ACTIVE") {
        return {
          ok: false,
          code: "ASSISTANT_ACTIVE",
          message: errInfo.message,
          copiedFiles: 0,
          copiedBytes: 0,
          skippedItems: 0,
          errors: [errInfo.message],
        };
      }
      if (res.status >= 500) {
        return {
          ok: false,
          code: "OUTCOME_UNKNOWN",
          message: errInfo.message,
          copiedFiles: 0,
          copiedBytes: 0,
          skippedItems: 0,
          errors: [errInfo.message],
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
        code: mappedCode,
        message: errInfo.message,
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errors: [errInfo.message],
      };
    } catch (err) {
      const kind = classifyDaemonError(err);
      const message =
        err instanceof Error ? err.message : "Migration request failed";
      return {
        ok: false,
        code: kind === "offline" ? "DAEMON_OFFLINE" : "OUTCOME_UNKNOWN",
        message,
        copiedFiles: 0,
        copiedBytes: 0,
        skippedItems: 0,
        errors: [message],
      };
    }
  }
}
