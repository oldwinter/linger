import { randomBytes, timingSafeEqual } from "node:crypto";
import http, {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import type { Duplex } from "node:stream";

import type { Logger } from "../log.js";
import { AttachViewer, channelCloseReason } from "./attach-viewer.js";
import { sameOrigin } from "../navigation.js";
import { summarizeHerdrTerminals } from "./activity-summary.js";
import { handleHerdrCoreEventsSse, mapRpcError } from "./events-sse.js";
import { enrichMachinesWithTerminalCounts } from "./machine-counts.js";
import {
  detectHerdrCore,
  mergeHerdrCoreLoginShellEnv,
  probeHerdrCoreFastAsync,
  startHerdrCoreServer,
  trackHerdrCoreLoginShellEnv,
  type HerdrCoreDetectorDeps,
} from "./detector.js";
import {
  readTerminalScreen,
  matchesBlockedPrompt,
  terminalSendConflict,
} from "./conversation.js";
import {
  FEATURE_HERDR_CORE_CONVERSATION_V2,
  VALID_IMAGE_NAME_RE,
  VALID_TOOL_ID_RE,
  fetchConversationV2FromDaemon,
  fetchSubagentConversationV2FromDaemon,
  handleConversationStreamSse,
  readLocalImageStoreFile,
  resolveHerdrCoreImagesDir,
} from "./conversation-v2.js";
import {
  FEATURE_HERDR_CORE_ARCHIVE_V1,
  FEATURE_HERDR_CORE_REWIND_V1,
  FEATURE_HERDR_CORE_SEARCH_V1,
  FEATURE_HERDR_CORE_SLEEP_V1,
  HerdrCoreUxV3Service,
  hasActiveTerminalChild,
  isValidSafeSessionId,
  resolveReopenArgv,
  VALID_ARCHIVE_ID_RE,
} from "./ux-v3.js";
import {
  callHerdrCoreRpc,
  FrameKind,
  HerdrCoreFramedSession,
  type HerdrCoreDialTarget,
  type HerdrCoreFrame,
} from "./protocol.js";
import {
  applyPaneHealthToTerminal,
  evaluateTerminalsBounded,
  FEATURE_HERDR_CORE_PANE_HEALTH_V1,
  PaneHealthEvaluator,
  type PaneHealthEvaluatorOptions,
} from "./pane-health.js";
import {
  HerdrCoreSessionRepairer,
  readHostPtyUsage,
  SessionRepairError,
  type PtyUsageDeps,
  type SessionRepairerDeps,
} from "./session-pty.js";
import {
  MAX_HERDR_CORE_DOC_BYTES,
  MAX_HERDR_CORE_PUT_BYTES,
  terminalStatusWord,
  type HerdrCoreActivitySummary,
  type HerdrCoreBridgeConnectionInfo,
  type HerdrCoreDetection,
  type HerdrCoreMachine,
  type HerdrCoreStartServerResult,
  type HerdrCoreStatusPayload,
  type HerdrCoreTerminal,
} from "./types.js";
import {
  acceptWebSocket,
  type WebSocketServerConnection,
} from "./ws-server.js";
import type {
  HerdrCoreWorktreePort,
  WorktreeCreateInput,
  WorktreeInfo,
  WorktreeServiceError,
} from "./worktree-types.js";

const LABEL_WORKTREE_PATH = "linger.worktree";
const LABEL_WORKTREE_ID = "linger.worktree_id";
const LABEL_WORKTREE_BRANCH = "linger.worktree_branch";
const LABEL_WORKTREE_REPO = "linger.worktree_repo";

const DEFAULT_MAX_JSON_BODY_BYTES = 24 * 1024 * 1024;
const DEFAULT_SMALL_JSON_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_MAX_HTTP_CONNECTIONS = 256;
const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const DEFAULT_SMALL_BODY_TIMEOUT_MS = 15_000;
const DEFAULT_LARGE_BODY_TIMEOUT_MS = 30_000;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_IDENTIFIER_LENGTH = 512;
const MAX_DOC_NAME_LENGTH = 255;
const MAX_CONCURRENT_WS_PUTS = 4;
const WS_HARD_LIMIT_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_ATTACH_FRAMES = 512;
const MAX_PENDING_ATTACH_BYTES = WS_HARD_LIMIT_BYTES;
const MAX_METADATA_ENTRIES = 32;
const MAX_METADATA_KEY_LEN = 64;
const MAX_METADATA_VALUE_LEN = 512;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/u;

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface HerdrCorePowerMonitor {
  on(event: "resume", listener: () => void): unknown;
  off?(event: "resume", listener: () => void): unknown;
  removeListener?(event: "resume", listener: () => void): unknown;
}

export interface HerdrCoreLocalBridgeOptions {
  readonly port?: number;
  readonly token?: string;
  readonly maxPutBytes?: number;
  readonly maxSessions?: number;
  readonly getAllowedOrigin?: () => string | undefined;
  readonly detectorDeps?: HerdrCoreDetectorDeps;
  readonly requestDaemon?: import("../local-vaults.js").DaemonControlRequester;
  readonly dialTargetOverride?: () => HerdrCoreDialTarget;
  readonly worktreeService?: HerdrCoreWorktreePort;
  readonly powerMonitor?: HerdrCorePowerMonitor;
  readonly onResume?: () => void;
  readonly paneHealthOptions?: PaneHealthEvaluatorOptions;
  readonly sessionRepairerDeps?: SessionRepairerDeps;
  readonly ptyUsageDeps?: PtyUsageDeps;
  readonly imageStoreDir?: string;
  readonly daemonStateDirectory?: string;
  readonly uxStateDir?: string;
  readonly uxHomeDir?: string;
  readonly uxAgyHomeDir?: string;
  readonly uxTickIntervalMs?: number;
  readonly uxNow?: () => number;
  readonly conversationStreamIntervalMs?: number;
  readonly log?: Logger;
}

interface AttachRpcResult {
  readonly size_control?: boolean;
  readonly channel: number;
  readonly terminal: HerdrCoreTerminal;
  readonly resize_notifications?: boolean;
  readonly automatic_input?: boolean;
}

interface ServerStatusRpcResult {
  readonly core?: { readonly id?: string; readonly name?: string };
  readonly version?: string;
  readonly pid?: number;
  readonly uptime_ms?: number;
  readonly live?: number;
  readonly finished?: number;
  readonly terminals?: { readonly live?: number; readonly finished?: number };
}

interface TerminalListRpcResult {
  readonly terminals?: readonly HerdrCoreTerminal[];
  readonly hidden_finished?: number;
  readonly machines?: readonly HerdrCoreMachine[];
}

interface MachineListRpcResult {
  readonly machines?: readonly HerdrCoreMachine[];
}

interface TemplatesListRpcResult {
  readonly templates?: readonly {
    readonly name: string;
    readonly description?: string | null;
    readonly command?: string | readonly string[] | null;
    readonly error?: string | null;
  }[];
}

interface PutRpcResult {
  readonly path?: string;
}

interface DocGetRpcResult {
  readonly value: unknown;
  readonly version: number;
}

/**
 * Validates that a loopback HTTP/WS `Host` header strictly targets a loopback
 * address (`127.0.0.1`, `localhost`, or `[::1]`) and, when a port is present,
 * matches `expectedPort` (defends against DNS rebinding attacks).
 */
export function isLoopbackHostHeader(
  hostHeader: string | undefined,
  expectedPort?: number,
): boolean {
  if (typeof hostHeader !== "string") return false;
  const trimmed = hostHeader.trim();
  if (!trimmed || CONTROL_CHAR_PATTERN.test(trimmed) || /\s/u.test(trimmed)) {
    return false;
  }

  let hostPart: string;
  let portStr: string | undefined;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return false;
    hostPart = trimmed.slice(0, closeIdx + 1).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) return false;
      portStr = rest.slice(1);
    }
  } else {
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx !== -1) {
      if (trimmed.indexOf(":", colonIdx + 1) !== -1) return false;
      hostPart = trimmed.slice(0, colonIdx).toLowerCase();
      portStr = trimmed.slice(colonIdx + 1);
    } else {
      hostPart = trimmed.toLowerCase();
    }
  }

  if (
    hostPart !== "127.0.0.1" &&
    hostPart !== "localhost" &&
    hostPart !== "[::1]"
  ) {
    return false;
  }

  if (portStr !== undefined) {
    if (!/^\d{1,5}$/u.test(portStr)) return false;
    const port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) return false;
    if (expectedPort !== undefined && port !== expectedPort) return false;
  }
  return true;
}

function parseCanonicalHttpOrigin(raw: string): string | null {
  if (!raw || CONTROL_CHAR_PATTERN.test(raw) || /\s/u.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.origin === "null" || parsed.username || parsed.password) {
      return null;
    }
    // Reject non-canonical Origin values carrying paths, queries, fragments, or trailing slashes.
    if (parsed.origin !== raw) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseLoopbackRequestUrl(rawUrl: string | undefined): URL | null {
  const value = rawUrl ?? "/";
  if (
    value.length === 0 ||
    value.length > MAX_REQUEST_URL_LENGTH ||
    CONTROL_CHAR_PATTERN.test(value) ||
    !value.startsWith("/") ||
    value.startsWith("//")
  ) {
    return null;
  }
  try {
    return new URL(value, "http://127.0.0.1");
  } catch {
    return null;
  }
}

function validateIdentifier(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_IDENTIFIER_LENGTH ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function validateDocName(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  if (
    decoded.length === 0 ||
    decoded.length > MAX_DOC_NAME_LENGTH ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(decoded)
  ) {
    return null;
  }
  return decoded;
}

function sanitizeLabelsObject(
  raw: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k) || typeof v !== "string") continue;
    out[k] = v;
  }
  return out;
}

export function validatePutFilename(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 255 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    return null;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return null;
    }
  }
  return trimmed;
}

