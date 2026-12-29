import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  type Stats,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import type {
  DesktopCliStatus,
  DesktopLocalVaultAccessMode,
  DesktopLocalVaultActionResult,
  DesktopLocalVaultPickMountOptions,
  DesktopLocalVaultReindexItem,
  DesktopLocalVaultSearchResult,
  VaultSourceRequest,
  VaultSourceResult,
  DesktopLocalVaultStatus,
} from "../shared/api.js";
import type { VaultFileResolution } from "./deep-link.js";
import {
  isAbsolutePlatformPath,
  isWindowsDeviceNamespacePath,
  stripWindowsExtendedPrefix,
} from "./local-models-storage.js";
import { sanitizeXdgEnv } from "./open-url.js";
import { validateWorkspaceGrantPath } from "./workspace-grants.js";

const UNIX_CONTROL_SOCKET_MAX_BYTES = 100;
const CONTROL_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const VAULT_ID_RE = /^lvlt_[A-Za-z0-9_-]{8,64}$/;

export interface DaemonControlHttpResult {
  readonly status: number;
  readonly body: unknown;
}

export interface DaemonControlRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

export type DaemonControlRequester = (
  method: "GET" | "POST" | "PUT" | "DELETE",
  requestPath: string,
  payload?: unknown,
  options?: DaemonControlRequestOptions,
) => Promise<DaemonControlHttpResult>;

function computeWindowsControlPipePath(
  absoluteStateDir: string,
  ownerFileContent: string,
): string {
  const parsed = JSON.parse(ownerFileContent) as { nonce?: unknown };
  if (typeof parsed.nonce !== "string" || !parsed.nonce) {
    throw new Error("Local Daemon control pipe identity is unavailable");
  }
  const normalized = absoluteStateDir.replaceAll("\\", "/").toLowerCase();
  const digest = createHash("sha256")
    .update(`${normalized}\x00${parsed.nonce}`)
    .digest("hex");
  return `\\\\.\\pipe\\linger-computer-${digest}`;
}

function computeUnixControlSocketPath(absoluteStateDir: string): string {
  const colocated = path.join(absoluteStateDir, "control.sock");
  if (Buffer.byteLength(colocated) <= UNIX_CONTROL_SOCKET_MAX_BYTES) {
    return colocated;
  }
  const uid = process.getuid?.() ?? 0;
  const digest = createHash("sha256").update(absoluteStateDir).digest("hex");
  return path.join("/tmp", `sx-c-${String(uid)}-${digest}`, "control.sock");
}

/**
 * Computes the Local Computer Daemon control socket / Windows named pipe path
 * matching `apps/computer/local-daemon/internal/linger/control/listener_*.go`.
 */
export function resolveDaemonControlSocketPath(
  stateDirectory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const absolute = path.resolve(stateDirectory);
  if (platform === "win32") {
    const ownerFile = path.join(absolute, "daemon.lock", "owner.json");
    return computeWindowsControlPipePath(
      absolute,
      readFileSync(ownerFile, "utf8"),
    );
  }
  return computeUnixControlSocketPath(absolute);
}

/**
 * Async variant of resolveDaemonControlSocketPath avoiding synchronous
 * main-thread filesystem I/O when discovering the Windows control pipe nonce.
 */
export async function resolveDaemonControlSocketPathAsync(
  stateDirectory: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const absolute = path.resolve(stateDirectory);
  if (platform === "win32") {
    const ownerFile = path.join(absolute, "daemon.lock", "owner.json");
    const raw = await readFile(ownerFile, "utf8");
    return computeWindowsControlPipePath(absolute, raw);
  }
  return computeUnixControlSocketPath(absolute);
}

export type DaemonControlErrorKind =
  | "daemon_offline"
  | "timeout"
  | "aborted"
  | "connection_reset"
  | "response_truncated"
  | "transport_error";

/**
 * Structured error thrown by `createDaemonControlRequester` so callers can
 * reliably distinguish "daemon offline before request submission" from
 * indeterminate mid-flight failures (timeout, abort, connection reset) without
 * matching prose error strings.
 */
export class DaemonControlRequestError extends Error {
  readonly kind: DaemonControlErrorKind;
  readonly errnoCode?: string;

  constructor(
    kind: DaemonControlErrorKind,
    message: string,
    options?: { readonly errnoCode?: string; readonly cause?: unknown },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "DaemonControlRequestError";
    this.kind = kind;
    this.errnoCode = options?.errnoCode;
  }
}

function toDaemonControlRequestError(err: unknown): DaemonControlRequestError {
  if (err instanceof DaemonControlRequestError) {
    return err;
  }
  const errno =
    err && typeof err === "object"
      ? (err as { readonly code?: unknown; readonly name?: unknown })
      : undefined;
  const code = typeof errno?.code === "string" ? errno.code : undefined;
  const message =
    err instanceof Error ? err.message : "Local Computer Daemon request failed";
  if (
    code === "ENOENT" ||
    code === "ECONNREFUSED" ||
    code === "ENOTSOCK" ||
    code === "EACCES"
  ) {
    return new DaemonControlRequestError("daemon_offline", message, {
      errnoCode: code,
      cause: err,
    });
  }
  if (code === "ETIMEDOUT") {
    return new DaemonControlRequestError("timeout", message, {
      errnoCode: code,
      cause: err,
    });
  }
  if (errno?.name === "AbortError") {
    return new DaemonControlRequestError("aborted", message, {
      ...(code ? { errnoCode: code } : {}),
      cause: err,
    });
  }
  if (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ECONNABORTED" ||
    code === "ERR_STREAM_PREMATURE_CLOSE"
  ) {
    return new DaemonControlRequestError("connection_reset", message, {
      errnoCode: code,
      cause: err,
    });
  }
  return new DaemonControlRequestError("transport_error", message, {
    ...(code ? { errnoCode: code } : {}),
    cause: err,
  });
}

export function createDaemonControlRequester(
  resolveStateDirectory: () => string,
  platform: NodeJS.Platform = process.platform,
): DaemonControlRequester {
  return async (method, requestPath, payload, options) => {
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new DaemonControlRequestError(
        "aborted",
        "Daemon control request aborted",
      );
    }
    const bodyText = payload !== undefined ? JSON.stringify(payload) : "";
    const timeoutMs = options?.timeoutMs ?? CONTROL_TIMEOUT_MS;
    return await new Promise<DaemonControlHttpResult>((resolve, reject) => {
      let settled = false;
      let activeReq: http.ClientRequest | undefined;
      let activeRes: http.IncomingMessage | undefined;
      let overallTimer: ReturnType<typeof setTimeout> | undefined;

      const destroyActive = (err: Error) => {
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy(err);
        }
        if (activeReq && !activeReq.destroyed) {
          activeReq.destroy(err);
        }
      };

      const cleanup = () => {
        if (overallTimer !== undefined) {
          clearTimeout(overallTimer);
          overallTimer = undefined;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const finishResolve = (res: DaemonControlHttpResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toDaemonControlRequestError(err));
      };

      const abortNow = (err: DaemonControlRequestError) => {
        finishReject(err);
        destroyActive(err);
      };

      const onAbort = () => {
        abortNow(
          new DaemonControlRequestError(
            "aborted",
            "Daemon control request aborted",
          ),
        );
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        overallTimer = setTimeout(() => {
          abortNow(
            new DaemonControlRequestError(
              "timeout",
              "Timed out talking to Local Computer Daemon",
            ),
          );
        }, timeoutMs);
        overallTimer.unref?.();
      }

      void (async () => {
        let socketPath: string;
        try {
          const stateDir = resolveStateDirectory();
          socketPath = await resolveDaemonControlSocketPathAsync(
            stateDir,
            platform,
          );
        } catch (err) {
          const code =
            err && typeof err === "object"
              ? (err as { readonly code?: unknown }).code
              : undefined;
          finishReject(
            new DaemonControlRequestError(
              "daemon_offline",
              err instanceof Error
                ? err.message
                : "Local Computer Daemon control socket is unavailable",
              {
                ...(typeof code === "string" ? { errnoCode: code } : {}),
                cause: err,
              },
            ),
          );
          return;
        }
        if (settled || signal?.aborted) {
          finishReject(
            new DaemonControlRequestError(
              "aborted",
              "Daemon control request aborted",
            ),
          );
          return;
        }

        const req = http.request(
          {
            socketPath,
            path: requestPath,
            method,
            headers: {
              ...(options?.headers ?? {}),
              ...(bodyText.length > 0
                ? {
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(bodyText),
                  }
                : {}),
            },
          },
          (res) => {
            activeRes = res;
            if (settled) {
              res.on("error", () => {});
              res.destroy();
              return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            res.on("data", (chunk: Buffer) => {
              if (settled) return;
              total += chunk.length;
              if (total > MAX_RESPONSE_BYTES) {
                abortNow(
                  new DaemonControlRequestError(
                    "response_truncated",
                    "Daemon control response exceeded limit",
                  ),
                );
                return;
              }
              chunks.push(chunk);
            });
            res.on("error", (err) => {
              finishReject(err);
            });
            res.on("aborted", () => {
              finishReject(
                new DaemonControlRequestError(
                  "aborted",
                  "Daemon control response aborted",
                ),
              );
            });
            res.on("close", () => {
              if (!settled && !res.complete) {
                finishReject(
                  new DaemonControlRequestError(
                    "connection_reset",
                    "Daemon control response closed prematurely",
                  ),
                );
              }
            });
            res.on("end", () => {
              if (!res.complete) {
                finishReject(
                  new DaemonControlRequestError(
                    "connection_reset",
                    "Daemon control response ended prematurely",
                  ),
                );
                return;
              }
              const raw = Buffer.concat(chunks).toString("utf8");
              let decoded: unknown = null;
              if (raw.trim().length > 0) {
                try {
                  decoded = JSON.parse(raw);
                } catch {
                  decoded = { raw };
                }
              }
              finishResolve({ status: res.statusCode ?? 500, body: decoded });
            });
          },
        );
        activeReq = req;
        req.on("error", (err) => {
          finishReject(err);
        });
        req.on("close", () => {
          if (!settled && !activeRes) {
            finishReject(
              new DaemonControlRequestError(
                "connection_reset",
                "Daemon control connection closed before response",
              ),
            );
          }
        });
        req.setTimeout(timeoutMs, () => {
          abortNow(
            new DaemonControlRequestError(
              "timeout",
              "Timed out talking to Local Computer Daemon",
            ),
          );
        });
        if (bodyText.length > 0) {
          req.write(bodyText);
        }
        req.end();
      })();
    });
  };
}

