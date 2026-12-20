#!/usr/bin/env node
/**
 * LingerX Mobile — Termux Phone Pi Agent Loopback Bridge.
 *
 * Zero-dependency Node.js HTTP/SSE bridge that lets LingerX Android talk to a
 * local `@earendil-works/pi-coding-agent` (`pi`) running inside Termux on the
 * same Android phone, while coexisting cleanly with Desktop Companion hosts.
 *
 * Security invariants:
 *   - Strictly binds to loopback only (`127.0.0.1` / `::1` / `localhost`).
 *   - Rejects non-loopback client sockets and requires a Bearer token on all
 *     `/v1/*` and `/health` routes (constant-time verification).
 *   - Restricts working directories to the configured `--cwd` workspace root.
 *
 * Usage (in Termux):
 *   node android-pi-bridge.mjs --port 11438 --cwd "$HOME/pi-workspace"
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PORT = 11438;
export const DEFAULT_HOST = "127.0.0.1";
export const PROTOCOL_VERSION = 1;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SESSIONS_DEFAULT = 6;
const SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Returns true strictly for loopback bind addresses.
 * @param {string} host
 */
export function isLoopbackHost(host) {
  const normalized = String(host ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Returns true if the remote socket IP is a loopback address.
 * @param {string | undefined} addr
 */
export function isLoopbackRemoteAddress(addr) {
  const normalized = String(addr ?? "")
    .trim()
    .toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "::ffff:127.0.0.1"
  );
}

/**
 * Constant-time string comparison for Bearer tokens.
 * @param {string} provided
 * @param {string} expected
 */
export function timingSafeTokenEqual(provided, expected) {
  const a = Buffer.from(String(provided ?? ""), "utf8");
  const b = Buffer.from(String(expected ?? ""), "utf8");
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Resolves a requested working directory while preventing traversal outside workspaceRoot.
 * @param {string} workspaceRoot
 * @param {string | undefined} requestedCwd
 */
export function resolveScopedCwd(workspaceRoot, requestedCwd) {
  const rootReal = fs.existsSync(workspaceRoot)
    ? fs.realpathSync(workspaceRoot)
    : path.resolve(workspaceRoot);
  const raw = String(requestedCwd ?? "").trim();
  if (!raw) {
    return rootReal;
  }
  const candidate = path.isAbsolute(raw)
    ? path.resolve(raw)
    : path.resolve(rootReal, raw);
  const resolved = fs.existsSync(candidate)
    ? fs.realpathSync(candidate)
    : candidate;
  const rel = path.relative(rootReal, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw Object.assign(
      new Error(
        "Requested working directory escapes the configured workspace root",
      ),
      { statusCode: 403, code: "cwd_out_of_scope" },
    );
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw Object.assign(
      new Error("Requested working directory does not exist"),
      {
        statusCode: 400,
        code: "cwd_not_found",
      },
    );
  }
  return resolved;
}

/**
 * Truncates noisy tool args or results for compact mobile UI preview cards.
 * @param {unknown} value
 * @param {number} maxChars
 */
export function previewPayload(value, maxChars = 240) {
  if (value === undefined || value === null) return "";
  let text;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

/**
 * Translates one raw JSONL event line from `pi --mode rpc` into normalized bridge SSE events.
 * @param {string} line
 * @returns {Array<{ event: string, data: Record<string, unknown> }>}
 */
export function translatePiRpcLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return [];
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!frame || typeof frame !== "object") return [];

  const type = String(frame.type ?? "");
  switch (type) {
    case "agent_start":
    case "turn_start":
      return [{ event: "status", data: { stage: "thinking" } }];

    case "message_update": {
      const update = frame.assistantMessageEvent;
      if (!update || typeof update !== "object") return [];
      const uType = String(update.type ?? "");
      if (
        uType === "text_delta" &&
        typeof update.delta === "string" &&
        update.delta.length > 0
      ) {
        return [{ event: "delta", data: { text: update.delta } }];
      }
      if (
        uType === "thinking_delta" &&
        typeof update.delta === "string" &&
        update.delta.length > 0
      ) {
        return [{ event: "thinking", data: { text: update.delta } }];
      }
      if (uType === "toolcall_start") {
        const block =
          update.toolCall && typeof update.toolCall === "object"
            ? update.toolCall
            : {};
        const name = String(update.toolName || block.name || "tool");
        const id = String(update.id || block.id || `call_${Date.now()}`);
        return [
          {
            event: "tool_start",
            data: {
              id,
              name,
              args_preview: "",
            },
          },
        ];
      }
      return [];
    }

    case "tool_execution_start": {
      const id = String(frame.toolCallId || `tool_${Date.now()}`);
      const name = String(frame.toolName || "tool");
      return [
        {
          event: "tool_start",
          data: {
            id,
            name,
            args_preview: previewPayload(frame.args, 220),
          },
        },
      ];
    }

    case "tool_execution_end": {
      const id = String(frame.toolCallId || "");
      const name = String(frame.toolName || "tool");
      const ok = !frame.isError && frame.success !== false;
      return [
        {
          event: "tool_end",
          data: {
            id,
            name,
            ok,
            result_preview: previewPayload(frame.result, 240),
          },
        },
      ];
    }

    case "response": {
      if (frame.success === false) {
        const message = String(
          frame.error || frame.errorMessage || "Pi command failed",
        );
        return [{ event: "error", data: { code: "pi_rpc_error", message } }];
      }
      return [];
    }

    case "agent_end": {
      const errMsg = String(frame.errorMessage || "");
      if (errMsg && !frame.aborted) {
        return [
          { event: "error", data: { code: "pi_agent_error", message: errMsg } },
        ];
      }
      return [
        {
          event: "agent_end",
          data: {
            aborted: Boolean(frame.aborted),
            reason: String(frame.reason || ""),
          },
        },
      ];
    }

    case "error": {
      const message = String(
        frame.errorMessage || frame.message || "Pi runtime error",
      );
      return [{ event: "error", data: { code: "pi_error", message } }];
    }

    default:
      return [];
  }
}

/**
 * Probes the installed `pi` CLI binary once.
 * @param {string} piBin
 */
export function defaultProbePi(piBin) {
  const res = spawnSync(piBin, ["--version"], {
    encoding: "utf8",
    timeout: 4000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return { available: false, version: "" };
  }
  const version = String(res.stdout || res.stderr || "")
    .trim()
    .split(/\r?\n/)[0]
    .trim();
  return { available: true, version };
}

/**
 * Default child-process launcher for `pi --mode rpc`.
 */
function defaultSpawnPi({
  piBin,
  sessionDir,
  sessionId,
  cwd,
  model,
  systemPrompt,
}) {
  const args = [
    "--mode",
    "rpc",
    "--session-dir",
    sessionDir,
    "--session-id",
    sessionId,
  ];
  if (model) {
    args.push("--model", model);
  }
  if (systemPrompt) {
    const promptPath = path.join(sessionDir, `${sessionId}.system.md`);
    fs.writeFileSync(promptPath, systemPrompt, {
      encoding: "utf8",
      mode: 0o600,
    });
    args.push("--append-system-prompt", promptPath);
  }
  return spawn(piBin, args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env },
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function writeSse(res, eventName, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(
          Object.assign(
            new Error("Request body exceeds maximum allowed size"),
            {
              statusCode: 413,
              code: "payload_too_large",
            },
          ),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(
          Object.assign(new Error("Invalid JSON request body"), {
            statusCode: 400,
            code: "invalid_json",
          }),
        );
      }
    });
    req.on("error", reject);
  });
}