export function decodeAndValidatePutBase64(
  dataBase64: unknown,
  maxBytes: number,
):
  | { readonly ok: true; readonly bytes: number; readonly normalized: string }
  | {
      readonly ok: false;
      readonly code: string;
      readonly status: number;
      readonly message: string;
    } {
  if (typeof dataBase64 !== "string") {
    return {
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "data_base64 must be a base64 string.",
    };
  }
  const stripped = dataBase64.replace(/\s+/gu, "");
  if (
    stripped.length > 0 &&
    (stripped.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(stripped))
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "data_base64 is not valid base64.",
    };
  }
  // Quick pre-check before allocating the decoded buffer.
  const estimatedBytes = Math.floor((stripped.length * 3) / 4);
  if (estimatedBytes > maxBytes + 3) {
    return {
      ok: false,
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      message: `Uploaded file exceeds maximum size of ${maxBytes} bytes.`,
    };
  }
  const decoded = Buffer.from(stripped, "base64");
  if (decoded.byteLength > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "PAYLOAD_TOO_LARGE",
      message: `Uploaded file exceeds maximum size of ${maxBytes} bytes.`,
    };
  }
  return {
    ok: true,
    bytes: decoded.byteLength,
    normalized: decoded.toString("base64"),
  };
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function writeError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  const closeHeader: OutgoingHttpHeaders =
    status === 413 || status === 408 ? { connection: "close" } : {};
  writeJson(
    res,
    status,
    { error: { code, message } },
    { ...extraHeaders, ...closeHeader },
  );
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed) {
    try {
      socket.end(
        `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    } catch {
      socket.destroy();
    }
  }
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = DEFAULT_SMALL_BODY_TIMEOUT_MS,
): Promise<
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
> {
  const rawContentLength = req.headers["content-length"];
  if (rawContentLength !== undefined) {
    const lengthStr = Array.isArray(rawContentLength)
      ? rawContentLength[0]
      : rawContentLength;
    if (typeof lengthStr === "string") {
      const trimmedLen = lengthStr.trim();
      if (!/^\d+$/u.test(trimmedLen)) {
        return Promise.resolve({
          ok: false,
          status: 400,
          code: "INVALID_REQUEST",
          message: "Invalid Content-Length header.",
        });
      }
      const declared = Number(trimmedLen);
      if (!Number.isSafeInteger(declared) || declared > maxBytes) {
        return Promise.resolve({
          ok: false,
          status: 413,
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body is too large.",
        });
      }
    }
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const timer = setTimeout(() => {
      finish({
        ok: false,
        status: 408,
        code: "REQUEST_TIMEOUT",
        message: "Timed out reading request body.",
      });
    }, timeoutMs);
    timer.unref();

    const finish = (
      result:
        | { readonly ok: true; readonly data: Record<string, unknown> }
        | {
            readonly ok: false;
            readonly status: number;
            readonly code: string;
            readonly message: string;
          },
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chunks.length = 0;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      resolve(result);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finish({
          ok: false,
          status: 413,
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body is too large.",
        });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        finish({ ok: true, data: {} });
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({
            ok: false,
            status: 400,
            code: "INVALID_REQUEST",
            message: "Request body must be a JSON object.",
          });
          return;
        }
        finish({ ok: true, data: parsed as Record<string, unknown> });
      } catch {
        finish({
          ok: false,
          status: 400,
          code: "INVALID_REQUEST",
          message: "Request body must be valid JSON.",
        });
      }
    };

    const onError = (): void => {
      finish({
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "Failed to read request body.",
      });
    };

    const onAborted = (): void => {
      finish({
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "Request body stream aborted.",
      });
    };

    const onClose = (): void => {
      if (!settled) {
        finish({
          ok: false,
          status: 400,
          code: "INVALID_REQUEST",
          message: "Request connection closed before body completed.",
        });
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function extractSubPath(pathname: string): string | null {
  if (pathname === "/herdr-core" || pathname.startsWith("/herdr-core/")) {
    return pathname.slice("/herdr-core".length) || "/";
  }
  const computerMatch =
    /^\/api\/v1\/computers\/[^/]+\/herdr-core(\/.*)?$/u.exec(pathname);
  if (computerMatch) {
    return computerMatch[1] ?? "/";
  }
  return null;
}

function terminalMachineName(address: string): string {
  const slash = address.indexOf("/");
  return slash === -1 ? "local" : address.slice(0, slash);
}

function filterTerminalsList(
  terminals: readonly HerdrCoreTerminal[],
  query: URLSearchParams,
): HerdrCoreTerminal[] {
  const machine = query.get("machine")?.trim();
  const roomId = query.get("room_id")?.trim();
  const workItemId = query.get("work_item_id")?.trim();
  const status = query.get("status")?.trim();

  return terminals.filter((term) => {
    if (machine && machine !== "all") {
      if (terminalMachineName(term.address) !== machine) return false;
    }
    if (roomId && term.labels["linger.room"] !== roomId) return false;
    if (workItemId && term.labels["linger.work_item"] !== workItemId)
      return false;
    if (status) {
      const termStatus = terminalStatusWord(term) ?? term.state;
      if (termStatus !== status && term.state !== status) return false;
    }
    return true;
  });
}

function parseBooleanParam(value: string | null, fallback: boolean): boolean {
  if (value === null || value === "") return fallback;
  const lower = value.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  return fallback;
}

function parsePositiveInt(
  value: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === null || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function parseOptionalNonNegativeInt(
  value: string | null,
): number | undefined | null {
  if (value === null || value.trim() === "") return undefined;
  const trimmed = value.trim();
  if (!/^\d{1,15}$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function parseWorktreeCreateInput(
  raw: Record<string, unknown>,
  labels: Record<string, string>,
): WorktreeCreateInput {
  const metadata: Record<string, string> = {};
  if (
    raw.metadata &&
    typeof raw.metadata === "object" &&
    !Array.isArray(raw.metadata)
  ) {
    let count = 0;
    for (const [k, v] of Object.entries(
      raw.metadata as Record<string, unknown>,
    )) {
      if (count >= MAX_METADATA_ENTRIES) break;
      const key = k.trim();
      if (
        typeof v === "string" &&
        key.length > 0 &&
        key.length <= MAX_METADATA_KEY_LEN &&
        !FORBIDDEN_OBJECT_KEYS.has(key) &&
        !CONTROL_CHAR_PATTERN.test(key)
      ) {
        metadata[key] = v.slice(0, MAX_METADATA_VALUE_LEN);
        count += 1;
      }
    }
  }
  const taskId =
    typeof raw.task_id === "string" && raw.task_id.trim()
      ? raw.task_id.trim()
      : labels["linger.work_item"]?.trim() || undefined;
  return {
    repo_path: typeof raw.repo_path === "string" ? raw.repo_path.trim() : "",
    ...(typeof raw.base_ref === "string" && raw.base_ref.trim()
      ? { base_ref: raw.base_ref.trim() }
      : {}),
    ...(typeof raw.branch === "string" && raw.branch.trim()
      ? { branch: raw.branch.trim() }
      : {}),
    ...(typeof raw.slug === "string" && raw.slug.trim()
      ? { slug: raw.slug.trim() }
      : {}),
    ...(taskId ? { task_id: taskId } : {}),
    ...(typeof raw.worktree_root === "string" && raw.worktree_root.trim()
      ? { worktree_root: raw.worktree_root.trim() }
      : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

/**
 * Authenticated loopback HTTP + WebSocket bridge speaking `herdr-core`'s
 * JSON-RPC 2.0 and framed `terminal.attach` protocol directly over Unix socket
 * or `hc connect`. Gives Desktop WebView and LAN Mobile Companion sub-ms
 * direct terminal attach and control while keeping shared-core compatibility.
 */
export class HerdrCoreLocalBridge {
  readonly #options: HerdrCoreLocalBridgeOptions;
  readonly #token: string;
  readonly #maxPutBytes: number;
  readonly #maxSessions: number;
  readonly #worktreeService: HerdrCoreWorktreePort | undefined;
  readonly #paneHealth: PaneHealthEvaluator;
  readonly #sessionRepairer: HerdrCoreSessionRepairer;
  #uxV3: HerdrCoreUxV3Service;
  #uxV3Disposed = false;
  readonly #sockets = new Set<Duplex>();
  readonly #activeSessions = new Set<{ close: () => void }>();
  readonly #activeSseStreams = new Set<{ close: () => void }>();
  #server: http.Server | undefined;
  #listenPort: number | undefined;
  #lastDetection: HerdrCoreDetection | undefined;
  #resolvedLoginShellEnv: Readonly<Record<string, string>> | undefined;
  #resumeListener: (() => void) | undefined;
  #uxTickTimer: ReturnType<typeof setInterval> | undefined;
  #activeUxTick: object | undefined;
  #lifecycleEpoch = 0;
  #running = false;
  #startPromise: Promise<number> | undefined;
  #stopPromise: Promise<void> | undefined;

  constructor(options: HerdrCoreLocalBridgeOptions = {}) {
    this.#options = options;
    this.#token = options.token ?? randomBytes(32).toString("base64url");
    this.#maxPutBytes = options.maxPutBytes ?? MAX_HERDR_CORE_PUT_BYTES;
    this.#maxSessions = Math.max(
      1,
      options.maxSessions ?? DEFAULT_MAX_SESSIONS,
    );
    this.#worktreeService = options.worktreeService;
    this.#paneHealth = new PaneHealthEvaluator(options.paneHealthOptions);
    this.#sessionRepairer = new HerdrCoreSessionRepairer(
      options.sessionRepairerDeps,
    );
    this.#uxV3 = this.#createUxV3Service();
    this.#resolvedLoginShellEnv = options.detectorDeps?.resolvedLoginShellEnv;
    if (options.detectorDeps?.loginShellEnv) {
      trackHerdrCoreLoginShellEnv(options.detectorDeps.loginShellEnv);
      void options.detectorDeps.loginShellEnv
        .then((resolved) => {
          if (resolved) this.#resolvedLoginShellEnv = resolved;
        })
        .catch(() => undefined);
    }
  }

  running(): boolean {
    return (
      this.#running &&
      this.#server !== undefined &&
      this.#listenPort !== undefined
    );
  }

  port(): number | undefined {
    return this.#listenPort;
  }

  token(): string {
    return this.#token;
  }

  uxV3(): HerdrCoreUxV3Service {
    return this.#uxV3;
  }

  #createUxV3Service(): HerdrCoreUxV3Service {
    const options = this.#options;
    const service = new HerdrCoreUxV3Service({
      ...(options.uxStateDir !== undefined
        ? { stateDir: options.uxStateDir }
        : {}),
      ...(options.uxHomeDir !== undefined
        ? { homeDir: options.uxHomeDir }
        : {}),
      ...(options.uxAgyHomeDir !== undefined
        ? { agyHomeDir: options.uxAgyHomeDir }
        : {}),
      ...(options.uxNow !== undefined ? { now: options.uxNow } : {}),
      onBackgroundWorkChanged: () => {
        if (this.#uxV3 === service) {
          this.#syncUxV3TickTimer();
        }
      },
    });
    return service;
  }

  #uxTickIntervalMs(): number {
    return Math.max(25, this.#options.uxTickIntervalMs ?? 3_000);
  }

  #clearUxV3TickTimer(): void {
    if (this.#uxTickTimer) {
      clearInterval(this.#uxTickTimer);
      this.#uxTickTimer = undefined;
    }
  }

  #startUxV3TickInterval(): ReturnType<typeof setInterval> {
    const uxTickMs = this.#uxTickIntervalMs();
    const timer = setInterval(() => {
      void this.#runUxV3Tick(uxTickMs);
    }, uxTickMs);
    timer.unref?.();
    return timer;
  }

  #syncUxV3TickTimer(): void {
    if (
      !this.#running ||
      !this.#server ||
      !this.#uxV3.hasActiveBackgroundWorkSync()
    ) {
      this.#clearUxV3TickTimer();
      return;
    }
    if (!this.#uxTickTimer) {
      this.#uxTickTimer = this.#startUxV3TickInterval();
    }
  }

  #isEpochActive(epoch: number): boolean {
    return this.#running && this.#lifecycleEpoch === epoch;
  }

  #effectiveDetectorDeps(): HerdrCoreDetectorDeps | undefined {
    if (!this.#options.detectorDeps && !this.#resolvedLoginShellEnv) {
      return undefined;
    }
    return {
      ...this.#options.detectorDeps,
      ...(this.#resolvedLoginShellEnv
        ? { resolvedLoginShellEnv: this.#resolvedLoginShellEnv }
        : {}),
    };
  }

  #effectiveDialEnv(platform: NodeJS.Platform): NodeJS.ProcessEnv | undefined {
    const baseEnv = this.#options.detectorDeps?.env;
    if (!this.#resolvedLoginShellEnv) return baseEnv;
    return mergeHerdrCoreLoginShellEnv(
      baseEnv ?? process.env,
      this.#resolvedLoginShellEnv,
      platform,
    );
  }

  async detect(): Promise<HerdrCoreDetection> {
    if (
      this.#options.detectorDeps?.loginShellEnv &&
      !this.#resolvedLoginShellEnv
    ) {
      const resolved = await Promise.race([
        this.#options.detectorDeps.loginShellEnv.catch(() => undefined),
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(() => resolve(undefined), 2_500);
          timer.unref?.();
        }),
      ]);
      if (resolved) {
        this.#resolvedLoginShellEnv = resolved;
      }
    }
    const detection = await detectHerdrCore(this.#effectiveDetectorDeps());
    this.#lastDetection = detection;
    return detection;
  }

  async startServer(): Promise<HerdrCoreStartServerResult> {
    const result = await startHerdrCoreServer(this.#effectiveDetectorDeps());
    this.#lastDetection = result.detection;
    return result;
  }

  async listActiveLocalCwds(): Promise<readonly string[]> {
    try {
      const { target, detection } = await this.#resolveFastDialTarget();
      if (!this.#options.dialTargetOverride && !detection.running) {
        return [];
      }
      const list = await callHerdrCoreRpc<TerminalListRpcResult>(
        target,
        "terminal.list",
        { all: true },
      );
      const cwds: string[] = [];
      for (const term of list.terminals ?? []) {
        if (term.address.includes("/")) continue;
        const wtLabel = term.labels?.[LABEL_WORKTREE_PATH]?.trim();
        if (wtLabel) cwds.push(wtLabel);
        const fgCwd = term.foreground?.cwd?.trim();
        if (fgCwd) cwds.push(fgCwd);
        if (term.cwd?.trim()) cwds.push(term.cwd.trim());
      }
      return cwds;
    } catch {
      return [];
    }
  }

  async getActivitySummary(): Promise<HerdrCoreActivitySummary> {
    try {
      const { target, detection } = await this.#resolveFastDialTarget();
      if (!this.#options.dialTargetOverride && !detection.running) {
        return { available: false, workingCount: 0, blockedCount: 0 };
      }
      const list = await callHerdrCoreRpc<TerminalListRpcResult>(
        target,
        "terminal.list",
        { all: true },
      );
      return summarizeHerdrTerminals(list.terminals ?? []);
    } catch {
      return { available: false, workingCount: 0, blockedCount: 0 };
    }
  }

  async connectionInfo(): Promise<HerdrCoreBridgeConnectionInfo> {
    const detection = await this.detect();
    const port = this.#listenPort;
    return {
      running: port !== undefined,
      baseUrl:
        port !== undefined ? `http://127.0.0.1:${port}/herdr-core` : null,
      wsBaseUrl:
        port !== undefined ? `ws://127.0.0.1:${port}/herdr-core` : null,
      token: port !== undefined ? this.#token : null,
      detection,
    };
  }

  async #closeHttpServer(
    server: http.Server,
    sockets: Iterable<Duplex>,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        server.close(() => finish());
      } catch {
        finish();
      }
      if (typeof server.closeAllConnections === "function") {
        try {
          server.closeAllConnections();
        } catch {
          // Ignore closeAllConnections errors during teardown.
        }
      }
      for (const socket of sockets) {
        try {
          if (!socket.destroyed) socket.destroy();
        } catch {
          // Ignore socket destroy errors during teardown.
        }
      }
    });
  }

  #detachResumeListener(target?: () => void): void {
    const listener = target ?? this.#resumeListener;
    if (target === undefined || this.#resumeListener === target) {
      this.#resumeListener = undefined;
    }
    if (!listener || !this.#options.powerMonitor) return;
    try {
      if (typeof this.#options.powerMonitor.off === "function") {
        this.#options.powerMonitor.off("resume", listener);
      } else if (
        typeof this.#options.powerMonitor.removeListener === "function"
      ) {
        this.#options.powerMonitor.removeListener("resume", listener);
      }
    } catch {
      // Ignore powerMonitor unsubscribe errors during rollback or shutdown.
    }
  }

  async start(): Promise<number> {
    if (this.#startPromise) {
      return this.#startPromise;
    }
    if (this.#server && this.#listenPort !== undefined && this.#running) {
      return this.#listenPort;
    }

    const prevStop = this.#stopPromise;
    const startEpoch = ++this.#lifecycleEpoch;
    const runStart = (async (): Promise<number> => {
      if (prevStop) {
        await prevStop;
      }
      if (this.#lifecycleEpoch !== startEpoch) {
        throw new Error("HerdrCoreLocalBridge stopped during start");
      }
      if (this.#server && this.#listenPort !== undefined && this.#running) {
        return this.#listenPort;
      }

      const serverSockets = new Set<Duplex>();
      let server: http.Server | undefined;
      let boundPort: number | undefined;
      let recreatedUxV3: HerdrCoreUxV3Service | undefined;
      let registeredResumeListener: (() => void) | undefined;
      let uxTickTimer: ReturnType<typeof setInterval> | undefined;

      try {
        const nextServer = http.createServer((req, res) => {
          void this.#handleLoopbackHttp(req, res).catch((error: unknown) => {
            this.#options.log?.warn("herdr_core.http_error", {
              error: this.#redactSensitive(String(error)),
            });
            writeError(res, 500, "INTERNAL_ERROR", "Internal bridge error.");
          });
        });
        server = nextServer;

        nextServer.headersTimeout = DEFAULT_HEADERS_TIMEOUT_MS;
        nextServer.requestTimeout = DEFAULT_REQUEST_TIMEOUT_MS;
        nextServer.keepAliveTimeout = DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
        nextServer.maxHeadersCount = 100;
        nextServer.maxConnections = DEFAULT_MAX_HTTP_CONNECTIONS;

        nextServer.on("connection", (socket) => {
          serverSockets.add(socket);
          this.#sockets.add(socket);
          socket.once("close", () => {
            serverSockets.delete(socket);
            this.#sockets.delete(socket);
          });
        });

        nextServer.on("upgrade", (req, socket, head) => {
          this.#handleLoopbackUpgrade(req, socket, head);
        });

        const listenPort = this.#options.port ?? 0;
        boundPort = await new Promise<number>((resolve, reject) => {
          nextServer.once("error", reject);
          nextServer.listen(listenPort, "127.0.0.1", () => {
            nextServer.off("error", reject);
            const addr = nextServer.address() as AddressInfo | null;
            if (!addr) {
              reject(new Error("HerdrCoreLocalBridge bound without address"));
              return;
            }
            resolve(addr.port);
          });
        });

        if (this.#lifecycleEpoch !== startEpoch) {
          throw new Error("HerdrCoreLocalBridge stopped during start");
        }

        if (this.#uxV3Disposed) {
          recreatedUxV3 = this.#createUxV3Service();
        }
        const targetUxV3 = recreatedUxV3 ?? this.#uxV3;
        await targetUxV3.ensureLoaded();
        if (this.#lifecycleEpoch !== startEpoch) {
          throw new Error("HerdrCoreLocalBridge stopped during start");
        }
        if (this.#options.powerMonitor && !this.#resumeListener) {
          const onResume = (): void => {
            this.#handleOsResume();
          };
          registeredResumeListener = onResume;
          this.#options.powerMonitor.on("resume", onResume);
        }
        this.#options.log?.info("herdr_core.bridge_started", {
          port: boundPort,
        });
        if (!this.#uxTickTimer && targetUxV3.hasActiveBackgroundWorkSync()) {
          uxTickTimer = this.#startUxV3TickInterval();
        }
      } catch (error) {
        if (uxTickTimer) {
          try {
            clearInterval(uxTickTimer);
          } catch {
            // Ignore timer cleanup errors during rollback.
          }
        }
        if (registeredResumeListener) {
          try {
            this.#detachResumeListener(registeredResumeListener);
          } catch {
            // Ignore powerMonitor cleanup errors during rollback.
          }
        }
        if (recreatedUxV3) {
          try {
            recreatedUxV3.dispose();
          } catch {
            // Ignore dispose errors during rollback.
          }
        }
        if (server) {
          let shouldClose = boundPort !== undefined;
          if (!shouldClose) {
            try {
              shouldClose = server.listening;
            } catch {
              shouldClose = false;
            }
          }
          if (shouldClose) {
            try {
              await this.#closeHttpServer(server, serverSockets);
            } catch {
              // Ignore HTTP server close errors during rollback.
            }
          }
        }
        for (const socket of serverSockets) {
          this.#sockets.delete(socket);
          try {
            if (!socket.destroyed) socket.destroy();
          } catch {
            // Ignore socket destroy errors during rollback.
          }
        }
        if (this.#lifecycleEpoch === startEpoch) {
          this.#running = false;
          this.#server = undefined;
          this.#listenPort = undefined;
          this.#lifecycleEpoch += 1;
          try {
            this.#closeAllSseStreams();
          } catch {
            // Ignore SSE stream cleanup errors during rollback.
          }
          try {
            this.#closeAllActiveSessions();
          } catch {
            // Ignore session cleanup errors during rollback.
          }
        }
        throw error;
      }

      if (recreatedUxV3) {
        this.#uxV3 = recreatedUxV3;
        this.#uxV3Disposed = false;
      }
      if (registeredResumeListener) {
        this.#resumeListener = registeredResumeListener;
      }
      if (uxTickTimer) {
        this.#uxTickTimer = uxTickTimer;
      }
      this.#server = server;
      this.#listenPort = boundPort;
      this.#running = true;
      return boundPort;
    })();

    this.#startPromise = runStart;
    try {
      return await runStart;
    } finally {
      if (this.#startPromise === runStart) {
        this.#startPromise = undefined;
      }
    }
  }

  #closeAllSseStreams(): void {
    for (const stream of [...this.#activeSseStreams]) {
      this.#activeSseStreams.delete(stream);
      try {
        stream.close();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  #closeAllActiveSessions(): void {
    for (const session of [...this.#activeSessions]) {
      this.#activeSessions.delete(session);
      try {
        session.close();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  #handleOsResume(): void {
    this.#options.log?.info("herdr_core.os_resume_reconnect", {
      active_sse_streams: this.#activeSseStreams.size,
    });
    this.#closeAllSseStreams();
    void this.detect().catch(() => undefined);
    this.#syncUxV3TickTimer();
    this.#options.onResume?.();
  }

  async stop(): Promise<void> {
    this.#running = false;
    const stopEpoch = ++this.#lifecycleEpoch;
    const pendingStart = this.#startPromise;
    this.#startPromise = undefined;
    this.#detachResumeListener();
    this.#clearUxV3TickTimer();
    this.#activeUxTick = undefined;
    if (!this.#uxV3Disposed) {
      this.#uxV3.dispose();
      this.#uxV3Disposed = true;
    }
    this.#closeAllSseStreams();
    this.#closeAllActiveSessions();

    const prevStop = this.#stopPromise;
    const server = this.#server;
    const sockets = [...this.#sockets];
    this.#server = undefined;
    this.#listenPort = undefined;
    this.#sockets.clear();

    const runStop = (async (): Promise<void> => {
      if (prevStop) {
        await prevStop;
      }
      if (pendingStart) {
        await pendingStart.catch(() => undefined);
      }
      if (server) {
        await this.#closeHttpServer(server, sockets);
      }
      if (this.#lifecycleEpoch === stopEpoch) {
        this.#closeAllSseStreams();
        this.#closeAllActiveSessions();
      }
      if (server) {
        this.#options.log?.info("herdr_core.bridge_stopped", {});
      }
    })();

    this.#stopPromise = runStop;
    try {
      await runStop;
    } finally {
      if (this.#stopPromise === runStop) {
        this.#stopPromise = undefined;
      }
    }
  }

  /**
   * Handles a pre-authenticated HTTP request delegated from CompanionGateway.
   */
  async handleDelegatedHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    subPath: string,
    search: string,
  ): Promise<void> {
    await this.#dispatchHttp(req, res, subPath, search, {});
  }

  /**
   * Handles a pre-authenticated WebSocket upgrade delegated from CompanionGateway.
   */
  handleDelegatedUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    subPath: string,
    search: string,
  ): void {
    this.#dispatchUpgrade(req, socket, head, subPath, search);
  }

  #redactSensitive(text: string): string {
    let redacted = text;
    if (this.#token.length > 0 && redacted.includes(this.#token)) {
      redacted = redacted.split(this.#token).join("[REDACTED]");
    }
    return redacted.replace(/([?&]token=)[^&\s]+/giu, "$1[REDACTED]");
  }

  #corsHeadersForRequest(
    req: IncomingMessage,
    options: { readonly requireOrigin?: boolean } = {},
  ): OutgoingHttpHeaders | null {
    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      if (typeof rawOrigin !== "string") {
        return null;
      }
      const canonicalOrigin = parseCanonicalHttpOrigin(rawOrigin);
      const allowed = this.#options.getAllowedOrigin?.();
      if (
        !canonicalOrigin ||
        !allowed ||
        !sameOrigin(canonicalOrigin, allowed)
      ) {
        return null;
      }
      return {
        "access-control-allow-origin": canonicalOrigin,
        "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
        "access-control-allow-headers":
          "authorization, content-type, last-event-id, cache-control",
        vary: "origin",
      };
    }

    if (options.requireOrigin) {
      return null;
    }

    const fetchSite = req.headers["sec-fetch-site"];
    if (typeof fetchSite === "string") {
      const normalized = fetchSite.trim().toLowerCase();
      if (normalized === "cross-site" || normalized === "same-site") {
        return null;
      }
    }

    const rawReferer = req.headers.referer;
    if (rawReferer !== undefined) {
      if (typeof rawReferer !== "string") {
        return null;
      }
      const allowed = this.#options.getAllowedOrigin?.();
      if (!allowed || !sameOrigin(rawReferer, allowed)) {
        return null;
      }
    }

    return {};
  }

  #authenticateToken(
    req: IncomingMessage,
    query: URLSearchParams,
    allowQueryToken: boolean,
  ): boolean {
    const auth = req.headers.authorization;
    if (typeof auth === "string") {
      const match = /^Bearer\s+(\S+)$/iu.exec(auth.trim());
      if (match?.[1] && constantTimeEquals(match[1], this.#token)) {
        return true;
      }
    }
    if (allowQueryToken) {
      const queryToken = query.get("token");
      if (queryToken && constantTimeEquals(queryToken, this.#token)) {
        return true;
      }
    }
    return false;
  }

  async #handleLoopbackHttp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!isLoopbackHostHeader(req.headers.host, this.#listenPort)) {
      writeError(res, 403, "INVALID_HOST", "Host header is not permitted.");
      return;
    }

    const isOptions = (req.method ?? "GET").toUpperCase() === "OPTIONS";
    const cors = this.#corsHeadersForRequest(req, {
      requireOrigin: isOptions,
    });
    if (cors === null) {
      writeError(res, 403, "FORBIDDEN_ORIGIN", "Origin is not permitted.");
      return;
    }

    if (isOptions) {
      res.writeHead(204, {
        ...cors,
        "access-control-max-age": "600",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-length": "0",
      });
      res.end();
      return;
    }

    const parsedUrl = parseLoopbackRequestUrl(req.url);
    if (!parsedUrl) {
      writeError(res, 400, "INVALID_REQUEST", "Malformed request URL.", cors);
      return;
    }
    // Ordinary HTTP requests MUST authenticate via Authorization: Bearer;
    // query string `?token=` is only accepted on WebSocket upgrade handshakes.
    if (!this.#authenticateToken(req, parsedUrl.searchParams, false)) {
      writeError(
        res,
        401,
        "UNAUTHORIZED",
        "Valid herdr-core bridge bearer token required.",
        cors,
      );
      return;
    }

    const subPath = extractSubPath(parsedUrl.pathname);
    if (!subPath) {
      writeError(res, 404, "NOT_FOUND", "Not found.", cors);
      return;
    }

    await this.#dispatchHttp(req, res, subPath, parsedUrl.search, cors);
  }

  #handleLoopbackUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    if (!isLoopbackHostHeader(req.headers.host, this.#listenPort)) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    if (this.#corsHeadersForRequest(req) === null) {
      rejectUpgrade(socket, 403, "Forbidden");
      return;
    }

    const parsedUrl = parseLoopbackRequestUrl(req.url);
    if (!parsedUrl) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (!this.#authenticateToken(req, parsedUrl.searchParams, true)) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }

    const subPath = extractSubPath(parsedUrl.pathname);
    if (!subPath) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    // Strip the bridge token from the query string before dispatching.
    const sanitizedParams = new URLSearchParams(parsedUrl.searchParams);
    sanitizedParams.delete("token");
    const sanitizedSearch = sanitizedParams.toString();

    this.#dispatchUpgrade(
      req,
      socket,
      head,
      subPath,
      sanitizedSearch ? `?${sanitizedSearch}` : "",
    );
  }

  async #resolveFastDialTarget(): Promise<{
    readonly target: HerdrCoreDialTarget;
    readonly detection: HerdrCoreDetection;
  }> {
    if (this.#options.dialTargetOverride) {
      const target = this.#options.dialTargetOverride();
      const detection: HerdrCoreDetection = this.#lastDetection ?? {
        installed: true,
        running: true,
        binaryPath: target.binaryPath ?? null,
        socketPath: target.socketPath ?? null,
        session: target.session ?? "default",
        platform: target.platform ?? process.platform,
        sharedCore: true,
        version: null,
        installHint: "",
      };
      return { target, detection };
    }
    const detection = await probeHerdrCoreFastAsync(
      this.#effectiveDetectorDeps(),
      this.#lastDetection,
    );
    return {
      detection,
      target: {
        socketPath: detection.socketPath,
        binaryPath: detection.binaryPath,
        session: detection.session,
        platform: detection.platform,
        env: this.#effectiveDialEnv(detection.platform),
      },
    };
  }

  async #resolveDialTarget(): Promise<{
    readonly target: HerdrCoreDialTarget;
    readonly detection: HerdrCoreDetection;
  }> {
    if (this.#options.dialTargetOverride) {
      const target = this.#options.dialTargetOverride();
      const detection: HerdrCoreDetection = this.#lastDetection ?? {
        installed: true,
        running: true,
        binaryPath: target.binaryPath ?? null,
        socketPath: target.socketPath ?? null,
        session: target.session ?? "default",
        platform: target.platform ?? process.platform,
        sharedCore: true,
        version: null,
        installHint: "",
      };
      return { target, detection };
    }
    const detection = await this.detect();
    return {
      detection,
      target: {
        socketPath: detection.socketPath,
        binaryPath: detection.binaryPath,
        session: detection.session,
        platform: detection.platform,
        env: this.#effectiveDialEnv(detection.platform),
      },
    };
  }

  async #dispatchHttp(
    req: IncomingMessage,
    res: ServerResponse,
    subPath: string,
    search: string,
    extraHeaders: OutgoingHttpHeaders,
  ): Promise<void> {
    const epoch = this.#lifecycleEpoch;
    if (!this.#isEpochActive(epoch)) {
      writeError(
        res,
        503,
        "HERDR_CORE_UNAVAILABLE",
        "Local herdr-core bridge is stopped.",
        extraHeaders,
      );
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const query = new URLSearchParams(search);

    if (subPath === "/status" && method === "GET") {
      await this.#handleStatus(res, extraHeaders);
      return;
    }

    if (subPath === "/session/repair" && method === "POST") {
      await this.#handleSessionRepair(res, extraHeaders);
      return;
    }

    if (subPath === "/worktrees" || subPath.startsWith("/worktrees/")) {
      await this.#dispatchWorktreeHttp(req, res, subPath, query, extraHeaders);
      return;
    }

    if (
      await this.#dispatchUxV3Http(
        req,
        res,
        subPath,
        method,
        query,
        extraHeaders,
      )
    ) {
      return;
    }

    if (subPath.startsWith("/image/") && method === "GET") {
      const rawName = subPath.slice("/image/".length);
      let decodedName: string;
      try {
        decodedName = decodeURIComponent(rawName);
      } catch {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Invalid image name.",
          extraHeaders,
        );
        return;
      }
      if (!VALID_IMAGE_NAME_RE.test(decodedName)) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Invalid image name.",
          extraHeaders,
        );
        return;
      }
      // Match the daemon's withLoginShell precedence. An explicitly empty
      // XDG_STATE_HOME selects the daemon store even if the shell sets it.
      const env = this.#options.detectorDeps?.env ?? process.env;
      const imagesDir = resolveHerdrCoreImagesDir(
        this.#options.imageStoreDir,
        {
          XDG_STATE_HOME:
            env.XDG_STATE_HOME ?? this.#resolvedLoginShellEnv?.XDG_STATE_HOME,
        },
        this.#options.daemonStateDirectory,
      );
      const imageResult = await readLocalImageStoreFile(decodedName, imagesDir);
      if (!imageResult.ok) {
        writeError(
          res,
          imageResult.status,
          imageResult.code,
          imageResult.message,
          extraHeaders,
        );
        return;
      }
      res.writeHead(200, {
        ...extraHeaders,
        "content-type": imageResult.mime,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=3600",
        "referrer-policy": "no-referrer",
        "content-length": imageResult.data.byteLength,
      });
      res.end(imageResult.data);
      return;
    }

    if (subPath === "/terminal/conversation" && method === "GET") {
      const address = validateIdentifier(query.get("address"));
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Missing or invalid query parameter: address.",
          extraHeaders,
        );
        return;
      }
      const before = parseOptionalNonNegativeInt(query.get("before"));
      const since = parseOptionalNonNegativeInt(query.get("since"));
      const limit = parsePositiveInt(query.get("limit"), 60, 1, 200);
      if (before === null || since === null) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "before and since must be non-negative integers.",
          extraHeaders,
        );
        return;
      }
      const page = await fetchConversationV2FromDaemon(
        {
          address,
          ...(before !== undefined ? { before } : {}),
          ...(since !== undefined ? { since } : {}),
          limit,
        },
        this.#options.requestDaemon,
      );
      writeJson(res, 200, page, extraHeaders);
      return;
    }

    if (subPath === "/terminal/conversation/subagent" && method === "GET") {
      const address = validateIdentifier(query.get("address"));
      const toolId = query.get("tool_id")?.trim() ?? "";
      if (!address || !VALID_TOOL_ID_RE.test(toolId) || toolId.includes("..")) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Valid address and tool_id query parameters are required.",
          extraHeaders,
        );
        return;
      }
      const before = parseOptionalNonNegativeInt(query.get("before"));
      const limit = parsePositiveInt(query.get("limit"), 60, 1, 200);
      if (before === null) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "before must be a non-negative integer.",
          extraHeaders,
        );
        return;
      }
      const page = await fetchSubagentConversationV2FromDaemon(
        {
          address,
          toolId,
          ...(before !== undefined ? { before } : {}),
          limit,
        },
        this.#options.requestDaemon,
      );
      writeJson(res, 200, page, extraHeaders);
      return;
    }

    if (subPath === "/terminal/conversation/stream" && method === "GET") {
      if (!this.#isEpochActive(epoch)) {
        writeError(
          res,
          503,
          "HERDR_CORE_UNAVAILABLE",
          "Local herdr-core bridge is stopped.",
          extraHeaders,
        );
        return;
      }
      const address = validateIdentifier(query.get("address"));
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Missing or invalid query parameter: address.",
          extraHeaders,
        );
        return;
      }
      const fromOffset = parseOptionalNonNegativeInt(query.get("from"));
      if (fromOffset === null) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "from must be a non-negative integer.",
          extraHeaders,
        );
        return;
      }
      await handleConversationStreamSse({
        req,
        res,
        address,
        fromOffset: fromOffset ?? 0,
        extraHeaders,
        sseStreams: this.#activeSseStreams,
        requestDaemon: this.#options.requestDaemon,
        writeError,
        ...(this.#options.conversationStreamIntervalMs !== undefined
          ? { pollIntervalMs: this.#options.conversationStreamIntervalMs }
          : {}),
      });
      return;
    }

    const { target, detection } = await this.#resolveDialTarget();
    if (!this.#isEpochActive(epoch)) {
      writeError(
        res,
        503,
        "HERDR_CORE_UNAVAILABLE",
        "Local herdr-core bridge is stopped.",
        extraHeaders,
      );
      return;
    }
    if (!this.#options.dialTargetOverride && !detection.running) {
      writeError(
        res,
        503,
        "HERDR_CORE_UNAVAILABLE",
        detection.installed
          ? "herdr-core is installed but not running."
          : detection.installHint,
        extraHeaders,
      );
      return;
    }

    try {
      if (subPath === "/events" && method === "GET") {
        const uxV3 = this.#uxV3;
        await handleHerdrCoreEventsSse({
          req,
          res,
          target,
          query,
          extraHeaders,
          activeSessions: this.#activeSessions,
          sseStreams: this.#activeSseStreams,
          paneHealth: this.#paneHealth,
          enrichTerminal: (term) => uxV3.enrichTerminal(term),
          validateIdentifier,
          writeError,
        });
        return;
      }

      if (subPath === "/terminals" && method === "GET") {
        const all = parseBooleanParam(query.get("all"), false);
        const list = await callHerdrCoreRpc<TerminalListRpcResult>(
          target,
          "terminal.list",
          { all },
        );
        const rawTerminals = list.terminals ?? [];
        const liveAddresses = new Set<string>();
        for (const term of rawTerminals) {
          if (term.state === "live") {
            liveAddresses.add(term.address);
          }
        }
        // terminal.list is an authoritative unfiltered view; prune even when empty.
        this.#paneHealth.prune(liveAddresses);
        const enrichedTerminals = await evaluateTerminalsBounded({
          terminals: rawTerminals,
          paneHealth: this.#paneHealth,
          readScreen: async (address, lines) => {
            const readRes = await callHerdrCoreRpc<{
              readonly text?: string;
            }>(
              target,
              "terminal.read",
              { terminal: address, lines },
              2_000,
            ).catch(() => null);
            return typeof readRes?.text === "string" ? readRes.text : null;
          },
          totalBudgetMs: 3_000,
          maxConcurrency: 4,
        });
        const terminals = filterTerminalsList(enrichedTerminals, query).map(
          (term) => this.#uxV3.enrichTerminal(term),
        );
        this.#uxV3.indexLiveTerminals(enrichedTerminals);
        writeJson(
          res,
          200,
          {
            terminals,
            machines: enrichMachinesWithTerminalCounts(
              list.machines ?? [],
              enrichedTerminals,
            ),
            hidden_finished: list.hidden_finished ?? 0,
          },
          extraHeaders,
        );
        return;
      }

      if (subPath === "/terminals" && method === "POST") {
        const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return;
        }
        const rpcParams: Record<string, unknown> = {};
        const b = body.data;
        if (Array.isArray(b.argv)) {
          if (
            !b.argv.every((item): item is string => typeof item === "string")
          ) {
            writeError(
              res,
              400,
              "INVALID_REQUEST",
              "argv must be an array of strings.",
              extraHeaders,
            );
            return;
          }
          rpcParams.argv = b.argv;
        } else if (typeof b.template === "string" && b.template.trim()) {
          rpcParams.argv =
            typeof b.task === "string" && b.task.trim()
              ? [b.template.trim(), b.task]
              : [b.template.trim()];
        }
        if (typeof b.line === "string" && b.line.trim())
          rpcParams.line = b.line;
        if (typeof b.name === "string" && b.name.trim())
          rpcParams.name = b.name.trim();
        if (typeof b.cwd === "string" && b.cwd.trim())
          rpcParams.cwd = b.cwd.trim();
        if (b.on === "local" && !rpcParams.cwd) rpcParams.cwd = homedir();
        if (typeof b.on === "string" && b.on.trim() && b.on !== "local") {
          const onMachine = validateIdentifier(b.on);
          if (!onMachine) {
            writeError(
              res,
              400,
              "INVALID_REQUEST",
              "Invalid target machine name.",
              extraHeaders,
            );
            return;
          }
          rpcParams.on = onMachine;
        }
        if (typeof b.keep === "boolean") rpcParams.keep = b.keep;
        if (
          b.labels &&
          typeof b.labels === "object" &&
          !Array.isArray(b.labels)
        ) {
          rpcParams.labels = sanitizeLabelsObject(
            b.labels as Record<string, unknown>,
          );
        }
        if (typeof b.parent === "string" && b.parent.trim())
          rpcParams.parent = b.parent.trim();
        if (typeof b.rm === "boolean") rpcParams.rm = b.rm;
        if (typeof b.no_notify === "boolean") rpcParams.no_notify = b.no_notify;
        if (b.size && typeof b.size === "object" && !Array.isArray(b.size)) {
          const sz = b.size as Record<string, unknown>;
          if (
            typeof sz.cols === "number" &&
            Number.isInteger(sz.cols) &&
            sz.cols >= 1 &&
            sz.cols <= 65535 &&
            typeof sz.rows === "number" &&
            Number.isInteger(sz.rows) &&
            sz.rows >= 1 &&
            sz.rows <= 65535
          ) {
            rpcParams.size = { cols: sz.cols, rows: sz.rows };
          }
        } else if (typeof b.size === "string") {
          const sizeMatch = /^(\d+)x(\d+)$/iu.exec(b.size.trim());
          if (sizeMatch) {
            const cols = Number.parseInt(sizeMatch[1]!, 10);
            const rows = Number.parseInt(sizeMatch[2]!, 10);
            if (cols >= 1 && cols <= 65535 && rows >= 1 && rows <= 65535) {
              rpcParams.size = { cols, rows };
            }
          }
        }

        const rawWorktree =
          b.worktree &&
          typeof b.worktree === "object" &&
          !Array.isArray(b.worktree)
            ? (b.worktree as Record<string, unknown>)
            : null;
        let createdWorktree: WorktreeInfo | undefined;
        if (
          rawWorktree &&
          typeof rawWorktree.repo_path === "string" &&
          rawWorktree.repo_path.trim()
        ) {
          if (typeof rpcParams.on === "string" && rpcParams.on.length > 0) {
            writeError(
              res,
              400,
              "INVALID_REQUEST",
              "Isolated worktree creation is only supported on the local machine.",
              extraHeaders,
            );
            return;
          }
          const worktreeService = this.#worktreeService;
          if (!worktreeService) {
            writeError(
              res,
              503,
              "WORKTREE_UNAVAILABLE",
              "Worktree service is not configured on this bridge.",
              extraHeaders,
            );
            return;
          }
          const existingLabels =
            rpcParams.labels && typeof rpcParams.labels === "object"
              ? { ...(rpcParams.labels as Record<string, string>) }
              : {};
          const wtRes = await worktreeService.createWorktree(
            parseWorktreeCreateInput(rawWorktree, existingLabels),
          );
          if (!wtRes.ok) {
            writeError(
              res,
              wtRes.status,
              wtRes.code,
              wtRes.message,
              extraHeaders,
            );
            return;
          }
          createdWorktree = wtRes.data;
          rpcParams.cwd = createdWorktree.path;
          rpcParams.labels = {
            ...existingLabels,
            [LABEL_WORKTREE_PATH]: createdWorktree.path,
            [LABEL_WORKTREE_ID]: createdWorktree.id,
            [LABEL_WORKTREE_BRANCH]: createdWorktree.branch,
            [LABEL_WORKTREE_REPO]: createdWorktree.repo_path,
          };
        }

        let created: HerdrCoreTerminal;
        try {
          created = await callHerdrCoreRpc<HerdrCoreTerminal>(
            target,
            "terminal.run",
            rpcParams,
          );
        } catch (runError) {
          if (createdWorktree && this.#worktreeService) {
            await this.#worktreeService
              .removeWorktree({
                repo_path: createdWorktree.repo_path,
                path: createdWorktree.path,
                force: true,
                delete_branch: true,
              })
              .catch(() => undefined);
          }
          const ptyUsage = await readHostPtyUsage(
            this.#options.ptyUsageDeps,
          ).catch(() => null);
          const mapped = mapRpcError(runError, {
            allowPtyExhausted: true,
            ptyUsage,
          });
          writeError(
            res,
            mapped.status,
            mapped.code,
            mapped.message,
            extraHeaders,
          );
          return;
        }
        if (createdWorktree && created.address && this.#worktreeService) {
          const bound = await this.#worktreeService.bindTerminal(
            createdWorktree.path,
            created.address,
          );
          createdWorktree = bound.ok ? bound.data : createdWorktree;
        }
        writeJson(
          res,
          200,
          createdWorktree
            ? { terminal: created, worktree: createdWorktree }
            : { terminal: created },
          extraHeaders,
        );
        return;
      }

      if (subPath === "/terminal" && method === "GET") {
        const address = validateIdentifier(query.get("address"));
        if (!address) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "Missing or invalid query parameter: address.",
            extraHeaders,
          );
          return;
        }
        const rawTerminal = await callHerdrCoreRpc<HerdrCoreTerminal>(
          target,
          "terminal.get",
          { terminal: address },
        );
        const evaluation = await this.#paneHealth.evaluate(
          rawTerminal,
          async (addr, lines) => {
            const readRes = await callHerdrCoreRpc<{ readonly text?: string }>(
              target,
              "terminal.read",
              { terminal: addr, lines },
              3_000,
            ).catch(() => null);
            return typeof readRes?.text === "string" ? readRes.text : null;
          },
        );
        const terminal = this.#uxV3.enrichTerminal(
          applyPaneHealthToTerminal(rawTerminal, evaluation),
        );
        writeJson(res, 200, { terminal }, extraHeaders);
        return;
      }

      if (subPath === "/terminal" && method === "DELETE") {
        const address = validateIdentifier(query.get("address"));
        if (!address) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "Missing or invalid query parameter: address.",
            extraHeaders,
          );
          return;
        }
        await callHerdrCoreRpc(target, "terminal.rm", { terminal: address });
        writeJson(res, 200, { removed: true, address }, extraHeaders);
        return;
      }

      if (subPath === "/terminal/read" && method === "GET") {
        const address = validateIdentifier(query.get("address"));
        if (!address) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "Missing or invalid query parameter: address.",
            extraHeaders,
          );
          return;
        }
        const lines = parsePositiveInt(query.get("lines"), 120, 0, 10_000);
        const readResult = await readTerminalScreen(
          target,
          address,
          lines,
          Number(query.get("conversation_for")),
          this.#options.requestDaemon,
        );
        if (
          readResult &&
          typeof readResult === "object" &&
          typeof (readResult as { text?: unknown }).text === "string" &&
          (readResult as { text: string }).text.includes("\u001b]7577;")
        ) {
          this.#uxV3.verifyRestBeacon(
            address,
            (readResult as { text: string }).text,
          );
        }
        writeJson(res, 200, readResult, extraHeaders);
        return;
      }

      if (subPath === "/terminal/send" && method === "POST") {
        const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return;
        }
        const address = validateIdentifier(body.data.address);
        const text =
          typeof body.data.text === "string" ? body.data.text : undefined;
        if (!address || text === undefined) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "address and text are required.",
            extraHeaders,
          );
          return;
        }
        const params: Record<string, unknown> = {
          terminal: address,
          text,
        };
        const rawIf =
          typeof body.data.if === "string" ? body.data.if.trim() : "";
        if (body.data.blocked !== undefined && rawIf !== "blocked") {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "A blocked guard requires if=blocked.",
            extraHeaders,
          );
          return;
        }
        if (rawIf === "idle" || rawIf === "working") {
          params.if = rawIf;
        } else if (
          rawIf === "blocked" ||
          rawIf === "done" ||
          rawIf === "error"
        ) {
          // herdr-core v0.1.21 only accepts `if: "idle" | "working"` on
          // `terminal.send` (other values fail with -32602 invalid_params).
          // Verify live terminal status via `terminal.get` first, then send
          // without `if`.
          const current = await callHerdrCoreRpc<HerdrCoreTerminal>(
            target,
            "terminal.get",
            { terminal: address },
          );
          if (current.state !== "live") {
            writeError(
              res,
              410,
              "FINISHED",
              `Terminal "${address}" is not live (state: ${current.state}).`,
              extraHeaders,
            );
            return;
          }
          const conflict = terminalSendConflict(
            current,
            rawIf,
            body.data.turn,
            body.data.blocked,
          );
          if (conflict) {
            writeError(res, 409, "CONFLICT", conflict, extraHeaders);
            return;
          }
          if (rawIf === "blocked" && body.data.force === undefined) {
            params.force = true;
          }
        } else if (rawIf.length > 0) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            `Unsupported "if" status filter: ${rawIf}.`,
            extraHeaders,
          );
          return;
        }
        if (typeof body.data.force === "boolean")
          params.force = body.data.force;
        if (typeof body.data.wait === "boolean") params.wait = body.data.wait;
        if (
          typeof body.data.timeout === "number" &&
          Number.isFinite(body.data.timeout) &&
          body.data.timeout >= 0
        )
          params.timeout = body.data.timeout;

        const result = await callHerdrCoreRpc(target, "terminal.send", params);
        this.#uxV3.recordTypedInto(address);
        writeJson(res, 200, result, extraHeaders);
        return;
      }

      if (subPath === "/terminal/keys" && method === "POST") {
        const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return;
        }
        const address = validateIdentifier(body.data.address);
        const keys = Array.isArray(body.data.keys)
          ? body.data.keys.filter((k): k is string => typeof k === "string")
          : [];
        if (!address || keys.length === 0) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "address and non-empty keys array are required.",
            extraHeaders,
          );
          return;
        }
        if (body.data.blocked !== undefined) {
          const current = await callHerdrCoreRpc<HerdrCoreTerminal>(
            target,
            "terminal.get",
            { terminal: address },
          );
          if (!matchesBlockedPrompt(current, body.data.blocked)) {
            writeError(
              res,
              409,
              "CONFLICT",
              "The blocked prompt changed.",
              extraHeaders,
            );
            return;
          }
        }
        const result = await callHerdrCoreRpc(target, "terminal.keys", {
          terminal: address,
          keys,
        });
        this.#uxV3.recordTypedInto(address);
        writeJson(res, 200, result, extraHeaders);
        return;
      }

      if (subPath === "/terminal/interrupt" && method === "POST") {
        const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return;
        }
        const address = validateIdentifier(body.data.address);
        if (!address) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "address is required.",
            extraHeaders,
          );
          return;
        }
        const params: Record<string, unknown> = { terminal: address };
        if (
          typeof body.data.timeout === "number" &&
          Number.isFinite(body.data.timeout) &&
          body.data.timeout >= 0
        )
          params.timeout = body.data.timeout;
        const result = await callHerdrCoreRpc(
          target,
          "terminal.interrupt",
          params,
        );
        writeJson(res, 200, result, extraHeaders);
        return;
      }

      if (subPath === "/terminal/kill" && method === "POST") {
        const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return;
        }
        const address = validateIdentifier(body.data.address);
        if (!address) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "address is required.",
            extraHeaders,
          );
          return;
        }
        const result = await callHerdrCoreRpc(target, "terminal.kill", {
          terminal: address,
        });
        const responseBody =
          result && typeof result === "object" && !Array.isArray(result)
            ? { ...(result as Record<string, unknown>), ok: true }
            : { ok: true };
        writeJson(res, 200, responseBody, extraHeaders);
        return;
      }

      if (subPath === "/terminal/label" && method === "POST") {
        const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return;
        }
        const address = validateIdentifier(body.data.address);
        const labels = body.data.labels;
        if (
          !address ||
          !labels ||
          typeof labels !== "object" ||
          Array.isArray(labels)
        ) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "address and labels object are required.",
            extraHeaders,
          );
          return;
        }
        // herdr-core v0.1.21 terminal.label requires string values and treats
        // empty string ("") as label deletion; normalize null removals to "".
        const normalizedLabels: Record<string, string> = {};
        for (const [key, val] of Object.entries(
          labels as Record<string, unknown>,
        )) {
          if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
          if (typeof val === "string") {
            normalizedLabels[key] = val;
          } else if (val === null) {
            normalizedLabels[key] = "";
          } else {
            writeError(
              res,
              400,
              "INVALID_REQUEST",
              `Label "${key}" must be a string or null.`,
              extraHeaders,
            );
            return;
          }
        }
        const result = await callHerdrCoreRpc(target, "terminal.label", {
          terminal: address,
          labels: normalizedLabels,
        });
        writeJson(res, 200, result, extraHeaders);
        return;
      }

      if (subPath === "/terminal/put" && method === "POST") {
        const bodyLimit = Math.max(
          DEFAULT_MAX_JSON_BODY_BYTES,
          Math.ceil(this.#maxPutBytes * 1.4) + 64 * 1024,
        );
        const body = await readJsonBody(
          req,
          bodyLimit,
          DEFAULT_LARGE_BODY_TIMEOUT_MS,
        );
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return;
        }
        const address = validateIdentifier(body.data.address);
        const safeName = validatePutFilename(body.data.name);
        if (!address || !safeName) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "Valid address and safe filename are required.",
            extraHeaders,
          );
          return;
        }
        const validated = decodeAndValidatePutBase64(
          body.data.data_base64,
          this.#maxPutBytes,
        );
        if (!validated.ok) {
          writeError(
            res,
            validated.status,
            validated.code,
            validated.message,
            extraHeaders,
          );
          return;
        }
        const result = await callHerdrCoreRpc<PutRpcResult>(
          target,
          "terminal.put",
          {
            terminal: address,
            name: safeName,
            data: validated.normalized,
          },
        );
        writeJson(
          res,
          200,
          {
            path: result.path ?? "",
            name: safeName,
            bytes: validated.bytes,
          },
          extraHeaders,
        );
        return;
      }

      if (subPath === "/templates" && method === "GET") {
        const result = await callHerdrCoreRpc<TemplatesListRpcResult>(
          target,
          "templates.list",
          {},
        );
        writeJson(
          res,
          200,
          { templates: result.templates ?? [] },
          extraHeaders,
        );
        return;
      }

      if (subPath === "/machines" && method === "GET") {
        const [result, listOutcome] = await Promise.all([
          callHerdrCoreRpc<MachineListRpcResult>(target, "machine.list", {}),
          callHerdrCoreRpc<TerminalListRpcResult>(target, "terminal.list", {
            all: false,
          }).catch(() => null),
        ]);
        let liveTerminals: HerdrCoreTerminal[] | null = null;
        if (listOutcome) {
          const liveSet = new Set<string>();
          liveTerminals = (listOutcome.terminals ?? []).map((term) => {
            if (term.state === "live") {
              liveSet.add(term.address);
              return this.#paneHealth.applyCached(term);
            }
            return term;
          });
          this.#paneHealth.prune(liveSet);
        }
        writeJson(
          res,
          200,
          {
            machines: enrichMachinesWithTerminalCounts(
              result.machines ?? [],
              liveTerminals,
            ),
          },
          extraHeaders,
        );
        return;
      }

      if (subPath.startsWith("/docs/")) {
        const rawName = subPath.slice("/docs/".length);
        const docName = validateDocName(rawName);
        if (!docName) {
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "Invalid doc name.",
            extraHeaders,
          );
          return;
        }
        const rawOn = query.get("on");
        let on: string | undefined;
        if (rawOn && rawOn.trim()) {
          const validOn = validateIdentifier(rawOn);
          if (!validOn) {
            writeError(
              res,
              400,
              "INVALID_REQUEST",
              "Invalid target machine name.",
              extraHeaders,
            );
            return;
          }
          on = validOn;
        }

        if (method === "GET") {
          const result = await callHerdrCoreRpc<DocGetRpcResult>(
            target,
            "doc.get",
            {
              name: docName,
              ...(on && on !== "local" ? { on } : {}),
            },
          );
          writeJson(res, 200, result, extraHeaders);
          return;
        }

        if (method === "PUT") {
          const body = await readJsonBody(
            req,
            MAX_HERDR_CORE_DOC_BYTES + 16_384,
          );
          if (!body.ok) {
            writeError(res, body.status, body.code, body.message, extraHeaders);
            return;
          }
          const value = "value" in body.data ? body.data.value : body.data;
          const serialized = JSON.stringify(value);
          if (
            Buffer.byteLength(serialized, "utf8") > MAX_HERDR_CORE_DOC_BYTES
          ) {
            writeError(
              res,
              413,
              "PAYLOAD_TOO_LARGE",
              `Document exceeds maximum size of ${MAX_HERDR_CORE_DOC_BYTES} bytes.`,
              extraHeaders,
            );
            return;
          }
          let version =
            typeof body.data.version === "number" &&
            Number.isInteger(body.data.version) &&
            body.data.version >= 0
              ? body.data.version
              : undefined;
          if (version === undefined) {
            const current = await callHerdrCoreRpc<DocGetRpcResult>(
              target,
              "doc.get",
              {
                name: docName,
                ...(on && on !== "local" ? { on } : {}),
              },
            );
            version = current.version;
          }
          const result = await callHerdrCoreRpc(target, "doc.set", {
            name: docName,
            value,
            version,
            ...(on && on !== "local" ? { on } : {}),
          });
          writeJson(res, 200, result, extraHeaders);
          return;
        }
      }

      writeError(res, 404, "NOT_FOUND", "Not found.", extraHeaders);
    } catch (error) {
      const mapped = mapRpcError(error);
      writeError(res, mapped.status, mapped.code, mapped.message, extraHeaders);
    }
  }

  async #resolveWorktreeTargetPath(
    rawPath: string | null | undefined,
    rawAddress: string | null | undefined,
  ): Promise<
    { readonly ok: true; readonly path: string } | WorktreeServiceError
  > {
    const trimmedPath = rawPath?.trim();
    if (trimmedPath) {
      return { ok: true, path: trimmedPath };
    }
    const address = rawAddress?.trim();
    if (!address) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "path or address is required.",
      };
    }
    if (address.includes("/")) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "Worktree inspection is only supported for local terminals.",
      };
    }
    try {
      const { target, detection } = await this.#resolveDialTarget();
      if (this.#options.dialTargetOverride || detection.running) {
        const term = await callHerdrCoreRpc<HerdrCoreTerminal>(
          target,
          "terminal.get",
          { terminal: address },
        );
        const wtLabel = term.labels?.[LABEL_WORKTREE_PATH]?.trim();
        if (wtLabel) return { ok: true, path: wtLabel };
        const fgCwd = term.foreground?.cwd?.trim();
        if (fgCwd) return { ok: true, path: fgCwd };
        if (term.cwd?.trim()) return { ok: true, path: term.cwd.trim() };
      }
    } catch {
      // Fall back to tracked ledger binding if terminal has exited.
    }
    const tracked = this.#worktreeService?.findByTerminal(address);
    if (tracked?.path) {
      return { ok: true, path: tracked.path };
    }
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: `Could not resolve a local working directory for terminal ${address}.`,
    };
  }

  async #dispatchWorktreeHttp(
    req: IncomingMessage,
    res: ServerResponse,
    subPath: string,
    query: URLSearchParams,
    extraHeaders: OutgoingHttpHeaders,
  ): Promise<void> {
    const worktreeService = this.#worktreeService;
    if (!worktreeService) {
      writeError(
        res,
        503,
        "WORKTREE_UNAVAILABLE",
        "Worktree service is not configured on this bridge.",
        extraHeaders,
      );
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();

    if (subPath === "/worktrees" && method === "GET") {
      let repoPath = query.get("repo_path")?.trim() || undefined;
      const address = query.get("address")?.trim() || undefined;
      if (!repoPath && address) {
        const resolved = await this.#resolveWorktreeTargetPath(null, address);
        if (!resolved.ok) {
          writeError(
            res,
            resolved.status,
            resolved.code,
            resolved.message,
            extraHeaders,
          );
          return;
        }
        repoPath = resolved.path;
      }
      const listed = await worktreeService.listWorktrees(repoPath);
      if (!listed.ok) {
        writeError(
          res,
          listed.status,
          listed.code,
          listed.message,
          extraHeaders,
        );
        return;
      }
      writeJson(res, 200, { worktrees: listed.data }, extraHeaders);
      return;
    }

    if (subPath === "/worktrees" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return;
      }
      const b = body.data;
      const repoPath =
        typeof b.repo_path === "string" ? b.repo_path.trim() : "";
      if (!repoPath) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "repo_path is required.",
          extraHeaders,
        );
        return;
      }
      const launch =
        b.launch && typeof b.launch === "object" && !Array.isArray(b.launch)
          ? (b.launch as Record<string, unknown>)
          : null;
      const launchLabels =
        launch?.labels &&
        typeof launch.labels === "object" &&
        !Array.isArray(launch.labels)
          ? sanitizeLabelsObject(launch.labels as Record<string, unknown>)
          : {};
      const createdWt = await worktreeService.createWorktree(
        parseWorktreeCreateInput(b, launchLabels),
      );
      if (!createdWt.ok) {
        writeError(
          res,
          createdWt.status,
          createdWt.code,
          createdWt.message,
          extraHeaders,
        );
        return;
      }
      if (!launch) {
        writeJson(res, 201, { worktree: createdWt.data }, extraHeaders);
        return;
      }

      const { target, detection } = await this.#resolveDialTarget();
      if (!this.#options.dialTargetOverride && !detection.running) {
        await worktreeService
          .removeWorktree({
            repo_path: createdWt.data.repo_path,
            path: createdWt.data.path,
            force: true,
            delete_branch: true,
          })
          .catch(() => undefined);
        writeError(
          res,
          503,
          "HERDR_CORE_UNAVAILABLE",
          detection.installed
            ? "herdr-core is installed but not running."
            : detection.installHint,
          extraHeaders,
        );
        return;
      }

      const rpcParams: Record<string, unknown> = {
        cwd: createdWt.data.path,
        labels: {
          ...launchLabels,
          [LABEL_WORKTREE_PATH]: createdWt.data.path,
          [LABEL_WORKTREE_ID]: createdWt.data.id,
          [LABEL_WORKTREE_BRANCH]: createdWt.data.branch,
          [LABEL_WORKTREE_REPO]: createdWt.data.repo_path,
        },
      };
      if (Array.isArray(launch.argv)) {
        if (
          !launch.argv.every((item): item is string => typeof item === "string")
        ) {
          await worktreeService
            .removeWorktree({
              repo_path: createdWt.data.repo_path,
              path: createdWt.data.path,
              force: true,
              delete_branch: true,
            })
            .catch(() => undefined);
          writeError(
            res,
            400,
            "INVALID_REQUEST",
            "launch.argv must be an array of strings.",
            extraHeaders,
          );
          return;
        }
        rpcParams.argv = launch.argv;
      } else if (
        typeof launch.template === "string" &&
        launch.template.trim()
      ) {
        rpcParams.argv =
          typeof launch.task === "string" && launch.task.trim()
            ? [launch.template.trim(), launch.task]
            : [launch.template.trim()];
      }
      if (typeof launch.line === "string" && launch.line.trim()) {
        rpcParams.line = launch.line;
      }
      if (typeof launch.name === "string" && launch.name.trim()) {
        rpcParams.name = launch.name.trim();
      }
      if (typeof launch.keep === "boolean") rpcParams.keep = launch.keep;
      if (typeof launch.parent === "string" && launch.parent.trim()) {
        rpcParams.parent = launch.parent.trim();
      }
      if (typeof launch.rm === "boolean") rpcParams.rm = launch.rm;
      if (typeof launch.no_notify === "boolean") {
        rpcParams.no_notify = launch.no_notify;
      }

      try {
        const terminal = await callHerdrCoreRpc<HerdrCoreTerminal>(
          target,
          "terminal.run",
          rpcParams,
        );
        const bound = terminal.address
          ? await worktreeService.bindTerminal(
              createdWt.data.path,
              terminal.address,
            )
          : { ok: true as const, data: createdWt.data };
        writeJson(
          res,
          201,
          {
            worktree: bound.ok ? bound.data : createdWt.data,
            terminal,
          },
          extraHeaders,
        );
      } catch (error) {
        await worktreeService
          .removeWorktree({
            repo_path: createdWt.data.repo_path,
            path: createdWt.data.path,
            force: true,
            delete_branch: true,
          })
          .catch(() => undefined);
        const mapped = mapRpcError(error);
        writeError(
          res,
          mapped.status,
          mapped.code,
          mapped.message,
          extraHeaders,
        );
      }
      return;
    }

    if (subPath === "/worktrees/status" && method === "GET") {
      const targetPath = await this.#resolveWorktreeTargetPath(
        query.get("path"),
        query.get("address"),
      );
      if (!targetPath.ok) {
        writeError(
          res,
          targetPath.status,
          targetPath.code,
          targetPath.message,
          extraHeaders,
        );
        return;
      }
      const result = await worktreeService.inspectStatus(targetPath.path, {
        diffPath: query.get("diff_path"),
        staged: parseBooleanParam(query.get("staged"), false),
        includePr: parseBooleanParam(query.get("include_pr"), true),
      });
      if (!result.ok) {
        writeError(
          res,
          result.status,
          result.code,
          result.message,
          extraHeaders,
        );
        return;
      }
      writeJson(res, 200, result.data, extraHeaders);
      return;
    }

    if (subPath === "/worktrees/tree" && method === "GET") {
      const targetPath = await this.#resolveWorktreeTargetPath(
        query.get("path"),
        query.get("address"),
      );
      if (!targetPath.ok) {
        writeError(
          res,
          targetPath.status,
          targetPath.code,
          targetPath.message,
          extraHeaders,
        );
        return;
      }
      const result = await worktreeService.inspectTree(
        targetPath.path,
        query.get("rel_path"),
        query.get("q"),
      );
      if (!result.ok) {
        writeError(
          res,
          result.status,
          result.code,
          result.message,
          extraHeaders,
        );
        return;
      }
      writeJson(res, 200, result.data, extraHeaders);
      return;
    }

    if (subPath === "/worktrees/file" && method === "GET") {
      const targetPath = await this.#resolveWorktreeTargetPath(
        query.get("path"),
        query.get("address"),
      );
      if (!targetPath.ok) {
        writeError(
          res,
          targetPath.status,
          targetPath.code,
          targetPath.message,
          extraHeaders,
        );
        return;
      }
      const relPath = query.get("rel_path");
      if (!relPath?.trim()) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Missing required query parameter: rel_path.",
          extraHeaders,
        );
        return;
      }
      const maxBytesRaw = query.get("max_bytes");
      const maxBytes = maxBytesRaw
        ? parsePositiveInt(maxBytesRaw, 262_144, 1_024, 262_144)
        : undefined;
      const start = query.get("start_line");
      const count = query.get("line_count");
      const decimal = /^[1-9]\d{0,14}$/u;
      if (
        (start !== null && !decimal.test(start)) ||
        (count !== null && !decimal.test(count))
      ) {
        writeError(
          res,
          400,
          "INVALID_RANGE",
          "Expected positive decimal line numbers.",
          extraHeaders,
        );
        return;
      }
      const range =
        start === null && count === null
          ? undefined
          : { startLine: Number(start ?? 1), lineCount: Number(count ?? 200) };
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableFinished) controller.abort();
      };
      res.once("close", onClose);
      // Node's server.requestTimeout covers the incoming request, not the file scan.
      const timer = range
        ? setTimeout(() => controller.abort(), DEFAULT_REQUEST_TIMEOUT_MS)
        : undefined;
      try {
        if (res.destroyed) return;
        const result = await worktreeService.inspectFile(
          targetPath.path,
          relPath,
          maxBytes,
          range,
          controller.signal,
        );
        if (!result.ok) {
          writeError(
            res,
            result.status,
            result.code,
            result.message,
            extraHeaders,
          );
          return;
        }
        writeJson(res, 200, result.data, extraHeaders);
      } finally {
        clearTimeout(timer);
        res.off("close", onClose);
      }
      return;
    }

    if (subPath === "/worktrees/remove" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return;
      }
      const targetPath = await this.#resolveWorktreeTargetPath(
        typeof body.data.path === "string" ? body.data.path : null,
        typeof body.data.address === "string" ? body.data.address : null,
      );
      if (!targetPath.ok) {
        writeError(
          res,
          targetPath.status,
          targetPath.code,
          targetPath.message,
          extraHeaders,
        );
        return;
      }
      const result = await worktreeService.removeWorktree({
        repo_path:
          typeof body.data.repo_path === "string"
            ? body.data.repo_path
            : undefined,
        path: targetPath.path,
        force: body.data.force === true,
        delete_branch: body.data.delete_branch === true,
      });
      if (!result.ok) {
        writeError(
          res,
          result.status,
          result.code,
          result.message,
          extraHeaders,
        );
        return;
      }
      writeJson(res, 200, result.data, extraHeaders);
      return;
    }

    if (subPath === "/worktrees/prune" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return;
      }
      const repoPath =
        typeof body.data.repo_path === "string"
          ? body.data.repo_path.trim()
          : undefined;
      const result = await worktreeService.pruneWorktrees(repoPath);
      if (!result.ok) {
        writeError(
          res,
          result.status,
          result.code,
          result.message,
          extraHeaders,
        );
        return;
      }
      writeJson(res, 200, result.data, extraHeaders);
      return;
    }

    writeError(res, 404, "NOT_FOUND", "Not found.", extraHeaders);
  }

  async #handleSessionRepair(
    res: ServerResponse,
    extraHeaders: OutgoingHttpHeaders,
  ): Promise<void> {
    const { target, detection } = await this.#resolveDialTarget();
    if (!this.#options.dialTargetOverride && !detection.running) {
      writeError(
        res,
        503,
        "HERDR_CORE_UNAVAILABLE",
        detection.installed
          ? "herdr-core is installed but not running."
          : detection.installHint,
        extraHeaders,
      );
      return;
    }
    try {
      const result = await this.#sessionRepairer.repair(target);
      writeJson(res, 200, result, extraHeaders);
    } catch (error) {
      if (error instanceof SessionRepairError) {
        writeError(res, error.status, error.code, error.message, extraHeaders);
        return;
      }
      const mapped = mapRpcError(error);
      writeError(res, mapped.status, mapped.code, mapped.message, extraHeaders);
    }
  }

  async #dispatchUxV3Http(
    req: IncomingMessage,
    res: ServerResponse,
    subPath: string,
    method: string,
    query: URLSearchParams,
    extraHeaders: OutgoingHttpHeaders,
  ): Promise<boolean> {
    if (subPath === "/sleep-settings" && method === "GET") {
      const settings = await this.#uxV3.getSleepSettings();
      writeJson(res, 200, settings, extraHeaders);
      return true;
    }
    if (subPath === "/sleep-settings" && method === "PUT") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const b = body.data;
      const updated = await this.#uxV3.updateSleepSettings({
        ...(typeof b.auto_sleep_enabled === "boolean"
          ? { auto_sleep_enabled: b.auto_sleep_enabled }
          : {}),
        ...(typeof b.pty_emergency_archive_enabled === "boolean"
          ? { pty_emergency_archive_enabled: b.pty_emergency_archive_enabled }
          : {}),
        ...(typeof b.idle_timeout_seconds === "number"
          ? { idle_timeout_seconds: b.idle_timeout_seconds }
          : {}),
        ...(typeof b.rest_shell_timeout_seconds === "number"
          ? { rest_shell_timeout_seconds: b.rest_shell_timeout_seconds }
          : {}),
      });
      writeJson(res, 200, updated, extraHeaders);
      return true;
    }
    if (subPath === "/archive" && method === "GET") {
      const payload = await this.#uxV3.listArchive();
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/archive" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address is required.",
          extraHeaders,
        );
        return true;
      }
      const reqName =
        typeof body.data.name === "string" ? body.data.name.trim() : "";
      const reqTitle =
        typeof body.data.title === "string" ? body.data.title.trim() : "";
      const reqPreview =
        typeof body.data.preview === "string" ? body.data.preview.trim() : "";
      const reqAgent =
        typeof body.data.agent === "string" ? body.data.agent.trim() : "";
      const reqSessionId =
        typeof body.data.session_id === "string"
          ? body.data.session_id.trim()
          : "";
      const reqCwd =
        typeof body.data.cwd === "string" ? body.data.cwd.trim() : "";
      const reqResumeCmd =
        typeof body.data.resume_cmd === "string"
          ? body.data.resume_cmd.trim()
          : "";
      // The Web archive action sends terminal metadata only. Capture the
      // active session once instead of consulting the live pane during replay.
      const page =
        (!reqSessionId || !reqPreview || !reqAgent) &&
        (!reqSessionId || isValidSafeSessionId(reqSessionId))
          ? await fetchConversationV2FromDaemon(
              { address, limit: 10 },
              this.#options.requestDaemon,
            )
          : undefined;
      let capturedPreview = "";
      if (page?.supported && Array.isArray(page.items)) {
        for (let i = page.items.length - 1; i >= 0; i -= 1) {
          const item = page.items[i] as { text?: unknown } | undefined;
          if (typeof item?.text === "string" && item.text.trim()) {
            capturedPreview = item.text.trim();
            break;
          }
        }
      }
      const capturedSessionId =
        page?.supported &&
        typeof page.session_id === "string" &&
        isValidSafeSessionId(page.session_id.trim())
          ? page.session_id.trim()
          : "";
      const capturedAgent =
        page?.supported && typeof page.agent === "string"
          ? page.agent.trim()
          : "";
      const preview = reqPreview || capturedPreview;
      const agent = reqAgent || capturedAgent;
      const sessionId = reqSessionId || capturedSessionId;
      const created = await this.#uxV3.createArchive({
        address,
        ...(reqName ? { name: reqName } : {}),
        ...(reqTitle ? { title: reqTitle } : {}),
        ...(preview ? { preview } : {}),
        ...(agent ? { agent } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
        ...(reqCwd ? { cwd: reqCwd } : {}),
        ...(reqResumeCmd ? { resume_cmd: reqResumeCmd } : {}),
      });
      if (!created.ok) {
        writeError(res, 400, "INVALID_REQUEST", created.message, extraHeaders);
        return true;
      }
      writeJson(res, 201, { entry: created.entry }, extraHeaders);
      return true;
    }
    if (subPath === "/archive/conversation" && method === "GET") {
      const id = query.get("id")?.trim() ?? "";
      if (!VALID_ARCHIVE_ID_RE.test(id)) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Valid archive id is required.",
          extraHeaders,
        );
        return true;
      }
      const limit = parsePositiveInt(query.get("limit"), 60, 1, 200);
      const before = parseOptionalNonNegativeInt(query.get("before"));
      if (before === null) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "before must be a non-negative integer.",
          extraHeaders,
        );
        return true;
      }
      const page = await this.#uxV3.getArchiveConversation(id, limit, before);
      if (!page) {
        writeError(
          res,
          404,
          "NOT_FOUND",
          "Archive entry not found.",
          extraHeaders,
        );
        return true;
      }
      writeJson(res, 200, page, extraHeaders);
      return true;
    }
    if (subPath === "/archive/reopen" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const id = typeof body.data.id === "string" ? body.data.id.trim() : "";
      if (!VALID_ARCHIVE_ID_RE.test(id)) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Valid archive id is required.",
          extraHeaders,
        );
        return true;
      }
      const entry = await this.#uxV3.getArchiveEntry(id);
      if (!entry) {
        writeError(
          res,
          404,
          "NOT_FOUND",
          "Archive entry not found.",
          extraHeaders,
        );
        return true;
      }
      const rawCwd =
        typeof body.data.cwd === "string" && body.data.cwd.trim()
          ? body.data.cwd.trim()
          : (entry.cwd ?? "");
      const validCwd = await this.#uxV3.validateReopenCwd(rawCwd);
      if (!validCwd) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Reopen working directory is invalid or does not exist.",
          extraHeaders,
        );
        return true;
      }
      const reopenArgv = resolveReopenArgv(entry);
      if (!reopenArgv.ok) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          reopenArgv.message,
          extraHeaders,
        );
        return true;
      }
      const { target, detection } = await this.#resolveDialTarget();
      if (!this.#options.dialTargetOverride && !detection.running) {
        writeError(
          res,
          503,
          "HERDR_CORE_UNAVAILABLE",
          detection.installed
            ? "herdr-core is installed but not running."
            : detection.installHint,
          extraHeaders,
        );
        return true;
      }
      let created: HerdrCoreTerminal;
      try {
        created = await callHerdrCoreRpc<HerdrCoreTerminal>(
          target,
          "terminal.run",
          {
            cwd: validCwd,
            ...(reopenArgv.argv ? { argv: reopenArgv.argv } : {}),
            ...(entry.name ? { name: entry.name } : {}),
            labels: { "linger.reopened_from": entry.id },
          },
        );
      } catch (error) {
        const mapped = mapRpcError(error);
        writeError(
          res,
          mapped.status,
          mapped.code,
          mapped.message,
          extraHeaders,
        );
        return true;
      }
      writeJson(
        res,
        200,
        {
          reopened_id: entry.id,
          cwd: validCwd,
          terminal: this.#uxV3.enrichTerminal(created),
        },
        extraHeaders,
      );
      return true;
    }
    if (subPath.startsWith("/archive/") && method === "DELETE") {
      const rawId = subPath.slice("/archive/".length);
      let decodedId: string;
      try {
        decodedId = decodeURIComponent(rawId).trim();
      } catch {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "Invalid archive id.",
          extraHeaders,
        );
        return true;
      }
      const del = await this.#uxV3.deleteArchive(decodedId);
      if (!del.ok) {
        writeError(res, del.status, del.code, del.message, extraHeaders);
        return true;
      }
      writeJson(res, 200, { deleted: true, id: del.id }, extraHeaders);
      return true;
    }
    if (subPath === "/rewind/points" && method === "GET") {
      const address = validateIdentifier(query.get("address"));
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address is required.",
          extraHeaders,
        );
        return true;
      }
      const cwd = query.get("cwd")?.trim() || process.cwd();
      const payload = await this.#uxV3.listRewindPoints(cwd, address);
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/rewind/preview" && method === "GET") {
      const address = validateIdentifier(query.get("address"));
      const messageId = query.get("message_id")?.trim() ?? "";
      if (!address || !messageId) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address and message_id are required.",
          extraHeaders,
        );
        return true;
      }
      const cwd = query.get("cwd")?.trim() || process.cwd();
      try {
        const preview = await this.#uxV3.previewRewind(cwd, address, messageId);
        if (!preview) {
          writeError(
            res,
            404,
            "NOT_FOUND",
            "Checkpoint not found.",
            extraHeaders,
          );
          return true;
        }
        writeJson(res, 200, preview, extraHeaders);
      } catch (error) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          error instanceof Error ? error.message : "Failed to preview rewind.",
          extraHeaders,
        );
      }
      return true;
    }
    if (subPath === "/rewind" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      const messageId =
        typeof body.data.message_id === "string"
          ? body.data.message_id.trim()
          : "";
      const mode = body.data.mode;
      if (
        !address ||
        !messageId ||
        (mode !== "both" && mode !== "conversation" && mode !== "code")
      ) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address, message_id, and mode (both|conversation|code) are required.",
          extraHeaders,
        );
        return true;
      }
      const cwd =
        typeof body.data.cwd === "string" && body.data.cwd.trim()
          ? body.data.cwd.trim()
          : process.cwd();
      try {
        const result = await this.#uxV3.executeRewind({
          repo_root: cwd,
          address,
          message_id: messageId,
          mode,
        });
        if (!result) {
          writeError(
            res,
            404,
            "NOT_FOUND",
            "Checkpoint not found.",
            extraHeaders,
          );
          return true;
        }
        writeJson(res, 200, result, extraHeaders);
      } catch (error) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          error instanceof Error ? error.message : "Failed to execute rewind.",
          extraHeaders,
        );
      }
      return true;
    }
    if (subPath === "/branch" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      const messageId =
        typeof body.data.message_id === "string"
          ? body.data.message_id.trim()
          : "";
      const mode = body.data.mode;
      if (!address || !messageId || (mode !== "after" && mode !== "before")) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address, message_id, and mode (after|before) are required.",
          extraHeaders,
        );
        return true;
      }
      const branchId = `br-${randomBytes(8).toString("hex")}`;

      const { target, detection } = await this.#resolveDialTarget();
      if (!this.#options.dialTargetOverride && !detection.running) {
        writeError(
          res,
          503,
          "HERDR_CORE_UNAVAILABLE",
          detection.installed
            ? "herdr-core is installed but not running."
            : detection.installHint,
          extraHeaders,
        );
        return true;
      }
      let created: HerdrCoreTerminal;
      try {
        created = await callHerdrCoreRpc<HerdrCoreTerminal>(
          target,
          "terminal.run",
          {
            labels: {
              "linger.branch_id": branchId,
              "linger.branch_source": address,
              "linger.branch_message": messageId,
              "linger.branch_mode": mode,
            },
          },
        );
      } catch (error) {
        const mapped = mapRpcError(error);
        writeError(
          res,
          mapped.status,
          mapped.code,
          mapped.message,
          extraHeaders,
        );
        return true;
      }
      const newAddress = created.address;
      writeJson(
        res,
        200,
        {
          branch_id: branchId,
          source_address: address,
          ...(newAddress ? { new_address: newAddress } : {}),
          message_id: messageId,
          mode,
          seed_item_count: 0,
          created_at: new Date().toISOString(),
        },
        extraHeaders,
      );
      return true;
    }
    if (subPath === "/search" && method === "GET") {
      const q = query.get("q")?.trim() ?? "";
      if (!q) {
        writeError(res, 400, "INVALID_REQUEST", "q is required.", extraHeaders);
        return true;
      }
      const limit = parsePositiveInt(query.get("limit"), 30, 1, 100);
      const payload = await this.#uxV3.searchSessions(q, limit);
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/mutes" && method === "PUT") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address =
        typeof body.data.address === "string"
          ? body.data.address.trim()
          : undefined;
      const workspace =
        typeof body.data.workspace === "string"
          ? body.data.workspace.trim()
          : undefined;
      if ((!address && !workspace) || typeof body.data.muted !== "boolean") {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address or workspace and boolean muted are required.",
          extraHeaders,
        );
        return true;
      }
      const snap = await this.#uxV3.updateMutes({
        ...(address ? { address } : {}),
        ...(workspace ? { workspace } : {}),
        muted: body.data.muted,
      });
      writeJson(res, 200, snap, extraHeaders);
      return true;
    }
    if (subPath === "/pins" && method === "PUT") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      if (!address || typeof body.data.pinned !== "boolean") {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address and boolean pinned are required.",
          extraHeaders,
        );
        return true;
      }
      const snap = await this.#uxV3.updatePins({
        address,
        pinned: body.data.pinned,
      });
      writeJson(res, 200, snap, extraHeaders);
      return true;
    }
    if (subPath === "/scheduled-send" && method === "GET") {
      const payload = await this.#uxV3.listScheduledSends(
        query.get("address") ?? undefined,
      );
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/scheduled-send" && method === "PUT") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      const text = typeof body.data.text === "string" ? body.data.text : "";
      if (!address || !text.trim()) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address and text are required.",
          extraHeaders,
        );
        return true;
      }
      const payload = await this.#uxV3.putScheduledSend({
        ...(typeof body.data.id === "string" ? { id: body.data.id } : {}),
        address,
        text,
        ...(typeof body.data.scheduled_for === "string"
          ? { scheduled_for: body.data.scheduled_for }
          : {}),
      });
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/scheduled-send" && method === "DELETE") {
      const id = query.get("id")?.trim() || undefined;
      const address = query.get("address")?.trim() || undefined;
      if (!id && !address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "id or address is required.",
          extraHeaders,
        );
        return true;
      }
      const payload = await this.#uxV3.deleteScheduledSend(id, address);
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/schedule-resume" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address is required.",
          extraHeaders,
        );
        return true;
      }
      const payload = await this.#uxV3.scheduleResume({
        address,
        ...(typeof body.data.resume_cmd === "string"
          ? { resume_cmd: body.data.resume_cmd }
          : {}),
        ...(typeof body.data.reset_at === "string"
          ? { reset_at: body.data.reset_at }
          : {}),
        ...(typeof body.data.window_kind === "string"
          ? { window_kind: body.data.window_kind }
          : {}),
        ...(typeof body.data.snooze_seconds === "number"
          ? { snooze_seconds: body.data.snooze_seconds }
          : {}),
      });
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/schedule-resume" && method === "DELETE") {
      const address = validateIdentifier(query.get("address"));
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address is required.",
          extraHeaders,
        );
        return true;
      }
      const payload = await this.#uxV3.deleteScheduledResume(address);
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/models" && method === "GET") {
      const agent = query.get("agent") ?? "";
      const cwd = query.get("cwd") ?? "";
      const fast = parseBooleanParam(query.get("fast"), false);
      writeJson(
        res,
        200,
        this.#uxV3.listModels(agent, cwd, fast),
        extraHeaders,
      );
      return true;
    }
    if (subPath === "/permission-mode" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      const mode = body.data.mode;
      if (
        !address ||
        (mode !== "ask" && mode !== "auto" && mode !== "bypass")
      ) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address and mode (ask|auto|bypass) are required.",
          extraHeaders,
        );
        return true;
      }
      const payload = await this.#uxV3.setPermissionMode(address, mode);
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/recap" && (method === "GET" || method === "POST")) {
      let address: string | null;
      let awaySeconds = 0;
      let force = method === "POST";
      if (method === "GET") {
        address = validateIdentifier(query.get("address"));
        awaySeconds = parsePositiveInt(
          query.get("away_seconds"),
          0,
          0,
          86400 * 365,
        );
      } else {
        const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
        if (!body.ok) {
          writeError(res, body.status, body.code, body.message, extraHeaders);
          return true;
        }
        address = validateIdentifier(body.data.address);
        if (
          typeof body.data.away_seconds === "number" &&
          body.data.away_seconds >= 0
        ) {
          awaySeconds = Math.trunc(body.data.away_seconds);
        }
        if (typeof body.data.force === "boolean") {
          force = body.data.force;
        }
      }
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address is required.",
          extraHeaders,
        );
        return true;
      }
      const payload = this.#uxV3.buildRecap({
        address,
        away_seconds: awaySeconds,
        force,
      });
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/replies" && method === "POST") {
      const body = await readJsonBody(req, DEFAULT_SMALL_JSON_BODY_BYTES);
      if (!body.ok) {
        writeError(res, body.status, body.code, body.message, extraHeaders);
        return true;
      }
      const address = validateIdentifier(body.data.address);
      if (!address) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "address is required.",
          extraHeaders,
        );
        return true;
      }
      const payload = await this.#uxV3.suggestReplies({
        address,
        turn: 0,
        status_state: "idle",
      });
      writeJson(res, 200, payload, extraHeaders);
      return true;
    }
    if (subPath === "/landed" && method === "GET") {
      const cwd = query.get("cwd")?.trim() ?? "";
      if (!cwd) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          "cwd is required.",
          extraHeaders,
        );
        return true;
      }
      try {
        const payload = await this.#uxV3.checkLanded(
          cwd,
          query.get("branch") ?? undefined,
          query.get("base") ?? undefined,
        );
        writeJson(res, 200, payload, extraHeaders);
      } catch (error) {
        writeError(
          res,
          400,
          "INVALID_REQUEST",
          error instanceof Error
            ? error.message
            : "Failed to inspect git repo.",
          extraHeaders,
        );
      }
      return true;
    }
    return false;
  }

  async #runUxV3Tick(recheckIntervalMs: number): Promise<void> {
    if (this.#activeUxTick !== undefined || !this.#running || !this.#server) {
      return;
    }
    const epoch = this.#lifecycleEpoch;
    const uxV3 = this.#uxV3;
    if (!uxV3.hasActiveBackgroundWorkSync()) {
      this.#clearUxV3TickTimer();
      return;
    }
    if (!uxV3.hasDueBackgroundWorkSync()) {
      return;
    }
    const tickToken = {};
    this.#activeUxTick = tickToken;
    try {
      const { target, detection } = await this.#resolveFastDialTarget();
      if (
        !this.#isEpochActive(epoch) ||
        (!this.#options.dialTargetOverride && !detection.running)
      ) {
        return;
      }
      await uxV3.tickScheduledSends(
        async (address) => {
          const term = await callHerdrCoreRpc<HerdrCoreTerminal>(
            target,
            "terminal.get",
            { terminal: address },
            2_000,
          ).catch(() => null);
          if (!term || term.state !== "live") return null;
          return terminalStatusWord(term) ?? "idle";
        },
        async (address, text) => {
          await callHerdrCoreRpc(
            target,
            "terminal.send",
            { terminal: address, text },
            3_000,
          );
          return true;
        },
        recheckIntervalMs,
      );
      await uxV3.tickScheduledResumes(async (address, resumeCmd) => {
        await callHerdrCoreRpc(
          target,
          "terminal.send",
          { terminal: address, text: resumeCmd },
          3_000,
        );
        return true;
      });
      if (!this.#isEpochActive(epoch)) return;

      const sleepSettings = await uxV3.getSleepSettings();
      if (
        !sleepSettings.auto_sleep_enabled &&
        !sleepSettings.pty_emergency_archive_enabled
      ) {
        return;
      }
      const list = await callHerdrCoreRpc<TerminalListRpcResult>(
        target,
        "terminal.list",
        { all: false },
        3_000,
      ).catch(() => null);
      if (!this.#isEpochActive(epoch)) return;
      const terminals = list?.terminals ?? [];
      if (sleepSettings.auto_sleep_enabled) {
        const candidates = terminals
          .filter((t) => t.state === "live")
          .map((t) => ({
            address: t.address,
            workspace:
              t.labels?.["herdr.space"] || t.labels?.["linger.room"] || t.cwd,
            cwd: t.cwd,
            agent: t.status?.app ?? "",
            lastActivityMs: t.status_ms ?? t.created_ms ?? 0,
            isWorking: ["working", "blocked"].includes(
              terminalStatusWord(t) ?? "",
            ),
            isViewed: uxV3.isViewed(t.address),
            hasChildProcess: hasActiveTerminalChild(t),
          }));
        await uxV3.evaluateIdleSleepTick(candidates, {
          sendGracefulExit: async (address, agent) => {
            if (["claude", "codex", "pi"].includes(agent.toLowerCase())) {
              await callHerdrCoreRpc(
                target,
                "terminal.send",
                { terminal: address, text: "/exit" },
                2_000,
              );
            } else {
              await callHerdrCoreRpc(
                target,
                "terminal.keys",
                { terminal: address, keys: ["ctrl+d"] },
                2_000,
              );
            }
          },
        });
      }
      if (sleepSettings.pty_emergency_archive_enabled) {
        const usage = await readHostPtyUsage(this.#options.ptyUsageDeps).catch(
          () => null,
        );
        const victim = await uxV3.selectPtyEmergencyArchiveCandidate(
          usage,
          terminals,
        );
        if (victim) {
          const current = await callHerdrCoreRpc<HerdrCoreTerminal>(
            target,
            "terminal.get",
            { terminal: victim.address },
            2000,
          );
          if (
            !this.#isEpochActive(epoch) ||
            current.address !== victim.address ||
            current.created_ms !== victim.created_ms ||
            current.state !== "live" ||
            ["working", "blocked"].includes(
              terminalStatusWord(current) ?? "",
            ) ||
            hasActiveTerminalChild(current) ||
            !uxV3.isSleeping(victim.address) ||
            uxV3.isViewed(victim.address)
          )
            return;
          const saved = await uxV3.createArchive({
            address: victim.address,
            ...(victim.name ? { name: victim.name } : {}),
            ...(victim.title ? { title: victim.title } : {}),
            cwd: victim.cwd,
            labels: victim.labels,
          });
          if (
            !saved.ok ||
            !this.#server ||
            !this.#isEpochActive(epoch) ||
            !(await uxV3.getSleepSettings()).pty_emergency_archive_enabled ||
            !uxV3.isSleeping(victim.address) ||
            uxV3.isViewed(victim.address)
          )
            return;
          await callHerdrCoreRpc(
            target,
            "terminal.kill",
            { terminal: victim.address },
            2_000,
          );
          await callHerdrCoreRpc(
            target,
            "terminal.rm",
            { terminal: victim.address },
            2_000,
          ).catch(() => undefined);
        }
      }
    } catch {
      // Never crash the Electron main process on a background UX tick error.
    } finally {
      if (this.#activeUxTick === tickToken) {
        this.#activeUxTick = undefined;
      }
      if (this.#isEpochActive(epoch) && this.#uxV3 === uxV3) {
        this.#syncUxV3TickTimer();
      }
    }
  }

  async #handleStatus(
    res: ServerResponse,
    extraHeaders: OutgoingHttpHeaders,
  ): Promise<void> {
    const features = [
      "herdr_core_v1",
      "herdr_core_viewer_v1",
      FEATURE_HERDR_CORE_PANE_HEALTH_V1,
      FEATURE_HERDR_CORE_CONVERSATION_V2,
      FEATURE_HERDR_CORE_SLEEP_V1,
      FEATURE_HERDR_CORE_ARCHIVE_V1,
      FEATURE_HERDR_CORE_REWIND_V1,
      FEATURE_HERDR_CORE_SEARCH_V1,
    ] as const;
    const ptyUsage = await readHostPtyUsage(this.#options.ptyUsageDeps).catch(
      () => null,
    );
    const { target, detection } = await this.#resolveDialTarget();
    if (!this.#options.dialTargetOverride && !detection.running) {
      const payload: HerdrCoreStatusPayload = {
        available: false,
        version: detection.version,
        core_id: null,
        core_name: null,
        pid: null,
        uptime_ms: null,
        live_count: 0,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
        shared_core: detection.sharedCore,
        socket_path: detection.socketPath,
        binary_path: detection.binaryPath,
        features,
        ...(ptyUsage ? { pty_usage: ptyUsage } : {}),
      };
      writeJson(res, 200, payload, extraHeaders);
      return;
    }

    try {
      const [statusResult, listResult, loginSession] = await Promise.all([
        callHerdrCoreRpc<ServerStatusRpcResult>(target, "server.status", {}),
        callHerdrCoreRpc<TerminalListRpcResult>(target, "terminal.list", {
          all: true,
        }),
        this.#sessionRepairer.detect(target).catch(() => undefined),
      ]);
      const rawTerminals = listResult.terminals ?? [];
      const liveSet = new Set<string>();
      const terminals = rawTerminals.map((term) => {
        if (term.state === "live") {
          liveSet.add(term.address);
          return this.#paneHealth.applyCached(term);
        }
        return term;
      });
      this.#paneHealth.prune(liveSet);
      let liveCount = 0;
      let finishedCount = 0;
      let blockedCount = 0;
      let workingCount = 0;
      for (const term of terminals) {
        if (term.state === "live") {
          liveCount += 1;
          const word = terminalStatusWord(term);
          if (word === "blocked") blockedCount += 1;
          else if (word === "working") workingCount += 1;
        } else {
          finishedCount += 1;
        }
      }

      const payload: HerdrCoreStatusPayload = {
        available: true,
        version: statusResult.version ?? detection.version,
        core_id: statusResult.core?.id ?? null,
        core_name: statusResult.core?.name ?? null,
        pid: statusResult.pid ?? null,
        uptime_ms: statusResult.uptime_ms ?? null,
        live_count:
          statusResult.live ?? statusResult.terminals?.live ?? liveCount,
        finished_count:
          statusResult.finished ??
          statusResult.terminals?.finished ??
          finishedCount,
        blocked_count: blockedCount,
        working_count: workingCount,
        machines: enrichMachinesWithTerminalCounts(
          listResult.machines ?? [],
          terminals,
        ),
        shared_core: detection.sharedCore,
        socket_path: detection.socketPath,
        binary_path: detection.binaryPath,
        features,
        ...(loginSession ? { login_session: loginSession } : {}),
        ...(ptyUsage ? { pty_usage: ptyUsage } : {}),
      };
      writeJson(res, 200, payload, extraHeaders);
    } catch {
      const payload: HerdrCoreStatusPayload = {
        available: false,
        version: detection.version,
        core_id: null,
        core_name: null,
        pid: null,
        uptime_ms: null,
        live_count: 0,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
        shared_core: detection.sharedCore,
        socket_path: detection.socketPath,
        binary_path: detection.binaryPath,
        features,
        ...(ptyUsage ? { pty_usage: ptyUsage } : {}),
      };
      writeJson(res, 200, payload, extraHeaders);
    }
  }

  #dispatchUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    subPath: string,
    search: string,
  ): void {
    const epoch = this.#lifecycleEpoch;
    if (!this.#isEpochActive(epoch)) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    if (subPath !== "/attach") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (this.#activeSessions.size >= this.#maxSessions) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    const query = new URLSearchParams(search);
    const address = validateIdentifier(query.get("address"));
    if (!address) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }

    const initialCols = parsePositiveInt(query.get("cols"), 100, 10, 500);
    const initialRows = parsePositiveInt(query.get("rows"), 32, 4, 200);
    const initialObserve = parseBooleanParam(query.get("observe"), true);
    const history = parsePositiveInt(query.get("history"), 200, 0, 5_000);
    const resumed = parseBooleanParam(query.get("resumed"), false);

    let activeChannel: number | null = null;
    let observe = initialObserve;
    let cols = initialCols;
    let rows = initialRows;
    let switchingMode = false;
    let attaching = false;
    const viewer = new AttachViewer(query);
    let pendingFrameBytes = 0;
    let inflightWsPuts = 0;
    let unsubscribeDrain: (() => void) | undefined;
    const pendingFrames: HerdrCoreFrame[] = [];
    let framedSession: HerdrCoreFramedSession | null = null;
    let ws: WebSocketServerConnection | null = null;
    let tornDown = false;

    const uxV3 = this.#uxV3;
    const sessionHandle = {
      close: () => teardown(),
    };

    uxV3.setViewed(address, true);
    uxV3.releaseHold(address);

    const teardown = (): void => {
      if (tornDown) return;
      tornDown = true;
      uxV3.setViewed(address, false);
      uxV3.parkHold(address, cols, rows, cols > 0 && cols <= 90);
      pendingFrames.length = 0;
      pendingFrameBytes = 0;
      unsubscribeDrain?.();
      unsubscribeDrain = undefined;
      this.#activeSessions.delete(sessionHandle);
      if (framedSession) {
        if (activeChannel !== null) {
          framedSession.sendCloseChannel(activeChannel);
        }
        framedSession.close();
        framedSession = null;
      }
      if (ws && !ws.closed) {
        ws.close(1000, "Closed");
      }
    };

    const sendWsJson = (payload: Record<string, unknown>): void => {
      ws?.sendText(JSON.stringify(payload));
    };

    const handleChannelFrame = (
      session: HerdrCoreFramedSession,
      frame: HerdrCoreFrame,
    ): void => {
      if (tornDown || frame.channel !== activeChannel) return;
      if (frame.kind === FrameKind.DATA) {
        if (frame.payload.length > 0 && ws) {
          if (frame.payload.includes("\x1b]7577;")) {
            uxV3.verifyRestBeacon(address, frame.payload.toString("utf8"));
          }
          if (ws.bufferedAmount + frame.payload.length > WS_HARD_LIMIT_BYTES) {
            sendWsJson({ type: "closed", reason: "slow_consumer" });
            teardown();
            return;
          }
          const written = ws.sendBinary(frame.payload);
          viewer.written(session, frame, written);
        }
      } else if (
        frame.kind === FrameKind.SIZE_CONTROL ||
        frame.kind === FrameKind.RESIZE
      ) {
        const grid = viewer.grid(frame);
        if (!grid) return;
        ({ cols, rows } = grid);
        sendWsJson(grid);
      } else if (frame.kind === FrameKind.FACTS) {
        try {
          const facts = JSON.parse(frame.payload.toString("utf8")) as Record<
            string,
            unknown
          >;
          sendWsJson({ ...facts, type: "status" });
        } catch {
          // Ignore non-JSON facts payload.
        }
      } else if (frame.kind === FrameKind.CLOSE) {
        if (!switchingMode) {
          activeChannel = null;
          sendWsJson({
            type: "closed",
            reason: channelCloseReason(frame.payload),
          });
          teardown();
        }
      }
    };

    const attachOnSession = async (
      session: HerdrCoreFramedSession,
      params: {
        readonly nextObserve: boolean;
        readonly nextCols: number;
        readonly nextRows: number;
        readonly isResumed: boolean;
      },
    ): Promise<void> => {
      attaching = true;
      pendingFrames.length = 0;
      pendingFrameBytes = 0;
      try {
        const result = await session.call<AttachRpcResult>("terminal.attach", {
          terminal: address,
          cols: params.nextCols,
          rows: params.nextRows,
          observe: params.nextObserve,
          history: params.isResumed ? 0 : history,
          resumed: params.isResumed,
          resize_notifications: true,
          ...viewer.params,
        });
        if (tornDown) {
          session.sendCloseChannel(result.channel);
          return;
        }
        activeChannel = result.channel;
        viewer.attached(result.size_control);
        observe = params.nextObserve;
        cols = result.terminal?.cols ?? params.nextCols;
        rows = result.terminal?.rows ?? params.nextRows;
        attaching = false;
        sendWsJson({
          type: "attached",
          terminal: result.terminal,
          ...viewer.flags,
          cols,
          rows,
          observe,
          resize_notifications: Boolean(result.resize_notifications),
          automatic_input: Boolean(result.automatic_input),
        });
        // Flush any initial screen paint frames that arrived in the same
        // socket chunk as the channel-0 terminal.attach RPC reply.
        pendingFrameBytes = 0;
        for (const buffered of pendingFrames.splice(0)) {
          handleChannelFrame(session, buffered);
        }
      } finally {
        attaching = false;
        pendingFrames.length = 0;
        pendingFrameBytes = 0;
      }
    };

    const maxWsBytes = Math.max(
      DEFAULT_MAX_JSON_BODY_BYTES,
      Math.ceil(this.#maxPutBytes * 1.4) + 64 * 1024,
    );

    ws = acceptWebSocket(
      req,
      socket,
      head,
      {
        onBinary: (data) => {
          if (tornDown || !framedSession || activeChannel === null) return;
          if (observe) {
            sendWsJson({
              type: "error",
              code: "OBSERVE_ONLY",
              message:
                "Terminal is in observe mode; switch to interactive mode to type.",
            });
            return;
          }
          framedSession.sendData(activeChannel, data);
        },
        onText: (text) => {
          if (tornDown) return;
          let message: Record<string, unknown>;
          try {
            const parsed = JSON.parse(text) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
              return;
            message = parsed as Record<string, unknown>;
          } catch {
            sendWsJson({
              type: "error",
              code: "INVALID_MESSAGE",
              message: "Control frames must be valid JSON objects.",
            });
            return;
          }

          const type = message.type;
          if (type === "ping") {
            sendWsJson({ type: "pong" });
            return;
          }

          if (viewer.handle(message, framedSession, activeChannel, observe))
            return;
          if (type === "focus") {
            if (typeof message.focused !== "boolean") {
              sendWsJson({
                type: "error",
                code: "INVALID_MESSAGE",
                message: "focus message requires boolean focused field.",
              });
              return;
            }
            if (!observe && framedSession && activeChannel !== null) {
              framedSession.sendFocus(activeChannel, message.focused);
            }
            return;
          }

          if (type === "resize") {
            if (observe) {
              sendWsJson({
                type: "error",
                code: "OBSERVE_ONLY",
                message: "Cannot resize terminal while in observe mode.",
              });
              return;
            }
            const nextCols =
              typeof message.cols === "number"
                ? Math.max(10, Math.min(500, Math.trunc(message.cols)))
                : cols;
            const nextRows =
              typeof message.rows === "number"
                ? Math.max(4, Math.min(200, Math.trunc(message.rows)))
                : rows;
            cols = nextCols;
            rows = nextRows;
            if (framedSession && activeChannel !== null) {
              framedSession.sendResize(activeChannel, cols, rows);
            }
            return;
          }

          if (type === "mode") {
            if (typeof message.observe !== "boolean") {
              sendWsJson({
                type: "error",
                code: "INVALID_MESSAGE",
                message: "mode message requires boolean observe field.",
              });
              return;
            }
            const nextObserve = message.observe;
            const nextCols =
              typeof message.cols === "number"
                ? Math.max(10, Math.min(500, Math.trunc(message.cols)))
                : cols;
            const nextRows =
              typeof message.rows === "number"
                ? Math.max(4, Math.min(200, Math.trunc(message.rows)))
                : rows;
            if (!framedSession) {
              sendWsJson({
                type: "error",
                code: "SESSION_NOT_READY",
                message: "Terminal session is not connected yet.",
              });
              return;
            }
            if (attaching || switchingMode) {
              sendWsJson({
                type: "error",
                code: "MODE_SWITCH_IN_PROGRESS",
                message:
                  "A terminal attach or mode switch is already in progress.",
              });
              return;
            }
            if (nextObserve === observe) {
              sendWsJson({
                type: "attached",
                cols,
                rows,
                observe,
                ...viewer.flags,
              });
              return;
            }
            const session = framedSession;
            const previousChannel = activeChannel;
            switchingMode = true;
            activeChannel = null;
            if (previousChannel !== null) {
              session.sendCloseChannel(previousChannel);
            }
            void attachOnSession(session, {
              nextObserve,
              nextCols,
              nextRows,
              isResumed: true,
            })
              .catch((error: unknown) => {
                if (tornDown) return;
                const mapped = mapRpcError(error);
                sendWsJson({
                  type: "error",
                  code: mapped.code,
                  message: mapped.message,
                });
                sendWsJson({ type: "closed", reason: "mode_switch_failed" });
                teardown();
              })
              .finally(() => {
                switchingMode = false;
              });
            return;
          }

          if (type === "put") {
            if (!framedSession || activeChannel === null) {
              sendWsJson({
                type: "error",
                code: "SESSION_NOT_READY",
                message: "Terminal session is not attached yet.",
              });
              return;
            }
            if (observe) {
              sendWsJson({
                type: "error",
                code: "OBSERVE_ONLY",
                message: "Cannot upload files while in observe mode.",
              });
              return;
            }
            const safeName = validatePutFilename(message.name);
            if (!safeName) {
              sendWsJson({
                type: "error",
                code: "INVALID_REQUEST",
                message: "Valid safe filename is required for put.",
              });
              return;
            }
            const validated = decodeAndValidatePutBase64(
              message.data_base64,
              this.#maxPutBytes,
            );
            if (!validated.ok) {
              sendWsJson({
                type: "error",
                code: validated.code,
                message: validated.message,
              });
              return;
            }
            if (inflightWsPuts >= MAX_CONCURRENT_WS_PUTS) {
              sendWsJson({
                type: "error",
                code: "TOO_MANY_REQUESTS",
                message: "Too many concurrent file uploads in progress.",
              });
              return;
            }
            inflightWsPuts += 1;
            void framedSession
              .call<PutRpcResult>("terminal.put", {
                terminal: address,
                name: safeName,
                data: validated.normalized,
              })
              .then((resPut) => {
                if (tornDown) return;
                sendWsJson({
                  type: "put_result",
                  path: resPut.path ?? "",
                  name: safeName,
                  bytes: validated.bytes,
                });
              })
              .catch((error: unknown) => {
                if (tornDown) return;
                const mapped = mapRpcError(error);
                sendWsJson({
                  type: "error",
                  code: mapped.code,
                  message: mapped.message,
                });
              })
              .finally(() => {
                inflightWsPuts = Math.max(0, inflightWsPuts - 1);
              });
          }
        },
        onClose: () => teardown(),
        onError: () => teardown(),
      },
      { maxMessageBytes: maxWsBytes, maxBufferedBytes: WS_HARD_LIMIT_BYTES },
    );

    if (!ws || tornDown) return;
    if (!this.#isEpochActive(epoch)) {
      teardown();
      return;
    }
    this.#activeSessions.add(sessionHandle);
    unsubscribeDrain = ws.onDrain(() => {
      if (tornDown || !framedSession || activeChannel === null) return;
      viewer.drain(framedSession, activeChannel);
    });

    void (async () => {
      try {
        const { target } = await this.#resolveDialTarget();
        if (tornDown || !this.#isEpochActive(epoch)) {
          teardown();
          return;
        }
        const { session, hello } = await HerdrCoreFramedSession.connect(
          target,
          {
            onFrame: (frame) => {
              if (tornDown) return;
              if (attaching) {
                if (
                  pendingFrames.length < MAX_PENDING_ATTACH_FRAMES &&
                  pendingFrameBytes + frame.payload.length <=
                    MAX_PENDING_ATTACH_BYTES
                ) {
                  pendingFrames.push(frame);
                  pendingFrameBytes += frame.payload.length;
                }
                return;
              }
              handleChannelFrame(session, frame);
            },
            onClose: () => {
              if (!tornDown) {
                sendWsJson({ type: "closed", reason: "core_disconnected" });
                teardown();
              }
            },
          },
        );
        if (tornDown || !this.#isEpochActive(epoch)) {
          session.close();
          teardown();
          return;
        }
        viewer.negotiate(hello.features);
        framedSession = session;
        await attachOnSession(session, {
          nextObserve: initialObserve,
          nextCols: initialCols,
          nextRows: initialRows,
          isResumed: resumed,
        });
      } catch (error) {
        if (tornDown) return;
        const mapped = mapRpcError(error);
        sendWsJson({
          type: "error",
          code: mapped.code,
          message: mapped.message,
        });
        teardown();
      }
    })();
  }
}