function extractDaemonError(res: DaemonControlHttpResult): {
  code: string;
  message: string;
} {
  const doc = res.body as {
    error?: { code?: unknown; message?: unknown };
    code?: unknown;
    message?: unknown;
  } | null;
  const code =
    (typeof doc?.error?.code === "string" && doc.error.code) ||
    (typeof doc?.code === "string" && doc.code) ||
    "DAEMON_ERROR";
  const message =
    (typeof doc?.error?.message === "string" && doc.error.message) ||
    (typeof doc?.message === "string" && doc.message) ||
    `Local Daemon returned HTTP ${String(res.status)}`;
  return { code, message };
}

/**
 * Constructs a strict `obsidian://open` URI exclusively from host-verified
 * vault metadata and relative note path. Never accepts raw `obsidian://` input
 * from the renderer and never relaxes `sanitizeExternalUrl`.
 */
export function buildSafeObsidianOpenUri(params: {
  readonly vaultName: string;
  readonly relativePath: string;
  readonly heading?: string;
}): string {
  const vaultName = params.vaultName.trim();
  const relPath = params.relativePath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!vaultName || !relPath || relPath.includes("..")) {
    throw new Error("Invalid Obsidian target");
  }
  const heading = params.heading?.trim();
  const fileTarget = heading ? `${relPath}#${heading}` : relPath;
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(fileTarget)}`;
}

export interface LocalVaultsBridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
  readonly pickDirectory: () => Promise<string | undefined>;
  readonly openObsidianUri: (uri: string) => Promise<void>;
  readonly showItemInFolder: (filePath: string) => void;
  readonly resolveDaemonExecutable: () => string | Promise<string>;
  readonly nodeExecutable?: string;
  readonly windowsCliFsOps?: Partial<WindowsCliFsOps>;
  readonly resolveTenantId?: () => string | undefined;
  readonly resolveOwnerActorId?: () => string | undefined;
  readonly resolveEnv?: () => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly protectedPaths?: readonly string[];
}

export class LocalVaultsBridge {
  readonly #options: LocalVaultsBridgeOptions;

  constructor(options: LocalVaultsBridgeOptions) {
    this.#options = options;
  }

  async list(): Promise<readonly DesktopLocalVaultStatus[]> {
    const res = await this.#options.requestDaemon("GET", "/vaults");
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractDaemonError(res).message);
    }
    const items = (res.body as { items?: DesktopLocalVaultStatus[] } | null)
      ?.items;
    return Array.isArray(items) ? items : [];
  }

  async pickAndMount(
    options: DesktopLocalVaultPickMountOptions = {},
  ): Promise<DesktopLocalVaultStatus | null> {
    const picked = await this.#options.pickDirectory();
    if (!picked) return null;
    const platform = this.#options.platform ?? process.platform;
    const realDir = await realpath(picked);
    const rawHome = this.#options.homeDir ?? os.homedir();
    const realHome = await realpath(rawHome).catch(() => rawHome);
    validateWorkspaceGrantPath(realDir, {
      platform,
      homeDir: realHome,
      env: this.#options.env ?? process.env,
      ...(this.#options.protectedPaths
        ? { protectedPaths: this.#options.protectedPaths }
        : {}),
    });
    const tenantId = this.#options.resolveTenantId?.();
    const ownerActorId = this.#options.resolveOwnerActorId?.();
    const res = await this.#options.requestDaemon("POST", "/vaults/mount", {
      root_path: realDir,
      ...(options.label?.trim() ? { label: options.label.trim() } : {}),
      access_mode: options.accessMode ?? "read_only",
      ...(options.writableSubpath?.trim()
        ? { writable_subpath: options.writableSubpath.trim() }
        : {}),
      ...(tenantId ? { tenant_id: tenantId } : {}),
      ...(ownerActorId ? { owner_actor_id: ownerActorId } : {}),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractDaemonError(res).message);
    }
    return res.body as DesktopLocalVaultStatus;
  }

  async unmount(vaultId: string): Promise<DesktopLocalVaultActionResult> {
    if (!VAULT_ID_RE.test(vaultId)) {
      return {
        ok: false,
        code: "INVALID_VAULT_ID",
        message: "Invalid vault ID.",
      };
    }
    const res = await this.#options.requestDaemon("POST", "/vaults/unmount", {
      vault: vaultId,
    });
    if (res.status < 200 || res.status >= 300) {
      const err = extractDaemonError(res);
      return { ok: false, code: err.code, message: err.message };
    }
    return { ok: true };
  }

  async updateAccess(request: {
    readonly vaultId: string;
    readonly accessMode: DesktopLocalVaultAccessMode;
    readonly writableSubpath?: string;
    readonly label?: string;
  }): Promise<DesktopLocalVaultStatus> {
    if (!VAULT_ID_RE.test(request.vaultId)) {
      throw new Error("Invalid vault ID.");
    }
    const res = await this.#options.requestDaemon("POST", "/vaults/access", {
      vault_id: request.vaultId,
      access_mode: request.accessMode,
      ...(request.writableSubpath !== undefined
        ? { writable_subpath: request.writableSubpath }
        : {}),
      ...(request.label !== undefined ? { label: request.label } : {}),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractDaemonError(res).message);
    }
    return res.body as DesktopLocalVaultStatus;
  }

  async reindex(request?: {
    readonly vaultId?: string;
    readonly full?: boolean;
  }): Promise<readonly DesktopLocalVaultReindexItem[]> {
    const res = await this.#options.requestDaemon("POST", "/vaults/reindex", {
      ...(request?.vaultId ? { vault: request.vaultId } : {}),
      full: Boolean(request?.full),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractDaemonError(res).message);
    }
    const results = (
      res.body as { results?: DesktopLocalVaultReindexItem[] } | null
    )?.results;
    return Array.isArray(results) ? results : [];
  }

  async search(request: {
    readonly tenantId?: string;
    readonly mode?: "all" | "filename" | "content";
    readonly query: string;
    readonly vaultId?: string;
    readonly tags?: readonly string[];
    readonly pathPrefix?: string;
    readonly limit?: number;
  }): Promise<DesktopLocalVaultSearchResult> {
    const tenantId = this.#options.resolveTenantId?.() ?? "";
    const ownerActorId = this.#options.resolveOwnerActorId?.() ?? "";
    if (request.tenantId && request.tenantId !== tenantId) {
      throw new Error("Local vault search requires the enrolled tenant.");
    }
    const res = await this.#options.requestDaemon("POST", "/vaults/search", {
      query: request.query,
      ...(request.mode ? { mode: request.mode } : {}),
      caller: { tenant_id: tenantId, owner_actor_id: ownerActorId },
      ...(request.vaultId ? { vault: request.vaultId } : {}),
      ...(request.tags && request.tags.length > 0
        ? { tags: request.tags }
        : {}),
      ...(request.pathPrefix ? { path_prefix: request.pathPrefix } : {}),
      ...(request.limit ? { limit: request.limit } : {}),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(extractDaemonError(res).message);
    }
    return res.body as DesktopLocalVaultSearchResult;
  }

  // Require an exact enrolled owner and mount ID. The daemon also supports
  // labels and host-global mounts, neither of which grants a citation read.
  async readSource(request: VaultSourceRequest): Promise<VaultSourceResult> {
    const { actorId, tenantId, vaultId, relativePath } = request;
    const enrolled = () =>
      Boolean(actorId && tenantId) &&
      this.#options.resolveOwnerActorId?.() === actorId &&
      this.#options.resolveTenantId?.() === tenantId;
    if (
      !enrolled() ||
      !VAULT_ID_RE.test(vaultId) ||
      relativePath.trim() !== relativePath ||
      !/\.(?:md|markdown)$/iu.test(relativePath) ||
      relativePath.includes("\\") ||
      relativePath.includes(":") ||
      relativePath.split("/").some((part) => !part || part.startsWith("."))
    )
      return { status: "denied" };

    const authorized = async () => {
      const result = await this.#options.requestDaemon(
        "GET",
        `/vaults/status?vault=${vaultId}`,
      );
      const mount = result.body as Partial<DesktopLocalVaultStatus> | null;
      return (
        result.status === 200 &&
        enrolled() &&
        mount?.vault_id === vaultId &&
        mount.tenant_id === tenantId &&
        mount.owner_actor_id === actorId &&
        mount.status === "ready"
      );
    };
    try {
      if (!(await authorized())) return { status: "denied" };
      const res = await this.#options.requestDaemon("POST", "/vaults/read", {
        vault: vaultId,
        path: relativePath,
        max_chars: 16000,
      });
      if (!(await authorized())) return { status: "denied" };
      if (res.status !== 200) {
        const { code } = extractDaemonError(res);
        if (code === "VAULT_FILE_NOT_FOUND") return { status: "missing" };
        if (code === "VAULT_FILE_TOO_LARGE") return { status: "tooLarge" };
        return { status: "unavailable" };
      }
      const note = res.body as {
        vault_id?: string;
        rel_path?: string;
        truncated?: boolean;
        content?: string;
      } | null;
      if (
        note?.vault_id !== vaultId ||
        note.rel_path !== relativePath ||
        typeof note.content !== "string"
      )
        return { status: "denied" };
      if (note.truncated !== false) return { status: "tooLarge" };
      return { status: "ok", content: note.content };
    } catch {
      return { status: "unavailable" };
    }
  }

  async resolveFile(
    vaultRef: string,
    relativePath: string,
  ): Promise<VaultFileResolution | null> {
    const res = await this.#options.requestDaemon(
      "POST",
      "/vaults/resolve-file",
      {
        vault: vaultRef,
        relative_path: relativePath,
      },
    );
    if (res.status < 200 || res.status >= 300) {
      return null;
    }
    const resolved = res.body as Partial<VaultFileResolution> | null;
    if (
      !resolved ||
      typeof resolved.vault_id !== "string" ||
      typeof resolved.vault_name !== "string" ||
      typeof resolved.rel_path !== "string" ||
      typeof resolved.real_path !== "string"
    ) {
      return null;
    }
    return {
      vault_id: resolved.vault_id,
      vault_name: resolved.vault_name,
      is_obsidian_vault: Boolean(resolved.is_obsidian_vault),
      rel_path: resolved.rel_path,
      real_path: resolved.real_path,
    };
  }

  async openInObsidian(request: {
    readonly vaultId: string;
    readonly relativePath: string;
    readonly heading?: string;
  }): Promise<DesktopLocalVaultActionResult> {
    if (!VAULT_ID_RE.test(request.vaultId)) {
      return {
        ok: false,
        code: "INVALID_VAULT_ID",
        message: "Vault identifier is invalid.",
      };
    }
    const resolved = await this.resolveFile(
      request.vaultId,
      request.relativePath,
    );
    if (!resolved) {
      return {
        ok: false,
        code: "VAULT_FILE_NOT_FOUND",
        message: "Could not verify file inside the mounted vault.",
      };
    }
    if (!resolved.is_obsidian_vault) {
      // Fallback safely to OS file manager for non-Obsidian Markdown folders.
      this.#options.showItemInFolder(resolved.real_path);
      return { ok: true };
    }
    const uri = buildSafeObsidianOpenUri({
      vaultName: resolved.vault_name,
      relativePath: resolved.rel_path,
      ...(request.heading ? { heading: request.heading } : {}),
    });
    await this.#options.openObsidianUri(uri);
    return { ok: true };
  }

  async revealFile(request: {
    readonly vaultId: string;
    readonly relativePath: string;
  }): Promise<DesktopLocalVaultActionResult> {
    if (!VAULT_ID_RE.test(request.vaultId)) {
      return {
        ok: false,
        code: "INVALID_VAULT_ID",
        message: "Vault identifier is invalid.",
      };
    }
    const resolved = await this.resolveFile(
      request.vaultId,
      request.relativePath,
    );
    if (!resolved) {
      return {
        ok: false,
        code: "VAULT_FILE_NOT_FOUND",
        message: "Could not verify file inside the mounted vault.",
      };
    }
    this.#options.showItemInFolder(resolved.real_path);
    return { ok: true };
  }

  async getCliStatus(): Promise<DesktopCliStatus> {
    const platform = this.#options.platform ?? process.platform;
    const home = this.#options.homeDir ?? os.homedir();
    const env = this.#options.resolveEnv
      ? await this.#options.resolveEnv()
      : (this.#options.env ?? process.env);
    const daemonPath = await this.#options.resolveDaemonExecutable();

    const localAppData =
      platform === "win32"
        ? (getEnvCaseInsensitive(env, "LOCALAPPDATA") ??
          path.win32.join(home, "AppData", "Local"))
        : "";
    const targetDir =
      platform === "win32"
        ? path.win32.join(localAppData, "Programs", "LingerX", "bin")
        : path.join(home, ".local", "bin");
    const ext = platform === "win32" ? ".cmd" : "";
    const lingerPath = path.join(targetDir, `linger${ext}`);
    const lingerxPath = path.join(targetDir, `lingerx${ext}`);

    const rawPath =
      platform === "win32"
        ? (getEnvCaseInsensitive(env, "PATH") ?? "")
        : (env.PATH ?? "");
    const pathEntries = rawPath
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const onPath = pathEntries.some((entry) =>
      platform === "win32"
        ? entry.toLowerCase() === targetDir.toLowerCase()
        : path.resolve(entry) === path.resolve(targetDir),
    );

    const isWinDeviceDaemon =
      platform === "win32" && isWindowsDeviceNamespacePath(daemonPath);

    const installed = isWinDeviceDaemon
      ? false
      : platform === "win32"
        ? isWindowsCliInstalled({
            targetDir,
            lingerPath,
            lingerxPath,
            rawPath,
            ...(this.#options.windowsCliFsOps !== undefined
              ? { fsOps: this.#options.windowsCliFsOps }
              : {}),
          })
        : isPosixCliInstalled(lingerPath, lingerxPath, daemonPath);

    const shellSnippet =
      platform === "win32"
        ? `setx PATH "%PATH%;${targetDir}"`
        : `export PATH="${targetDir}:$PATH"`;

    const supported = isWinDeviceDaemon ? false : existsSync(daemonPath);

    return {
      supported,
      installed,
      targetDir,
      lingerPath,
      lingerxPath,
      daemonPath,
      onPath,
      shellSnippet,
    };
  }

  async installCli(): Promise<
    DesktopCliStatus & DesktopLocalVaultActionResult
  > {
    const status = await this.getCliStatus();
    const platform = this.#options.platform ?? process.platform;
    if (
      platform === "win32" &&
      isWindowsDeviceNamespacePath(status.daemonPath)
    ) {
      return {
        ...status,
        ok: false,
        code: "CLI_INSTALL_FAILED",
        message:
          "Refusing to generate Windows CLI wrapper for Win32 device namespace daemon path.",
      };
    }
    if (!status.supported) {
      return {
        ...status,
        ok: false,
        code: "DAEMON_BINARY_MISSING",
        message: "Local Computer Daemon binary was not found.",
      };
    }
    const env = this.#options.resolveEnv
      ? await this.#options.resolveEnv()
      : (this.#options.env ?? process.env);
    const rawPath =
      platform === "win32"
        ? (getEnvCaseInsensitive(env, "PATH") ?? "")
        : (env.PATH ?? "");
    try {
      if (platform === "win32") {
        installWindowsCliWrappers({
          targetDir: status.targetDir,
          daemonPath: status.daemonPath,
          rawPath,
          ...(this.#options.nodeExecutable !== undefined
            ? { nodePath: this.#options.nodeExecutable }
            : {}),
          ...(this.#options.windowsCliFsOps !== undefined
            ? { fsOps: this.#options.windowsCliFsOps }
            : {}),
        });
      } else {
        mkdirSync(status.targetDir, { recursive: true });
        for (const linkPath of [status.lingerPath, status.lingerxPath]) {
          // Use lstatSync rather than existsSync so dangling symlinks left behind
          // by upgrades or moved bundles are removed cleanly instead of throwing EEXIST.
          try {
            lstatSync(linkPath);
            unlinkSync(linkPath);
          } catch (error) {
            if (getErrnoCode(error) !== "ENOENT") {
              throw error;
            }
          }
          try {
            symlinkSync(status.daemonPath, linkPath);
          } catch {
            // Fallback executable wrapper if symlinks are disallowed.
            const wrapper = `#!/bin/sh\nexec "${status.daemonPath.replaceAll('"', '\\"')}" cli "$@"\n`;
            writeFileSync(linkPath, wrapper, { mode: 0o755 });
            chmodSync(linkPath, 0o755);
          }
        }
      }
      return {
        ...(await this.getCliStatus()),
        ok: true,
      };
    } catch (error) {
      let currentStatus: DesktopCliStatus;
      try {
        currentStatus = await this.getCliStatus();
      } catch {
        currentStatus = { ...status, installed: false };
      }
      return {
        ...currentStatus,
        ok: false,
        code: "CLI_INSTALL_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

const WINDOWS_CLI_LAUNCHER_NAME = ".linger-cli-launch.cjs";
const WINDOWS_CLI_LAUNCHER_HEADER = "// lingerx-cli-launcher:v1";
const WINDOWS_CLI_WRAPPER_MARKER = ":: lingerx-cli-wrapper:v1";
const WINDOWS_BUNDLED_NODE_REL = "..\\resources\\runtime\\bin\\node.exe";
const WINDOWS_STANDARD_DAEMON_BASENAME = "linger-computer-daemon.exe";
const WINDOWS_NODE_EXECUTABLE_BASENAME = "node.exe";
const WINDOWS_LEGACY_DAEMON_BASENAME_RE =
  /^linger-computer-daemon[^\\]*\.exe$/i;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;

function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return undefined;
}

function formatErrorWithCode(error: unknown): string {
  if (error instanceof Error) {
    const code = getErrnoCode(error);
    if (code && !error.message.includes(code)) {
      return `${code}: ${error.message}`;
    }
    return error.message;
  }
  return String(error);
}

function formatCleanupFailure(filePath: string, error: unknown): string {
  return `unlink ${filePath}: ${formatErrorWithCode(error)}`;
}

function isRegularFile(
  filePath: string,
  fsOps: Pick<WindowsCliFsOps, "statSync"> = DEFAULT_WINDOWS_CLI_FS_OPS,
): boolean {
  if (isWindowsDeviceNamespacePath(filePath)) return false;
  try {
    return fsOps.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isPosixCliEntryInstalled(
  entryPath: string,
  daemonPath: string,
): boolean {
  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(entryPath);
  } catch {
    return false;
  }
  if (lstat.isSymbolicLink()) {
    try {
      return readlinkSync(entryPath) === daemonPath && isRegularFile(entryPath);
    } catch {
      return false;
    }
  }
  if (!lstat.isFile() || lstat.size === 0 || (lstat.mode & 0o111) === 0) {
    return false;
  }
  try {
    const raw = readFileSync(entryPath, "utf8");
    const lines = raw.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n");
    if (lines.length !== 2 || lines[0] !== "#!/bin/sh") return false;
    const execMatch = /^exec "((?:\\.|[^"\\])*)" cli "\$@"$/.exec(
      lines[1] ?? "",
    );
    if (!execMatch?.[1]) return false;
    const unescapedTarget = execMatch[1].replaceAll('\\"', '"');
    return unescapedTarget === daemonPath && isRegularFile(unescapedTarget);
  } catch {
    return false;
  }
}