/**
 * Manages resident `pi --mode rpc` subprocesses keyed by local session ID.
 */
class PiSessionPool {
  constructor({
    piBin,
    workspaceRoot,
    sessionsDir,
    defaultModel,
    maxSessions,
    spawnPi,
  }) {
    this.piBin = piBin;
    this.workspaceRoot = workspaceRoot;
    this.sessionsDir = sessionsDir;
    this.defaultModel = defaultModel;
    this.maxSessions = maxSessions;
    this.spawnPi = spawnPi;
    /** @type {Map<string, any>} */
    this.sessions = new Map();
    this.reqSeq = 0;
  }

  activeSessionIds() {
    return Array.from(this.sessions.keys());
  }

  getOrCreateSession(sessionId, { cwd, model, systemPrompt }) {
    const existing = this.sessions.get(sessionId);
    if (
      existing &&
      !existing.closed &&
      existing.cwd === cwd &&
      existing.model === model
    ) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing) {
      this.closeSession(sessionId);
    }

    if (this.sessions.size >= this.maxSessions) {
      // Evict oldest idle session to stay memory-safe on 12 GB Android devices.
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, sess] of this.sessions.entries()) {
        if (!sess.activeTurn && sess.lastUsedAt < oldestAt) {
          oldestAt = sess.lastUsedAt;
          oldestId = id;
        }
      }
      if (oldestId) {
        this.closeSession(oldestId);
      }
    }

    fs.mkdirSync(this.sessionsDir, { recursive: true, mode: 0o700 });
    const child = this.spawnPi({
      piBin: this.piBin,
      sessionDir: this.sessionsDir,
      sessionId,
      cwd,
      model: model || this.defaultModel || "",
      systemPrompt: systemPrompt || "",
    });

    const session = {
      id: sessionId,
      cwd,
      model: model || this.defaultModel || "",
      child,
      closed: false,
      lastUsedAt: Date.now(),
      stdoutBuf: "",
      stderrTail: "",
      activeTurn: null,
    };

    // Strict LF framing on UTF-8 chunks (never readline, per Pi RPC spec).
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      session.stdoutBuf += chunk;
      let nl = session.stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = session.stdoutBuf.slice(0, nl);
        session.stdoutBuf = session.stdoutBuf.slice(nl + 1);
        this.handleStdoutLine(session, line);
        nl = session.stdoutBuf.indexOf("\n");
      }
    });

    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        session.stderrTail = `${session.stderrTail}${chunk}`.slice(-2048);
      });
    }

    child.on("error", (err) => {
      session.closed = true;
      this.sessions.delete(sessionId);
      const turn = session.activeTurn;
      session.activeTurn = null;
      if (turn) {
        turn.fail(
          "pi_spawn_failed",
          err.message || "Failed to start pi process",
        );
      }
    });

    child.on("exit", (code, signal) => {
      session.closed = true;
      this.sessions.delete(sessionId);
      const turn = session.activeTurn;
      session.activeTurn = null;
      if (turn && !turn.settled) {
        if (turn.abortRequested) {
          turn.finish({ aborted: true });
        } else {
          const detail = session.stderrTail.trim();
          const msg = detail
            ? `Pi exited (${code ?? signal}): ${detail.slice(-300)}`
            : `Pi exited unexpectedly (${code ?? signal})`;
          turn.fail("pi_exited", msg);
        }
      }
    });

    this.sessions.set(sessionId, session);
    return session;
  }

  handleStdoutLine(session, line) {
    const turn = session.activeTurn;
    if (!turn || turn.settled) return;

    const events = translatePiRpcLine(line);
    for (const ev of events) {
      if (ev.event === "delta") {
        const text = String(ev.data.text ?? "");
        if (turn.firstTokenAtMs === 0 && text.length > 0) {
          turn.firstTokenAtMs = Date.now();
        }
        turn.fullText += text;
        turn.deltaCount += 1;
        writeSse(turn.res, "delta", ev.data);
      } else if (ev.event === "thinking") {
        writeSse(turn.res, "thinking", ev.data);
      } else if (ev.event === "status") {
        writeSse(turn.res, "status", ev.data);
      } else if (ev.event === "tool_start") {
        writeSse(turn.res, "tool_start", ev.data);
      } else if (ev.event === "tool_end") {
        writeSse(turn.res, "tool_end", ev.data);
      } else if (ev.event === "error") {
        session.activeTurn = null;
        turn.fail(
          String(ev.data.code || "pi_error"),
          String(ev.data.message || "Pi error"),
        );
        return;
      } else if (ev.event === "agent_end") {
        session.activeTurn = null;
        turn.finish({ aborted: Boolean(ev.data.aborted) });
        return;
      }
    }
  }

  startTurn(session, { message, res }) {
    if (session.activeTurn && !session.activeTurn.settled) {
      return { busy: true };
    }
    const startedAtMs = Date.now();
    const turn = {
      res,
      startedAtMs,
      firstTokenAtMs: 0,
      fullText: "",
      deltaCount: 0,
      abortRequested: false,
      settled: false,
      finish: ({ aborted = false } = {}) => {
        if (turn.settled) return;
        turn.settled = true;
        const finishedAtMs = Date.now();
        const ttftMs =
          turn.firstTokenAtMs > 0
            ? Math.max(0, turn.firstTokenAtMs - startedAtMs)
            : 0;
        const decodeMs =
          turn.firstTokenAtMs > 0
            ? Math.max(1, finishedAtMs - turn.firstTokenAtMs)
            : 0;
        const tokensPerSec =
          turn.deltaCount > 0 && decodeMs > 0
            ? Number(((turn.deltaCount * 1000) / decodeMs).toFixed(2))
            : 0;
        writeSse(res, "done", {
          session_id: session.id,
          text: turn.fullText,
          aborted,
          metrics: {
            ttft_ms: ttftMs,
            total_ms: Math.max(0, finishedAtMs - startedAtMs),
            tokens_per_sec: tokensPerSec,
          },
        });
        if (!res.writableEnded) {
          res.end();
        }
      },
      fail: (code, msg) => {
        if (turn.settled) return;
        turn.settled = true;
        writeSse(res, "error", { code, message: msg });
        if (!res.writableEnded) {
          res.end();
        }
      },
    };
    session.activeTurn = turn;
    session.lastUsedAt = startedAtMs;

    writeSse(res, "status", { stage: "starting", session_id: session.id });

    const reqId = `req_${++this.reqSeq}`;
    const cmd = `${JSON.stringify({ id: reqId, type: "prompt", message })}\n`;
    try {
      session.child.stdin.write(cmd);
    } catch (err) {
      session.activeTurn = null;
      turn.fail(
        "pi_write_failed",
        err instanceof Error ? err.message : "Failed writing to pi stdin",
      );
    }
    return { busy: false, turn };
  }

  abortSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return false;
    const turn = session.activeTurn;
    if (turn) {
      turn.abortRequested = true;
    }
    const reqId = `abort_${++this.reqSeq}`;
    try {
      session.child.stdin.write(
        `${JSON.stringify({ id: reqId, type: "abort" })}\n`,
      );
    } catch {
      // Fall back to signaling the child below.
    }
    setTimeout(() => {
      if (
        session.activeTurn === turn &&
        turn &&
        !turn.settled &&
        !session.closed
      ) {
        try {
          session.child.kill("SIGINT");
        } catch {
          // Ignore if already exited.
        }
      }
    }, 1500).unref();
    return true;
  }

  closeSession(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    session.closed = true;
    if (session.activeTurn && !session.activeTurn.settled) {
      session.activeTurn.abortRequested = true;
      session.activeTurn.finish({ aborted: true });
    }
    session.activeTurn = null;
    try {
      session.child.stdin.end();
    } catch {
      // Ignore closed pipe.
    }
    try {
      session.child.kill("SIGTERM");
    } catch {
      // Ignore exited child.
    }
    return true;
  }

  closeAll() {
    for (const id of Array.from(this.sessions.keys())) {
      this.closeSession(id);
    }
  }
}

