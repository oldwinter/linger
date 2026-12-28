import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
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
    readonly query: string;
    readonly vaultId?: string;
    readonly tags?: readonly string[];
    readonly pathPrefix?: string;
    readonly limit?: number;
  }): Promise<DesktopLocalVaultSearchResult> {
    const res = await this.#options.requestDaemon("POST", "/vaults/search", {
      query: request.query,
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

    const targetDir =
      platform === "win32"
        ? path.win32.join(
            env.LOCALAPPDATA ?? path.win32.join(home, "AppData", "Local"),
            "Programs",
            "LingerX",
            "bin",
          )
        : path.join(home, ".local", "bin");
    const ext = platform === "win32" ? ".cmd" : "";
    const lingerPath = path.join(targetDir, `linger${ext}`);
    const lingerxPath = path.join(targetDir, `lingerx${ext}`);

    const pathEntries = (env.PATH ?? "")
      .split(platform === "win32" ? ";" : ":")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const onPath = pathEntries.some((entry) =>
      platform === "win32"
        ? entry.toLowerCase() === targetDir.toLowerCase()
        : path.resolve(entry) === path.resolve(targetDir),
    );

    const installed =
      existsSync(lingerPath) &&
      (platform === "win32" ||
        (() => {
          try {
            const stat = lstatSync(lingerPath);
            return stat.isSymbolicLink()
              ? readlinkSync(lingerPath) === daemonPath
              : stat.isFile();
          } catch {
            return false;
          }
        })());

    const shellSnippet =
      platform === "win32"
        ? `setx PATH "%PATH%;${targetDir}"`
        : `export PATH="${targetDir}:$PATH"`;

    return {
      supported: existsSync(daemonPath),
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
    if (!status.supported) {
      return {
        ...status,
        ok: false,
        code: "DAEMON_BINARY_MISSING",
        message: "Local Computer Daemon binary was not found.",
      };
    }
    const platform = this.#options.platform ?? process.platform;
    try {
      mkdirSync(status.targetDir, { recursive: true });
      for (const linkPath of [status.lingerPath, status.lingerxPath]) {
        // Use lstatSync rather than existsSync so dangling symlinks left behind
        // by upgrades or moved bundles are removed cleanly instead of throwing EEXIST.
        try {
          lstatSync(linkPath);
          unlinkSync(linkPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
            throw error;
          }
        }
        if (platform === "win32") {
          const shim = buildWindowsCliCmdWrapper(
            status.targetDir,
            status.daemonPath,
          );
          writeFileSync(linkPath, shim, "utf8");
        } else {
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
      return {
        ...status,
        ok: false,
        code: "CLI_INSTALL_FAILED",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function stripWindowsExtendedPathPrefix(filePath: string): string {
  if (filePath.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${filePath.slice("\\\\?\\UNC\\".length)}`;
  }
  if (filePath.startsWith("\\\\?\\")) {
    return filePath.slice("\\\\?\\".length);
  }
  return filePath;
}

/**
 * Builds a Windows cmd.exe CLI wrapper (`linger.cmd` / `lingerx.cmd`) that
 * disables delayed expansion (blocking `!VAR!` expansion in both `%~dp0` and
 * `%*`) and resolves the daemon relative to `%~dp0` whenever both paths share
 * a Windows root, avoiding ANSI/UTF-8 console codepage mismatches on non-ASCII
 * user profile paths and escaping any literal `%` characters as `%%`.
 */
export function buildWindowsCliCmdWrapper(
  targetDir: string,
  daemonPath: string,
): string {
  if (!daemonPath.trim() || /[\r\n"\0]/.test(daemonPath)) {
    throw new Error(
      "Refusing to generate Windows CLI wrapper for invalid daemon path.",
    );
  }
  const normalizedTargetDir = stripWindowsExtendedPathPrefix(
    targetDir,
  ).replaceAll("/", "\\");
  const normalizedDaemonPath = stripWindowsExtendedPathPrefix(
    daemonPath,
  ).replaceAll("/", "\\");
  const targetRoot = path.win32.parse(normalizedTargetDir).root.toLowerCase();
  const daemonRoot = path.win32.parse(normalizedDaemonPath).root.toLowerCase();
  const relativeDaemon = path.win32.relative(
    normalizedTargetDir,
    normalizedDaemonPath,
  );
  const canUseRelative =
    targetRoot.endsWith("\\") &&
    targetRoot === daemonRoot &&
    relativeDaemon.length > 0 &&
    !path.win32.isAbsolute(relativeDaemon) &&
    !relativeDaemon.startsWith("\\\\");
  const targetExpr = canUseRelative
    ? `%~dp0${relativeDaemon.replaceAll("%", "%%")}`
    : normalizedDaemonPath.replaceAll("%", "%%");
  return `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${targetExpr}" cli %*\r\n`;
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