function isPosixCliInstalled(
  lingerPath: string,
  lingerxPath: string,
  daemonPath: string,
): boolean {
  return (
    isPosixCliEntryInstalled(lingerPath, daemonPath) &&
    isPosixCliEntryInstalled(lingerxPath, daemonPath)
  );
}

function hasUnsafeBatchPathChar(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || code === 0x22) {
      return true;
    }
  }
  return false;
}

function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) {
      return value;
    }
  }
  return undefined;
}

function isPurePrintableAsciiCrlf(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const allowed =
      code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0x7e);
    if (!allowed) return false;
  }
  return true;
}

function escapeBatchPercent(value: string): string {
  return value.replaceAll("%", "%%");
}

function unescapeBatchPercent(value: string): string {
  return value.replaceAll("%%", "%");
}

function encodePureAsciiJsString(value: string): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function splitBatchDp0Expr(batchExpr: string): {
  readonly isRelative: boolean;
  readonly pathPart: string;
} {
  if (batchExpr.toLowerCase().startsWith("%~dp0")) {
    return {
      isRelative: true,
      pathPart: unescapeBatchPercent(batchExpr.slice(5)),
    };
  }
  return {
    isRelative: false,
    pathPart: unescapeBatchPercent(batchExpr),
  };
}

function isValidBatchFilePathPart(pathPart: string): boolean {
  if (pathPart.length === 0 || pathPart.endsWith("\\")) return false;
  if (hasUnsafeBatchPathChar(pathPart)) return false;
  const base = path.win32.basename(pathPart);
  return base.length > 0 && base !== "." && base !== "..";
}