/**
 * Creates a loopback-only Android Pi Agent HTTP/SSE bridge server.
 */
export function createPiBridgeServer(options = {}) {
  const host = String(options.host ?? DEFAULT_HOST).trim() || DEFAULT_HOST;
  if (!isLoopbackHost(host)) {
    throw new Error(
      `Refusing to bind non-loopback host "${host}". Only 127.0.0.1, ::1, or localhost is permitted.`,
    );
  }
  const port = Number.isInteger(options.port) ? options.port : DEFAULT_PORT;
  const token =
    String(options.token ?? "").trim() ||
    crypto.randomBytes(24).toString("base64url");
  const workspaceRoot = path.resolve(
    String(options.cwd ?? process.cwd()).trim() || process.cwd(),
  );
  const sessionsDir = path.resolve(
    String(
      options.sessionsDir ??
        path.join(os.tmpdir(), "linger-android-pi-sessions"),
    ),
  );
  const piBin = String(options.piBin ?? "pi").trim() || "pi";
  const defaultModel = String(options.model ?? "").trim();
  const maxSessions = Math.max(
    1,
    Math.min(
      16,
      Number.isInteger(options.maxSessions)
        ? options.maxSessions
        : MAX_SESSIONS_DEFAULT,
    ),
  );
  const probePi = options.probePi ?? defaultProbePi;
  const spawnPi = options.spawnPi ?? defaultSpawnPi;

  const pool = new PiSessionPool({
    piBin,
    workspaceRoot,
    sessionsDir,
    defaultModel,
    maxSessions,
    spawnPi,
  });

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, {
        error: "forbidden",
        message: "Loopback connections only",
      });
      return;
    }

    const authHeader = String(req.headers.authorization ?? "");
    const providedToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : "";
    if (!timingSafeTokenEqual(providedToken, token)) {
      sendJson(res, 401, {
        error: "unauthorized",
        message: "Missing or invalid Bearer token",
      });
      return;
    }

    const url = new URL(req.url || "/", `http://${host}`);
    const pathname = url.pathname;
    const method = String(req.method || "GET").toUpperCase();

    try {
      if (method === "GET" && pathname === "/health") {
        const probe = probePi(piBin);
        sendJson(res, 200, {
          ok: true,
          service: "linger-android-pi-bridge",
          protocol: PROTOCOL_VERSION,
          pi_available: probe.available,
          pi_version: probe.version,
          cwd: workspaceRoot,
          active_sessions: pool.activeSessionIds(),
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/pi/chat") {
        const body = await readJsonBody(req);
        const sessionId = String(body.session_id || "default").trim();
        if (!SESSION_ID_RE.test(sessionId)) {
          sendJson(res, 400, {
            error: "invalid_session_id",
            message: "session_id must match [a-zA-Z0-9._-]{1,80}",
          });
          return;
        }
        const message = String(body.message ?? "").trim();
        if (!message) {
          sendJson(res, 400, {
            error: "empty_message",
            message: "message is required",
          });
          return;
        }
        const scopedCwd = resolveScopedCwd(workspaceRoot, body.cwd);
        const model = String(body.model ?? "").trim();
        const systemPrompt = String(body.system_prompt ?? "").trim();

        const session = pool.getOrCreateSession(sessionId, {
          cwd: scopedCwd,
          model,
          systemPrompt,
        });
        if (session.activeTurn && !session.activeTurn.settled) {
          sendJson(res, 409, {
            error: "session_busy",
            message: "Another generation is already running for this session",
          });
          return;
        }

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        const started = pool.startTurn(session, { message, res });
        if (started.busy) {
          writeSse(res, "error", {
            code: "session_busy",
            message: "Session is currently busy",
          });
          res.end();
          return;
        }

        req.on("close", () => {
          if (started.turn && !started.turn.settled) {
            pool.abortSession(sessionId);
          }
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/pi/abort") {
        const body = await readJsonBody(req);
        const sessionId = String(body.session_id || "").trim();
        if (!sessionId || !SESSION_ID_RE.test(sessionId)) {
          sendJson(res, 400, {
            error: "invalid_session_id",
            message: "Valid session_id is required",
          });
          return;
        }
        const aborted = pool.abortSession(sessionId);
        sendJson(res, 200, { ok: true, session_id: sessionId, aborted });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/v1/pi/sessions/")) {
        const sessionId = decodeURIComponent(
          pathname.slice("/v1/pi/sessions/".length),
        );
        if (!SESSION_ID_RE.test(sessionId)) {
          sendJson(res, 400, {
            error: "invalid_session_id",
            message: "Invalid session ID",
          });
          return;
        }
        const removed = pool.closeSession(sessionId);
        sendJson(res, 200, { ok: true, session_id: sessionId, removed });
        return;
      }

      sendJson(res, 404, {
        error: "not_found",
        message: `Unknown route ${method} ${pathname}`,
      });
    } catch (err) {
      const statusCode = Number(err?.statusCode) || 500;
      const code = String(err?.code || "internal_error");
      const message =
        err instanceof Error ? err.message : "Unexpected bridge error";
      if (!res.headersSent) {
        sendJson(res, statusCode, { error: code, message });
      } else if (!res.writableEnded) {
        writeSse(res, "error", { code, message });
        res.end();
      }
    }
  });

  return {
    server,
    token,
    host,
    port,
    workspaceRoot,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          const addr = server.address();
          const listeningPort =
            typeof addr === "object" && addr ? addr.port : port;
          resolve({
            host,
            port: listeningPort,
            url: `http://${host === "::1" ? "[::1]" : host}:${listeningPort}`,
            token,
            workspaceRoot,
          });
        });
      });
    },
    close() {
      pool.closeAll();
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export function parseCliArgs(argv) {
  const out = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    token: process.env.LINGER_PI_BRIDGE_TOKEN || "",
    cwd: process.env.LINGER_PI_BRIDGE_CWD || process.cwd(),
    piBin: process.env.LINGER_PI_BIN || "pi",
    model: process.env.LINGER_PI_MODEL || "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--host" && argv[i + 1]) {
      out.host = argv[++i];
    } else if (arg === "--port" && argv[i + 1]) {
      out.port = Number.parseInt(argv[++i], 10);
    } else if (arg === "--token" && argv[i + 1]) {
      out.token = argv[++i];
    } else if (arg === "--cwd" && argv[i + 1]) {
      out.cwd = argv[++i];
    } else if (arg === "--pi-bin" && argv[i + 1]) {
      out.piBin = argv[++i];
    } else if (arg === "--model" && argv[i + 1]) {
      out.model = argv[++i];
    }
  }
  return out;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      [
        "LingerX Android Phone Pi Agent Loopback Bridge",
        "",
        "Usage: node android-pi-bridge.mjs [options]",
        "  --port <port>     Loopback TCP port (default: 11438)",
        "  --host <host>     Loopback bind host (127.0.0.1 | ::1 | localhost)",
        "  --token <secret>  Bearer auth token (auto-generated if omitted)",
        "  --cwd <dir>       Allowed Pi workspace root (default: current dir)",
        "  --pi-bin <path>   Path to pi CLI binary (default: pi)",
        "  --model <id>      Optional default Pi model override",
        "",
      ].join("\n"),
    );
    process.exit(0);
  }

  const bridge = createPiBridgeServer(args);
  bridge
    .start()
    .then((info) => {
      process.stdout.write(
        [
          `LingerX Android Pi Bridge listening on ${info.url}`,
          `Workspace root: ${info.workspaceRoot}`,
          `Bearer token:   ${info.token}`,
          "Paste the URL and token into LingerX Android -> On-Device Models -> Advanced: Phone Pi Assistant.",
          "",
        ].join("\n"),
      );
      const shutdown = () => {
        bridge.close().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      process.stderr.write(
        `Failed to start LingerX Android Pi Bridge: ${err.message}\n`,
      );
      process.exit(1);
    });
}