function isStrictWindowsNodeBasename(batchExprOrPath: string): boolean {
  const { pathPart } = splitBatchDp0Expr(batchExprOrPath);
  if (!isValidBatchFilePathPart(pathPart)) return false;
  return (
    path.win32.basename(pathPart).toLowerCase() ===
    WINDOWS_NODE_EXECUTABLE_BASENAME
  );
}

function resolveBatchExprToHostPath(
  batchExpr: string,
  targetDir: string,
  fsDir: string,
): string | undefined {
  const { isRelative, pathPart } = splitBatchDp0Expr(batchExpr);
  if (!isValidBatchFilePathPart(pathPart)) return undefined;
  if (isRelative) {
    const rel = pathPart.replace(/^\\+/, "");
    const resolvedWin = path.win32.resolve(targetDir, rel);
    if (fsDir === targetDir) {
      return resolvedWin;
    }
    const relFromTarget = path.win32.relative(targetDir, resolvedWin);
    if (
      relFromTarget.length === 0 ||
      path.win32.isAbsolute(relFromTarget) ||
      relFromTarget.startsWith("\\\\")
    ) {
      return undefined;
    }
    return resolveWindowsRelativeToHost(fsDir, relFromTarget);
  }
  return fsDir === targetDir ? pathPart : undefined;
}

function formatDirectWindowsCmd(
  targetExpr: string,
  normalizedDaemonPath: string,
): string {
  const isStandardBasename =
    path.win32.basename(normalizedDaemonPath).toLowerCase() ===
    WINDOWS_STANDARD_DAEMON_BASENAME;
  if (isStandardBasename) {
    return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${targetExpr}" cli %*\r\n`;
  }
  return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${WINDOWS_CLI_WRAPPER_MARKER}\r\n"${targetExpr}" cli %*\r\n`;
}

function buildWindowsLauncherContent(normalizedDaemonPath: string): string {
  return [
    WINDOWS_CLI_LAUNCHER_HEADER,
    '"use strict";',
    'const { spawnSync } = require("node:child_process");',
    `const target = ${encodePureAsciiJsString(normalizedDaemonPath)};`,
    'const result = spawnSync(target, ["cli", ...process.argv.slice(2)], {',
    '  stdio: "inherit",',
    "  windowsHide: false,",
    "});",
    "if (result.error) {",
    "  process.stderr.write(`${result.error.message}\\n`);",
    "  process.exit(1);",
    "}",
    'process.exit(typeof result.status === "number" ? result.status : 1);',
    "",
  ].join("\r\n");
}

function normalizeValidatedWindowsPath(
  rawPath: string,
  label: string,
  allowTrailingSeparator = false,
): string {
  if (!rawPath.trim() || hasUnsafeBatchPathChar(rawPath)) {
    throw new Error(
      `Refusing to generate Windows CLI wrapper for invalid ${label}.`,
    );
  }
  if (isWindowsDeviceNamespacePath(rawPath)) {
    throw new Error(
      `Refusing to generate Windows CLI wrapper for Win32 device namespace ${label}.`,
    );
  }
  const normalized = stripWindowsExtendedPrefix(rawPath).replaceAll("/", "\\");
  if (!isAbsolutePlatformPath(normalized, "win32")) {
    throw new Error(
      `Refusing to generate Windows CLI wrapper for non-absolute ${label}.`,
    );
  }
  if (!allowTrailingSeparator && normalized.endsWith("\\")) {
    throw new Error(
      `Refusing to generate Windows CLI wrapper for directory ${label}.`,
    );
  }
  return normalized;
}

function resolvePureAsciiWindowsExpr(
  normalizedTargetDir: string,
  normalizedFilePath: string,
): string | undefined {
  const targetRoot = path.win32.parse(normalizedTargetDir).root.toLowerCase();
  const fileRoot = path.win32.parse(normalizedFilePath).root.toLowerCase();
  if (targetRoot.endsWith("\\") && targetRoot === fileRoot) {
    const relative = path.win32.relative(
      normalizedTargetDir,
      normalizedFilePath,
    );
    if (
      relative.length > 0 &&
      !path.win32.isAbsolute(relative) &&
      !relative.startsWith("\\\\") &&
      PRINTABLE_ASCII_RE.test(relative)
    ) {
      return `%~dp0${escapeBatchPercent(relative)}`;
    }
  }
  if (PRINTABLE_ASCII_RE.test(normalizedFilePath)) {
    return escapeBatchPercent(normalizedFilePath);
  }
  return undefined;
}

export type WindowsCliWrapperPlan =
  | {
      readonly kind: "direct";
      readonly cmdContent: string;
    }
  | {
      readonly kind: "node-launcher";
      readonly launcherFileName: string;
      readonly launcherContent: string;
      readonly cmdContent: string;
      readonly explicitNodePath?: string;
    };

export interface PlanWindowsCliWrapperOptions {
  readonly targetDir: string;
  readonly daemonPath: string;
  readonly nodePath?: string;
}

/**
 * Plans a strictly 7-bit ASCII Windows cmd.exe CLI wrapper (`linger.cmd` /
 * `lingerx.cmd`) that disables delayed expansion (`!VAR!`) and stays immune to
 * CP936-vs-UTF-8 (`chcp 65001`) console codepage mismatches:
 * 1. Pure-ASCII relative `%~dp0` when `targetDir` and `daemonPath` share a
 *    root and cancel any non-ASCII prefix (standard & staged user installs).
 * 2. Pure-ASCII absolute path with `%` doubled to `%%` when `daemonPath` is
 *    pure 7-bit ASCII (cross-drive or cross-UNC-share ASCII paths).
 * 3. Unified non-ASCII fallback: pure-ASCII `.linger-cli-launch.cjs` Node
 *    launcher encoding the Unicode daemon path with `\uXXXX` escapes plus a
 *    4- or 5-line `LINGER_NODE` `.cmd` wrapper with a single final EOF command.
 */
export function planWindowsCliWrapper(
  options: PlanWindowsCliWrapperOptions,
): WindowsCliWrapperPlan {
  const normalizedTargetDir = normalizeValidatedWindowsPath(
    options.targetDir,
    "target directory",
    true,
  );
  const normalizedDaemonPath = normalizeValidatedWindowsPath(
    options.daemonPath,
    "daemon path",
  );

  const directExpr = resolvePureAsciiWindowsExpr(
    normalizedTargetDir,
    normalizedDaemonPath,
  );
  if (directExpr !== undefined) {
    return {
      kind: "direct",
      cmdContent: formatDirectWindowsCmd(directExpr, normalizedDaemonPath),
    };
  }

  const launcherContent = buildWindowsLauncherContent(normalizedDaemonPath);

  let normalizedNode: string | undefined;
  let nodeExpr: string | undefined;
  if (options.nodePath !== undefined) {
    normalizedNode = normalizeValidatedWindowsPath(
      options.nodePath,
      "node executable",
    );
    if (!isStrictWindowsNodeBasename(normalizedNode)) {
      throw new Error(
        "Refusing to generate Windows CLI wrapper for non-node.exe executable path.",
      );
    }
    nodeExpr = resolvePureAsciiWindowsExpr(normalizedTargetDir, normalizedNode);
    if (nodeExpr === undefined) {
      throw new Error(
        "Refusing to generate Windows CLI wrapper for non-ASCII node executable path.",
      );
    }
  }

  const bundledNodeExpr = `%~dp0${WINDOWS_BUNDLED_NODE_REL}`;
  // Select the Node executable into LINGER_NODE and invoke it as the single
  // final command at EOF (no parentheses around %*, no `call`, no `goto :eof`)
  // so cmd.exe propagates exact exit codes (0, 2, 6, 1) and never double-expands.
  // The trailing-backslash `if not exist "...\"` guard prevents cmd.exe on all
  // Windows versions (including Windows 11 26200+) from treating a directory at
  // the bundled node.exe path as an executable file.
  const cmdContent = nodeExpr
    ? [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        `set "LINGER_NODE=${nodeExpr}"`,
        `"%LINGER_NODE%" "%~dp0${WINDOWS_CLI_LAUNCHER_NAME}" %*`,
        "",
      ].join("\r\n")
    : [
        "@echo off",
        "setlocal DisableDelayedExpansion",
        'set "LINGER_NODE=node.exe"',
        `if exist "${bundledNodeExpr}" if not exist "${bundledNodeExpr}\\" set "LINGER_NODE=${bundledNodeExpr}"`,
        `"%LINGER_NODE%" "%~dp0${WINDOWS_CLI_LAUNCHER_NAME}" %*`,
        "",
      ].join("\r\n");

  return {
    kind: "node-launcher",
    launcherFileName: WINDOWS_CLI_LAUNCHER_NAME,
    launcherContent,
    cmdContent,
    ...(normalizedNode !== undefined
      ? { explicitNodePath: normalizedNode }
      : {}),
  };
}

export type ParsedWindowsCliWrapper =
  | {
      readonly kind: "direct";
      readonly version: "legacy" | "v1";
      readonly daemonExpr: string;
    }
  | {
      readonly kind: "node-launcher";
      readonly version: "legacy" | "v1";
      readonly defaultNodeExpr: string;
      readonly bundledNodeExpr?: string;
    };

/**
 * Strictly parses a known Linger Windows `.cmd` wrapper template. Any extra
 * lines, comments (including `rem linger-computer-daemon.exe`), missing
 * trailing `cli %*` / `%*`, or unowned script returns `null`.
 */
export function parseOwnedWindowsCliWrapper(
  raw: string,
): ParsedWindowsCliWrapper | null {
  if (raw.length === 0) return null;
  const normalized = raw.replaceAll("\r\n", "\n");
  if (normalized.includes("\r")) return null;
  const withoutTrailingNewline = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  const lines = withoutTrailingNewline.split("\n");
  if (lines[0] !== "@echo off") return null;

  // Legacy 2-line template: @echo off + "<daemon>" cli %*
  if (lines.length === 2) {
    const match = /^"([^"]+)" cli %\*$/.exec(lines[1] ?? "");
    if (!match?.[1]) return null;
    const { pathPart } = splitBatchDp0Expr(match[1]);
    if (
      !isValidBatchFilePathPart(pathPart) ||
      !WINDOWS_LEGACY_DAEMON_BASENAME_RE.test(path.win32.basename(pathPart))
    ) {
      return null;
    }
    return { kind: "direct", version: "legacy", daemonExpr: match[1] };
  }

  if (
    !isPurePrintableAsciiCrlf(raw) ||
    lines[1] !== "setlocal DisableDelayedExpansion"
  ) {
    return null;
  }

  // Standard Tier 1 / Tier 2 3-line template (109-byte NSIS/install.ps1 parity):
  // @echo off / setlocal DisableDelayedExpansion / "<linger-computer-daemon.exe>" cli %*
  if (lines.length === 3) {
    const match = /^"([^"]+)" cli %\*$/.exec(lines[2] ?? "");
    if (!match?.[1]) return null;
    const { pathPart } = splitBatchDp0Expr(match[1]);
    if (
      !isValidBatchFilePathPart(pathPart) ||
      path.win32.basename(pathPart).toLowerCase() !==
        WINDOWS_STANDARD_DAEMON_BASENAME
    ) {
      return null;
    }
    return { kind: "direct", version: "v1", daemonExpr: match[1] };
  }

  const expectedLauncherExec = `"%LINGER_NODE%" "%~dp0${WINDOWS_CLI_LAUNCHER_NAME}" %*`;

  // 4-line templates: either custom-basename Direct (exact ownership marker)
  // OR Tier 3 explicit Node.
  if (lines.length === 4) {
    if (lines[2] === WINDOWS_CLI_WRAPPER_MARKER) {
      const match = /^"([^"]+)" cli %\*$/.exec(lines[3] ?? "");
      if (!match?.[1]) return null;
      const { pathPart } = splitBatchDp0Expr(match[1]);
      if (!isValidBatchFilePathPart(pathPart)) {
        return null;
      }
      return { kind: "direct", version: "v1", daemonExpr: match[1] };
    }

    const nodeMatch = /^set "LINGER_NODE=([^"]+)"$/.exec(lines[2] ?? "");
    if (!nodeMatch?.[1] || lines[3] !== expectedLauncherExec) {
      return null;
    }
    if (!isStrictWindowsNodeBasename(nodeMatch[1])) {
      return null;
    }
    return {
      kind: "node-launcher",
      version: "v1",
      defaultNodeExpr: nodeMatch[1],
    };
  }

  // Tier 3 5-line bundled+PATH Node template (v1 with trailing-backslash
  // directory guard, or legacy unguarded / \NUL forms recognized only for
  // ownership upgrade):
  if (lines.length === 5) {
    const expectedBundled = `%~dp0${WINDOWS_BUNDLED_NODE_REL}`;
    if (
      lines[2] !== 'set "LINGER_NODE=node.exe"' ||
      lines[4] !== expectedLauncherExec
    ) {
      return null;
    }
    if (
      lines[3] ===
      `if exist "${expectedBundled}" if not exist "${expectedBundled}\\" set "LINGER_NODE=${expectedBundled}"`
    ) {
      return {
        kind: "node-launcher",
        version: "v1",
        defaultNodeExpr: "node.exe",
        bundledNodeExpr: expectedBundled,
      };
    }
    if (
      lines[3] ===
        `if exist "${expectedBundled}" set "LINGER_NODE=${expectedBundled}"` ||
      lines[3] ===
        `if exist "${expectedBundled}" if not exist "${expectedBundled}\\NUL" set "LINGER_NODE=${expectedBundled}"`
    ) {
      return {
        kind: "node-launcher",
        version: "legacy",
        defaultNodeExpr: "node.exe",
        bundledNodeExpr: expectedBundled,
      };
    }
    return null;
  }

  return null;
}

/**
 * Strictly parses `.linger-cli-launch.cjs` against the exact canonical
 * `// lingerx-cli-launcher:v1` template.
 */
export function parseOwnedWindowsLauncher(
  raw: string,
): { readonly target: string } | null {
  if (raw.length === 0 || !isPurePrintableAsciiCrlf(raw)) return null;
  const normalized = raw.replaceAll("\r\n", "\n");
  const lines = (
    normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  ).split("\n");
  if (lines[0] !== WINDOWS_CLI_LAUNCHER_HEADER) return null;
  const targetMatch = /^const target = ("(?:\\.|[^"\\])*");$/.exec(
    lines[3] ?? "",
  );
  if (!targetMatch?.[1]) return null;
  let decodedTarget: unknown;
  try {
    decodedTarget = JSON.parse(targetMatch[1]);
  } catch {
    return null;
  }
  if (typeof decodedTarget !== "string" || decodedTarget.length === 0) {
    return null;
  }
  const canonical = buildWindowsLauncherContent(decodedTarget).replaceAll(
    "\r\n",
    "\n",
  );
  return normalized === canonical ? { target: decodedTarget } : null;
}

export interface WindowsCliFsOps {
  readonly openSync: typeof openSync;
  readonly writeFileSync: typeof writeFileSync;
  readonly closeSync: typeof closeSync;
  readonly renameSync: typeof renameSync;
  readonly unlinkSync: typeof unlinkSync;
  readonly lstatSync: (filePath: string) => Stats;
  readonly statSync: (filePath: string) => Stats;
  readonly readFileSync: (filePath: string, encoding: "utf8") => string;
  readonly mkdirSync: typeof mkdirSync;
}

const DEFAULT_WINDOWS_CLI_FS_OPS: WindowsCliFsOps = {
  openSync,
  writeFileSync,
  closeSync,
  renameSync,
  unlinkSync,
  lstatSync,
  statSync,
  readFileSync,
  mkdirSync,
};

function inspectWrapperOwnership(
  wrapperPath: string,
  fsOps: WindowsCliFsOps,
): "absent" | "owned-file" {
  let stat: Stats;
  try {
    stat = fsOps.lstatSync(wrapperPath);
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") {
      return "absent";
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to write through symbolic link at ${path.basename(wrapperPath)}.`,
    );
  }
  if (!stat.isFile()) {
    throw new Error(
      `Refusing to overwrite non-file entry at ${path.basename(wrapperPath)}.`,
    );
  }
  const raw = fsOps.readFileSync(wrapperPath, "utf8");
  if (parseOwnedWindowsCliWrapper(raw) === null) {
    throw new Error(
      `Refusing to overwrite unowned file at ${path.basename(wrapperPath)}.`,
    );
  }
  return "owned-file";
}

function inspectLauncherOwnership(
  launcherPath: string,
  requiredForPlan: boolean,
  fsOps: WindowsCliFsOps,
): "absent" | "owned-file" | "unowned" {
  let stat: Stats;
  try {
    stat = fsOps.lstatSync(launcherPath);
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") {
      return "absent";
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    if (requiredForPlan) {
      throw new Error(
        `Refusing to write through symbolic link at ${WINDOWS_CLI_LAUNCHER_NAME}.`,
      );
    }
    return "unowned";
  }
  if (!stat.isFile()) {
    if (requiredForPlan) {
      throw new Error(
        `Refusing to overwrite non-file entry at ${WINDOWS_CLI_LAUNCHER_NAME}.`,
      );
    }
    return "unowned";
  }
  const raw = fsOps.readFileSync(launcherPath, "utf8");
  if (parseOwnedWindowsLauncher(raw) !== null) {
    return "owned-file";
  }
  if (requiredForPlan) {
    throw new Error(
      `Refusing to overwrite unowned file at ${WINDOWS_CLI_LAUNCHER_NAME}.`,
    );
  }
  return "unowned";
}

function stageTempFileExclusive(
  dir: string,
  content: string,
  fsOps: WindowsCliFsOps,
  cleanupFailures: string[],
): string {
  const tmpPath = path.join(
    dir,
    `.linger-tmp-${process.pid}-${randomBytes(8).toString("hex")}`,
  );
  const bytes = Buffer.from(content, "ascii");
  const fd = fsOps.openSync(
    tmpPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
    0o600,
  );
  let closed = false;
  try {
    fsOps.writeFileSync(fd, bytes);
    closed = true;
    fsOps.closeSync(fd);
    return tmpPath;
  } catch (error) {
    if (!closed) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Ignore secondary close error while cleaning up failed write.
      }
    }
    try {
      fsOps.unlinkSync(tmpPath);
    } catch (unlinkErr) {
      if (getErrnoCode(unlinkErr) !== "ENOENT") {
        cleanupFailures.push(formatCleanupFailure(tmpPath, unlinkErr));
      }
    }
    throw error;
  }
}

function findExecutableOnWindowsPath(
  executableName: string,
  rawPath: string,
  fsOps: Pick<WindowsCliFsOps, "statSync"> = DEFAULT_WINDOWS_CLI_FS_OPS,
): boolean {
  for (const entry of rawPath.split(";")) {
    const trimmed = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!trimmed) continue;
    if (isRegularFile(path.join(trimmed, executableName), fsOps)) {
      return true;
    }
  }
  return false;
}

function resolveWindowsRelativeToHost(
  fsDir: string,
  winRelative: string,
): string {
  const parts = winRelative.split("\\").filter((part) => part.length > 0);
  return path.resolve(fsDir, ...parts);
}

function verifyTier3NodeAvailable(
  plan: Extract<WindowsCliWrapperPlan, { readonly kind: "node-launcher" }>,
  targetDir: string,
  fsDir: string,
  rawPath: string,
  fsOps: WindowsCliFsOps,
): void {
  const parsed = parseOwnedWindowsCliWrapper(plan.cmdContent);
  if (!parsed || parsed.kind !== "node-launcher") {
    throw new Error(
      "Generated Windows CLI wrapper failed template verification.",
    );
  }

  if (parsed.bundledNodeExpr !== undefined) {
    const bundledNode = resolveBatchExprToHostPath(
      parsed.bundledNodeExpr,
      targetDir,
      fsDir,
    );
    const bundledOk =
      bundledNode !== undefined && isRegularFile(bundledNode, fsOps);
    const pathOk = findExecutableOnWindowsPath(
      parsed.defaultNodeExpr,
      rawPath,
      fsOps,
    );
    if (!bundledOk && !pathOk) {
      throw new Error(
        "Windows CLI launcher requires an available node.exe (bundled or on PATH), but none was found.",
      );
    }
    return;
  }

  // Explicit nodeExecutable branch: verify strict node.exe basename and regular file.
  if (!isStrictWindowsNodeBasename(parsed.defaultNodeExpr)) {
    throw new Error(
      `Configured Windows CLI node executable must be node.exe (got ${parsed.defaultNodeExpr}).`,
    );
  }
  const resolvedNode = resolveBatchExprToHostPath(
    parsed.defaultNodeExpr,
    targetDir,
    fsDir,
  );
  if (resolvedNode !== undefined && !isRegularFile(resolvedNode, fsOps)) {
    throw new Error(
      `Configured Windows CLI node executable was not found at ${resolvedNode}.`,
    );
  }
}

/**
 * Checks whether EITHER live alias (`linger.cmd` or `lingerx.cmd`) still
 * references `.linger-cli-launch.cjs`. Fails safe (`true`) if reading either
 * alias fails with any non-`ENOENT` error (e.g. locked file / EACCES / EPERM)
 * so `.linger-cli-launch.cjs` is never deleted while an unreadable alias may
 * still depend on it.
 */
function isLauncherReferencedOnDisk(
  lingerPath: string,
  lingerxPath: string,
  fsOps: Pick<WindowsCliFsOps, "readFileSync">,
): boolean {
  for (const wrapperPath of [lingerPath, lingerxPath]) {
    try {
      const raw = fsOps.readFileSync(wrapperPath, "utf8");
      if (raw.includes(WINDOWS_CLI_LAUNCHER_NAME)) return true;
      const parsed = parseOwnedWindowsCliWrapper(raw);
      if (parsed?.kind === "node-launcher") return true;
    } catch (error) {
      if (getErrnoCode(error) !== "ENOENT") {
        return true;
      }
    }
  }
  return false;
}

function hasUnreadableLiveAlias(
  lingerPath: string,
  lingerxPath: string,
  fsOps: Pick<WindowsCliFsOps, "readFileSync">,
): boolean {
  for (const wrapperPath of [lingerPath, lingerxPath]) {
    try {
      fsOps.readFileSync(wrapperPath, "utf8");
    } catch (error) {
      if (getErrnoCode(error) !== "ENOENT") {
        return true;
      }
    }
  }
  return false;
}

/**
 * Restores `backupPath` over `livePath` without ever deleting `livePath` before
 * the replacement is confirmed on disk. Tries direct `renameSync(backup, live)`
 * first; only when the OS/filesystem rejects overwriting an existing target
 * (`EEXIST`, `EPERM`, `EACCES`), moves `livePath` aside to a sibling displaced
 * path so `livePath` can be immediately restored if moving `backupPath` fails.
 */
function restoreBackupNonDestructively(
  livePath: string,
  backupPath: string,
  backupNonce: string,
  fsOps: WindowsCliFsOps,
  cleanupFailures: string[],
): void {
  try {
    fsOps.renameSync(backupPath, livePath);
    return;
  } catch (directErr) {
    const code = getErrnoCode(directErr);
    if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") {
      throw directErr;
    }
  }

  const displacedPath = `${livePath}.linger-displaced-${backupNonce}`;
  fsOps.renameSync(livePath, displacedPath);
  try {
    fsOps.renameSync(backupPath, livePath);
  } catch (restoreErr) {
    try {
      fsOps.renameSync(displacedPath, livePath);
    } catch (revertErr) {
      throw new Error(
        `${formatErrorWithCode(restoreErr)}; failed to restore displaced ${displacedPath}: ${formatErrorWithCode(revertErr)}`,
        { cause: revertErr },
      );
    }
    throw restoreErr;
  }

  try {
    fsOps.unlinkSync(displacedPath);
  } catch (unlinkErr) {
    if (getErrnoCode(unlinkErr) !== "ENOENT") {
      cleanupFailures.push(formatCleanupFailure(displacedPath, unlinkErr));
    }
  }
}

export interface InstallWindowsCliWrappersOptions {
  readonly targetDir: string;
  readonly daemonPath: string;
  readonly nodePath?: string;
  readonly rawPath?: string;
  readonly fsTargetDir?: string;
  readonly fsOps?: Partial<WindowsCliFsOps>;
}

/**
 * Installs `linger.cmd` and `lingerx.cmd` (plus `.linger-cli-launch.cjs` for
 * Tier 3 non-ASCII daemon paths) transactionally:
 * - Phase 0 (read-only preflight): validates paths, enforces strict template
 *   ownership on all existing entries, and verifies Tier 3 Node availability
 *   BEFORE touching disk.
 * - Phase 1 (pre-stage): stages ALL new temp files via `O_CREAT | O_EXCL` with
 *   leak-free `closeSync` cleanup and tracked unlink errors before modifying
 *   any live file.
 * - Phase 2 (zero-allocation rename commit & rollback): backs up live targets
 *   via `renameSync`, moves staged files into place, rolls back via `renameSync`
 *   on mid-commit failure (works even under ENOSPC), guards every deletion of
 *   `.linger-cli-launch.cjs` with `isLauncherReferencedOnDisk`, and surfaces
 *   rollback and temp/backup cleanup failures explicitly.
 */
export function installWindowsCliWrappers(
  options: InstallWindowsCliWrappersOptions,
): WindowsCliWrapperPlan {
  const fsOps: WindowsCliFsOps = {
    ...DEFAULT_WINDOWS_CLI_FS_OPS,
    ...options.fsOps,
  };
  const plan = planWindowsCliWrapper({
    targetDir: options.targetDir,
    daemonPath: options.daemonPath,
    ...(options.nodePath !== undefined ? { nodePath: options.nodePath } : {}),
  });

  if (!isPurePrintableAsciiCrlf(plan.cmdContent)) {
    throw new Error(
      "Generated Windows CLI wrapper unexpectedly contained non-ASCII characters.",
    );
  }
  if (
    plan.kind === "node-launcher" &&
    !isPurePrintableAsciiCrlf(plan.launcherContent)
  ) {
    throw new Error(
      "Generated Windows CLI launcher unexpectedly contained non-ASCII characters.",
    );
  }

  const fsDir = options.fsTargetDir ?? options.targetDir;
  const lingerPath = path.join(fsDir, "linger.cmd");
  const lingerxPath = path.join(fsDir, "lingerx.cmd");
  const launcherPath = path.join(fsDir, WINDOWS_CLI_LAUNCHER_NAME);

  // Phase 0: Read-only preflight (ownership + Tier 3 Node availability).
  const prevLinger = inspectWrapperOwnership(lingerPath, fsOps);
  const prevLingerx = inspectWrapperOwnership(lingerxPath, fsOps);
  const prevLauncher = inspectLauncherOwnership(
    launcherPath,
    plan.kind === "node-launcher",
    fsOps,
  );
  if (plan.kind === "node-launcher") {
    verifyTier3NodeAvailable(
      plan,
      options.targetDir,
      fsDir,
      options.rawPath ?? "",
      fsOps,
    );
  }

  // Phase 1: Pre-stage ALL new files before modifying any live file.
  fsOps.mkdirSync(fsDir, { recursive: true });
  const pendingSpec: Array<{
    readonly livePath: string;
    readonly existed: boolean;
    readonly content: string;
  }> = [];
  if (plan.kind === "node-launcher") {
    pendingSpec.push({
      livePath: launcherPath,
      existed: prevLauncher !== "absent",
      content: plan.launcherContent,
    });
  }
  pendingSpec.push(
    {
      livePath: lingerPath,
      existed: prevLinger !== "absent",
      content: plan.cmdContent,
    },
    {
      livePath: lingerxPath,
      existed: prevLingerx !== "absent",
      content: plan.cmdContent,
    },
  );

  interface CommitItem {
    readonly livePath: string;
    readonly existed: boolean;
    readonly stagedTmpPath: string;
    backupPath?: string;
    liveMovedToBackup: boolean;
    stagedMovedToLive: boolean;
  }

  const cleanupFailures: string[] = [];
  const commitItems: CommitItem[] = [];
  try {
    for (const spec of pendingSpec) {
      const stagedTmpPath = stageTempFileExclusive(
        fsDir,
        spec.content,
        fsOps,
        cleanupFailures,
      );
      commitItems.push({
        livePath: spec.livePath,
        existed: spec.existed,
        stagedTmpPath,
        liveMovedToBackup: false,
        stagedMovedToLive: false,
      });
    }
  } catch (stageError) {
    for (const staged of commitItems) {
      try {
        fsOps.unlinkSync(staged.stagedTmpPath);
      } catch (unlinkErr) {
        if (getErrnoCode(unlinkErr) !== "ENOENT") {
          cleanupFailures.push(
            formatCleanupFailure(staged.stagedTmpPath, unlinkErr),
          );
        }
      }
    }
    if (cleanupFailures.length > 0) {
      throw new Error(
        `Failed to stage Windows CLI wrappers (${formatErrorWithCode(stageError)}); cleanup failed: ${cleanupFailures.join("; ")}`,
        { cause: stageError },
      );
    }
    throw stageError;
  }

  // Phase 2: Rename-based backup + commit + zero-allocation rename rollback.
  const backupNonce = `${process.pid}-${randomBytes(8).toString("hex")}`;
  try {
    for (const item of commitItems) {
      if (item.existed) {
        const backupPath = `${item.livePath}.linger-bak-${backupNonce}`;
        fsOps.renameSync(item.livePath, backupPath);
        item.backupPath = backupPath;
        item.liveMovedToBackup = true;
      }
      fsOps.renameSync(item.stagedTmpPath, item.livePath);
      item.stagedMovedToLive = true;
    }
  } catch (commitError) {
    const rollbackErrors: string[] = [];
    let aliasRollbackFailed = false;
    for (let i = commitItems.length - 1; i >= 0; i -= 1) {
      const item = commitItems[i]!;
      const isLauncherItem = item.livePath === launcherPath;
      if (item.liveMovedToBackup && item.backupPath !== undefined) {
        if (item.stagedMovedToLive) {
          if (
            isLauncherItem &&
            (aliasRollbackFailed ||
              hasUnreadableLiveAlias(lingerPath, lingerxPath, fsOps))
          ) {
            // An alias failed to roll back cleanly (or cannot be read).
            // Keep BOTH the live new .cjs AND the old backup intact rather
            // than overwriting or deleting the live .cjs.
            rollbackErrors.push(
              `preserve ${item.livePath} and backup ${item.backupPath}: live alias rollback incomplete or unreadable`,
            );
            continue;
          }
          try {
            restoreBackupNonDestructively(
              item.livePath,
              item.backupPath,
              backupNonce,
              fsOps,
              cleanupFailures,
            );
            item.liveMovedToBackup = false;
            item.stagedMovedToLive = false;
          } catch (err) {
            if (!isLauncherItem) {
              aliasRollbackFailed = true;
            }
            rollbackErrors.push(
              `restore ${path.basename(item.livePath)} (${item.backupPath}): ${formatErrorWithCode(err)}`,
            );
          }
        } else {
          try {
            fsOps.unlinkSync(item.stagedTmpPath);
          } catch (unlinkErr) {
            if (getErrnoCode(unlinkErr) !== "ENOENT") {
              cleanupFailures.push(
                formatCleanupFailure(item.stagedTmpPath, unlinkErr),
              );
            }
          }
          try {
            fsOps.renameSync(item.backupPath, item.livePath);
            item.liveMovedToBackup = false;
          } catch (err) {
            if (!isLauncherItem) {
              aliasRollbackFailed = true;
            }
            rollbackErrors.push(
              `restore ${path.basename(item.livePath)} (${item.backupPath}): ${formatErrorWithCode(err)}`,
            );
          }
        }
      } else if (item.stagedMovedToLive) {
        if (
          isLauncherItem &&
          (aliasRollbackFailed ||
            isLauncherReferencedOnDisk(lingerPath, lingerxPath, fsOps))
        ) {
          // Preserve .linger-cli-launch.cjs whenever either live alias still
          // references it or cannot be read after a partial rollback failure.
          rollbackErrors.push(
            `preserve ${item.livePath}: live alias still references launcher or cannot be read`,
          );
          continue;
        }
        try {
          fsOps.unlinkSync(item.livePath);
          item.stagedMovedToLive = false;
        } catch (err) {
          if (getErrnoCode(err) !== "ENOENT") {
            if (!isLauncherItem) {
              aliasRollbackFailed = true;
            }
            rollbackErrors.push(
              `remove staged ${item.livePath}: ${formatErrorWithCode(err)}`,
            );
          }
        }
      } else {
        try {
          fsOps.unlinkSync(item.stagedTmpPath);
        } catch (unlinkErr) {
          if (getErrnoCode(unlinkErr) !== "ENOENT") {
            cleanupFailures.push(
              formatCleanupFailure(item.stagedTmpPath, unlinkErr),
            );
          }
        }
      }
    }

    const details: string[] = [];
    if (rollbackErrors.length > 0) {
      details.push(`rollback failed: ${rollbackErrors.join("; ")}`);
    }
    if (cleanupFailures.length > 0) {
      details.push(`cleanup failed: ${cleanupFailures.join("; ")}`);
    }
    if (details.length > 0) {
      throw new Error(
        `Failed to install Windows CLI wrappers (${formatErrorWithCode(commitError)}); ${details.join("; ")}`,
        { cause: commitError },
      );
    }
    throw commitError;
  }

  // Phase 3: Post-commit cleanup of backup files and obsolete owned launcher
  // ONLY AFTER both wrappers committed and neither live wrapper references it.
  for (const item of commitItems) {
    if (item.backupPath !== undefined) {
      try {
        fsOps.unlinkSync(item.backupPath);
      } catch (unlinkErr) {
        if (getErrnoCode(unlinkErr) !== "ENOENT") {
          cleanupFailures.push(
            formatCleanupFailure(item.backupPath, unlinkErr),
          );
        }
      }
    }
  }
  if (
    plan.kind === "direct" &&
    prevLauncher === "owned-file" &&
    !isLauncherReferencedOnDisk(lingerPath, lingerxPath, fsOps)
  ) {
    try {
      fsOps.unlinkSync(launcherPath);
    } catch (unlinkErr) {
      if (getErrnoCode(unlinkErr) !== "ENOENT") {
        cleanupFailures.push(formatCleanupFailure(launcherPath, unlinkErr));
      }
    }
  }
  if (cleanupFailures.length > 0) {
    throw new Error(
      `Windows CLI wrappers were updated, but cleanup failed: ${cleanupFailures.join("; ")}`,
    );
  }

  return plan;
}

export interface CheckWindowsCliInstalledOptions {
  readonly targetDir: string;
  readonly fsTargetDir?: string;
  readonly lingerPath: string;
  readonly lingerxPath: string;
  readonly rawPath?: string;
  readonly fsOps?: Partial<
    Pick<WindowsCliFsOps, "lstatSync" | "statSync" | "readFileSync">
  >;
}

/**
 * Verifies that BOTH `linger.cmd` and `lingerx.cmd` match exact owned Linger
 * wrapper templates (including trailing `cli %*` / `%*`), agree with each
 * other (no split-brain after partial rollback), AND that every referenced
 * daemon binary, `.linger-cli-launch.cjs` launcher, and Node binary exists as
 * a regular file (never probing Win32 device namespace paths).
 */
export function isWindowsCliInstalled(
  options: CheckWindowsCliInstalledOptions,
): boolean {
  const fsDir = options.fsTargetDir ?? options.targetDir;
  if (
    isWindowsDeviceNamespacePath(options.targetDir) ||
    isWindowsDeviceNamespacePath(fsDir)
  ) {
    return false;
  }
  const fsOps: Pick<
    WindowsCliFsOps,
    "lstatSync" | "statSync" | "readFileSync"
  > = {
    lstatSync: options.fsOps?.lstatSync ?? DEFAULT_WINDOWS_CLI_FS_OPS.lstatSync,
    statSync: options.fsOps?.statSync ?? DEFAULT_WINDOWS_CLI_FS_OPS.statSync,
    readFileSync:
      options.fsOps?.readFileSync ?? DEFAULT_WINDOWS_CLI_FS_OPS.readFileSync,
  };
  const sameHostFs = fsDir === options.targetDir;
  let firstRaw: string | undefined;

  for (const wrapperPath of [options.lingerPath, options.lingerxPath]) {
    if (isWindowsDeviceNamespacePath(wrapperPath)) return false;
    let stat: Stats;
    try {
      stat = fsOps.lstatSync(wrapperPath);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    let raw: string;
    try {
      raw = fsOps.readFileSync(wrapperPath, "utf8");
    } catch {
      return false;
    }
    if (firstRaw === undefined) {
      firstRaw = raw;
    } else if (raw !== firstRaw) {
      return false;
    }
    const parsed = parseOwnedWindowsCliWrapper(raw);
    if (parsed === null || !isPurePrintableAsciiCrlf(raw)) return false;

    if (parsed.kind === "direct") {
      if (
        isWindowsDeviceNamespacePath(
          splitBatchDp0Expr(parsed.daemonExpr).pathPart,
        )
      ) {
        return false;
      }
      const resolvedDaemon = resolveBatchExprToHostPath(
        parsed.daemonExpr,
        options.targetDir,
        fsDir,
      );
      if (
        resolvedDaemon !== undefined &&
        !isRegularFile(resolvedDaemon, fsOps)
      ) {
        return false;
      }
      continue;
    }

    if (parsed.version === "legacy") return false;

    // Tier 3: verify owned non-symlink .linger-cli-launch.cjs + target + Node.
    const launcherPath = path.join(fsDir, WINDOWS_CLI_LAUNCHER_NAME);
    if (isWindowsDeviceNamespacePath(launcherPath)) return false;
    let launcherStat: Stats;
    try {
      launcherStat = fsOps.lstatSync(launcherPath);
    } catch {
      return false;
    }
    if (!launcherStat.isFile() || launcherStat.isSymbolicLink()) return false;
    let launcherRaw: string;
    try {
      launcherRaw = fsOps.readFileSync(launcherPath, "utf8");
    } catch {
      return false;
    }
    const parsedLauncher = parseOwnedWindowsLauncher(launcherRaw);
    if (parsedLauncher === null) return false;
    if (isWindowsDeviceNamespacePath(parsedLauncher.target)) {
      return false;
    }
    if (sameHostFs && !isRegularFile(parsedLauncher.target, fsOps)) {
      return false;
    }

    if (parsed.bundledNodeExpr !== undefined) {
      const bundledNode = resolveBatchExprToHostPath(
        parsed.bundledNodeExpr,
        options.targetDir,
        fsDir,
      );
      if (
        !(bundledNode !== undefined && isRegularFile(bundledNode, fsOps)) &&
        !findExecutableOnWindowsPath(
          parsed.defaultNodeExpr,
          options.rawPath ?? "",
          fsOps,
        )
      ) {
        return false;
      }
    } else if (parsed.defaultNodeExpr.toLowerCase() === "node.exe") {
      if (
        !findExecutableOnWindowsPath("node.exe", options.rawPath ?? "", fsOps)
      ) {
        return false;
      }
    } else {
      if (!isStrictWindowsNodeBasename(parsed.defaultNodeExpr)) {
        return false;
      }
      if (
        isWindowsDeviceNamespacePath(
          splitBatchDp0Expr(parsed.defaultNodeExpr).pathPart,
        )
      ) {
        return false;
      }
      const resolvedNode = resolveBatchExprToHostPath(
        parsed.defaultNodeExpr,
        options.targetDir,
        fsDir,
      );
      if (resolvedNode !== undefined && !isRegularFile(resolvedNode, fsOps)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Safely opens an already-validated `obsidian://open?...` URI on Linux via
 * `xdg-open` with sanitized env (on macOS/Windows callers use `shell.openExternal`).
 */
export async function openObsidianUriOnLinux(uri: string): Promise<void> {
  if (!uri.startsWith("obsidian://open?")) {
    throw new Error("Refusing non-Obsidian URI");
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn("xdg-open", [uri], {
      detached: true,
      stdio: "ignore",
      env: sanitizeXdgEnv(),
      windowsHide: true,
    });
    child.once("error", reject);
    child.unref();
    resolve();
  });
}
