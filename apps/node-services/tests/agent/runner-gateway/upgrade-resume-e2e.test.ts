import { spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import {
  bootstrapAgentManager,
  type AgentManagerApplication,
} from "../../../src/agent/bootstrap/bootstrap-agent-manager.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import { createTeamHubRuntimeStateClient } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { createTeamHubAgentCliCredentialIssuer } from "../../../src/agent/runner-gateway/agent-cli-credential-issuer.js";
import { createComputerDaemonIdentityVerifier } from "../../../src/agent/runner-gateway/daemon-identity-verifier.js";
import { createTeamHubLocalComputerRegistry } from "../../../src/agent/runner-gateway/local-computer-registry.js";
import { TeamHubRunnerCredentialAuthority } from "../../../src/agent/runner-gateway/runner-credential-authority.js";
import { RunnerGateway } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  cleanupP0DaemonBuild,
  ensureP0DaemonBinaries,
} from "./p0-daemon-build.js";

const processTest =
  process.env.LINGER_GO_LOCAL_DAEMON_TEST === "1" ? it : it.skip;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  // Run cleanups in LIFO order: stop daemons before closing node-services,
  // TeamHub, and removing temporary directories.
  const pending = cleanups.splice(0).reverse();
  for (const cleanup of pending) {
    await cleanup().catch(() => undefined);
  }
});

afterAll(async () => {
  await cleanupP0DaemonBuild();
});

const SERVICE_TOKEN = "upgrade-e2e-teamhub-service-token";
const INBOUND_SERVICE_TOKEN = "upgrade-e2e-node-services-inbound-token";
const RUNNER_SIGNING_KEY = "upgrade-e2e-runner-credential-signing-key-32bytes";
const CONTENT_SIGNING_KEY = "upgrade-e2e-context-content-signing-key-32bytes";

type SupportedRuntime = "antigravity" | "codex";

interface CommittedRoomMessage {
  readonly messageId: string;
  readonly roomId: string;
  readonly inboxId: string;
  readonly agentId: string;
  readonly runId?: string;
  readonly text: string;
  readonly continuing: boolean;
  readonly createdAtMs: number;
}

interface FakeRuntimeRecord {
  readonly runtime: SupportedRuntime;
  readonly method: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly memoryContent?: string;
  readonly legacyContent?: string;
  readonly promptText?: string;
}

interface SeededLegacyContextRow {
  readonly tenantId: string;
  readonly runnerId: string;
  readonly agentId: string;
  readonly workspaceGrantId: string;
  readonly executionContextKey: string;
  readonly runtimeInstanceId: string;
  readonly memoryBody: string;
  readonly legacyFileBody: string;
  readonly instanceId?: string;
  readonly workspacePath?: string;
}

interface TeamHubAgentConfigInput {
  readonly agentId: string;
  readonly agentName: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly runtimeType: SupportedRuntime;
  readonly model: string;
  readonly workspaceGrantId: string;
  readonly memoryBody: string;
}

interface DurableRunRecord {
  readonly run_id: string;
  readonly context_key: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  attempt_count: number;
  readonly initial_input_ids: string[];
  readonly steer_input_ids: string[];
  readonly input_ids: string[];
  cancellation_requested?: boolean;
  claim_id?: string;
  epoch?: string;
  startedAtMs: number;
  terminal?: Record<string, unknown>;
}

interface DurableContextRecord {
  readonly context_key: string;
  readonly ref: {
    readonly kind: "meta";
    readonly agent_id: string;
    readonly room_id: string;
  };
  readonly room_kind: "direct" | "collaboration";
  readonly tenant_id: string;
  readonly agent_actor_id: string;
  target_residency: "active" | "suspended";
  state_revision: string;
  next_input_sequence: string;
}

interface DurableContextState {
  readonly inputs: Map<string, Record<string, unknown>>;
  readonly runs: Map<string, DurableRunRecord>;
  session: Record<string, unknown> | null;
  recentlyUsed: boolean;
}

const incrementBigInt = (value: string): string =>
  (BigInt(value) + 1n).toString();

const makeWritableTree = async (root: string): Promise<void> => {
  const walk = async (current: string): Promise<void> => {
    await chmod(current, 0o700).catch(() => undefined);
    const entries = await readdir(current, { withFileTypes: true }).catch(
      () => [],
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const child = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
      } else if (entry.isFile()) {
        await chmod(child, 0o600).catch(() => undefined);
      }
    }
  };
  await walk(root);
};

const allocateLoopbackPort = async (): Promise<number> => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
};

const signRunnerToken = (params: {
  readonly computerId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly credentialGeneration?: number;
}): string => {
  const now = Math.floor(Date.now() / 1_000);
  const payload = Buffer.from(
    JSON.stringify({
      credential_generation: params.credentialGeneration ?? 0,
      exp: now + 3_600,
      iat: now - 5,
      runner_id: params.computerId,
      tenant_owners: [
        {
          owner_actor_id: params.ownerActorId,
          tenant_id: params.tenantId,
        },
      ],
      v: 1,
    }),
    "utf8",
  ).toString("base64url");
  const sig = createHmac("sha256", Buffer.from(RUNNER_SIGNING_KEY, "utf8"))
    .update(`sr1.${payload}`)
    .digest("base64url");
  return `sr1.${payload}.${sig}`;
};

const legacyContextWorkspacePath = (
  viewsRoot: string,
  executionContextKey: string,
): string => {
  const digest = createHash("sha256")
    .update(executionContextKey)
    .digest("hex")
    .slice(0, 32);
  return path.join(viewsRoot, digest, "workspace");
};

const canonicalPath = async (target: string): Promise<string> => {
  const cleaned = path.resolve(target);
  try {
    return path.resolve(await realpath(cleaned));
  } catch {
    return cleaned;
  }
};

/**
 * Seeds an authentic pre-v0.12.0 SQLite `context-views.sqlite` database
 * (either the v0.11.0 schema without an `instance_id` column, or the
 * intermediate v0.12.0 schema with empty or foreign `instance_id` rows) along
 * with real on-disk workspace files and historical runtime homes.
 */
const seedLegacyContextViewsDb = async (options: {
  readonly stateDir: string;
  readonly intermediateV0120Schema: boolean;
  readonly rows: readonly SeededLegacyContextRow[];
}): Promise<void> => {
  const viewsRoot = path.join(options.stateDir, "context-views");
  const dbPath = path.join(options.stateDir, "context-views.sqlite");
  await mkdir(viewsRoot, { recursive: true, mode: 0o700 });
  await mkdir(path.join(options.stateDir, "runtime-homes", "legacy-v0110"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    path.join(
      options.stateDir,
      "runtime-homes",
      "legacy-v0110",
      "legacy-marker.txt",
    ),
    "pre-v0.12.0-runtime-home\n",
    { mode: 0o600 },
  );

  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA journal_mode = WAL;`);
    db.exec(`CREATE TABLE context_views_v3 (
      execution_context_key TEXT PRIMARY KEY,
      view_json TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      ready INTEGER NOT NULL CHECK (ready IN (0,1)),
      pending_projection_json TEXT
    ) STRICT;`);
    db.exec(`CREATE TABLE shared_task_scopes (
      execution_context_key TEXT PRIMARY KEY,
      scope_json TEXT NOT NULL
    ) STRICT;`);
    db.exec(`CREATE TABLE shared_task_links (
      execution_context_key TEXT NOT NULL,
      task_id TEXT NOT NULL,
      link_path TEXT NOT NULL,
      target_path TEXT NOT NULL,
      PRIMARY KEY (execution_context_key, task_id)
    ) STRICT;`);
    if (options.intermediateV0120Schema) {
      db.exec(
        `ALTER TABLE context_views_v3 ADD COLUMN instance_id TEXT NOT NULL DEFAULT '';`,
      );
      db.exec(`CREATE TABLE assistant_visible_workspaces (
        execution_context_key TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        visible_workspace_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'bound' CHECK (status IN ('pending', 'bound')),
        created_at_ms INTEGER NOT NULL
      ) STRICT;`);
    }

    for (const row of options.rows) {
      const wsPath =
        row.workspacePath ??
        legacyContextWorkspacePath(viewsRoot, row.executionContextKey);
      await mkdir(path.join(wsPath, "memory"), {
        recursive: true,
        mode: 0o700,
      });
      await mkdir(path.join(wsPath, "playground"), {
        recursive: true,
        mode: 0o700,
      });
      const memDigest = createHash("sha256")
        .update(row.memoryBody, "utf8")
        .digest("hex");
      await writeFile(
        path.join(wsPath, "memory", "MEMORY.md"),
        row.memoryBody,
        {
          mode: 0o400,
        },
      );
      await writeFile(
        path.join(wsPath, "playground", "legacy-note.txt"),
        row.legacyFileBody,
        { mode: 0o600 },
      );

      const viewDigest = createHash("sha256")
        .update(`legacy-v0110:${row.executionContextKey}:${memDigest}`)
        .digest("hex");
      const viewJson = JSON.stringify({
        tenant_id: row.tenantId,
        runner_id: row.runnerId,
        agent_id: row.agentId,
        workspace_grant_id: row.workspaceGrantId,
        execution_context_key: row.executionContextKey,
        runtime_instance_id: row.runtimeInstanceId,
        view_digest: viewDigest,
        mappings: [
          {
            kind: "memory",
            target_path: "memory",
            access: "read_only",
            files: [
              {
                relative_path: "MEMORY.md",
                media_type: "text/markdown",
                size_bytes: Buffer.byteLength(row.memoryBody, "utf8"),
                sha256: memDigest,
              },
            ],
          },
        ],
      });

      if (options.intermediateV0120Schema) {
        db.prepare(
          `INSERT INTO context_views_v3(
            execution_context_key, view_json, workspace_path, ready, pending_projection_json, instance_id
          ) VALUES (?, ?, ?, 1, NULL, ?)`,
        ).run(row.executionContextKey, viewJson, wsPath, row.instanceId ?? "");
      } else {
        db.prepare(
          `INSERT INTO context_views_v3(
            execution_context_key, view_json, workspace_path, ready, pending_projection_json
          ) VALUES (?, ?, ?, 1, NULL)`,
        ).run(row.executionContextKey, viewJson, wsPath);
      }
    }
  } finally {
    db.close();
  }
};

const readContextViewDbRow = (
  stateDir: string,
  executionContextKey: string,
): {
  readonly instanceId: string;
  readonly workspacePath: string;
  readonly visibleWorkspacePath: string;
} | null => {
  const dbPath = path.join(stateDir, "context-views.sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT cv.instance_id, cv.workspace_path,
          COALESCE(CASE WHEN av.status = 'bound' THEN av.visible_workspace_path ELSE '' END, '') AS visible_workspace_path
        FROM context_views_v3 cv
        LEFT JOIN assistant_visible_workspaces av ON av.execution_context_key = cv.execution_context_key
        WHERE cv.execution_context_key = ?`,
      )
      .get(executionContextKey) as
      | {
          instance_id: string;
          workspace_path: string;
          visible_workspace_path: string;
        }
      | undefined;
    if (!row) return null;
    return {
      instanceId: row.instance_id,
      workspacePath: row.workspace_path,
      visibleWorkspacePath: row.visible_workspace_path,
    };
  } finally {
    db.close();
  }
};

const readWorkspaceRuntimeRecords = async (
  workspaceDir: string,
): Promise<FakeRuntimeRecord[]> => {
  const recordFile = path.join(
    workspaceDir,
    "playground",
    "e2e-runtime-records.jsonl",
  );
  let raw: string;
  try {
    raw = await readFile(recordFile, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeRuntimeRecord);
};

const parseMultipartMetadata = (
  rawBody: string,
  contentType: string,
): Record<string, unknown> => {
  const boundaryMatch = /boundary=([^;\s]+)/i.exec(contentType);
  if (!boundaryMatch?.[1]) {
    throw new Error(`Missing multipart boundary in ${contentType}`);
  }
  const boundary = boundaryMatch[1].replace(/^"|"$/g, "");
  for (const part of rawBody.split(`--${boundary}`)) {
    if (!part.includes('name="metadata"')) continue;
    const sepIndex = part.indexOf("\r\n\r\n");
    if (sepIndex < 0) continue;
    const payload = part.slice(sepIndex + 4).replace(/\r\n$/, "");
    return JSON.parse(payload) as Record<string, unknown>;
  }
  throw new Error("Multipart body did not contain a metadata part");
};

const extractReplyText = (metadata: Record<string, unknown>): string => {
  const segments = Array.isArray(metadata.segments) ? metadata.segments : [];
  return segments
    .map((segment) =>
      segment &&
      typeof segment === "object" &&
      "content" in segment &&
      typeof segment.content === "string"
        ? segment.content
        : "",
    )
    .join("");
};

/**
 * Shared Python PTY runner embedded into the fake Antigravity and Codex CLIs.
 * Runs the real `teamhub message send` binary inside a real POSIX PTY so
 * macOS Seatbelt / Linux sandbox rules and real TeamHub CLI delivery are
 * exercised on every resumed turn.
 *
 * NOTE: Keep free of single quotes so `JSON.stringify()` embeds cleanly inside
 * the `exec node -e '...'` shell wrapper below.
 */
const PTY_TEAMHUB_SEND_PY_RUNNER = [
  "import errno, os, pty, select, subprocess, sys, time",
  "m, s = pty.openpty()",
  "p = None",
  "chunks = []",
  "read_err = None",
  "rc = None",
  "deadline = time.monotonic() + 15.0",
  "def drain_nonblocking():",
  "    while True:",
  "        try:",
  "            d = os.read(m, 4096)",
  "        except BlockingIOError:",
  "            return None, False",
  "        except OSError as exc:",
  "            if exc.errno == errno.EIO:",
  "                return None, True",
  '            return f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}", True',
  "        if not d:",
  "            return None, True",
  "        chunks.append(d)",
  "try:",
  "    os.set_blocking(m, False)",
  '    p = subprocess.Popen(["teamhub", "message", "send", "--content", sys.argv[1]], stdin=s, stdout=s, stderr=s, close_fds=True)',
  "    eof_seen = False",
  "    while True:",
  "        exited = p.poll() is not None",
  "        read_err, eof_seen = drain_nonblocking()",
  "        if read_err is not None or eof_seen or exited:",
  "            break",
  "        remaining = deadline - time.monotonic()",
  "        if remaining <= 0:",
  '            read_err = "timed out waiting for PTY child output"',
  "            break",
  "        select.select([m], [], [], min(0.02, remaining))",
  "    if read_err is None:",
  "        fd, s = s, None",
  "        os.close(fd)",
  "        while not eof_seen:",
  "            read_err, eof_seen = drain_nonblocking()",
  "            if read_err is not None or eof_seen:",
  "                break",
  "            remaining = deadline - time.monotonic()",
  "            if remaining <= 0:",
  '                read_err = "timed out waiting for PTY EOF after slave close"',
  "                break",
  "            select.select([m], [], [], min(0.05, remaining))",
  "    if read_err is not None and p.poll() is None:",
  "        p.kill()",
  "        try:",
  "            rc = p.wait(timeout=2)",
  "        except subprocess.TimeoutExpired:",
  "            rc = -1",
  "    else:",
  "        try:",
  "            rc = p.wait(timeout=max(0.1, deadline - time.monotonic()))",
  "        except subprocess.TimeoutExpired:",
  '            read_err = "timed out waiting for PTY child exit"',
  "            p.kill()",
  "            try:",
  "                rc = p.wait(timeout=2)",
  "            except subprocess.TimeoutExpired:",
  "                rc = -1",
  "finally:",
  "    if p is not None and p.poll() is None:",
  "        try:",
  "            p.kill()",
  "            p.wait(timeout=2)",
  "        except (OSError, subprocess.TimeoutExpired):",
  "            pass",
  "    if s is not None:",
  "        fd, s = s, None",
  "        try:",
  "            os.close(fd)",
  "        except OSError:",
  "            pass",
  "    if m is not None:",
  "        fd, m = m, None",
  "        try:",
  "            os.close(fd)",
  "        except OSError:",
  "            pass",
  'sys.stdout.buffer.write(b"".join(chunks))',
  "if read_err is not None:",
  "    print(read_err, file=sys.stderr)",
  "    sys.exit(1 if rc in (None, 0) else rc)",
  "sys.exit(rc)",
].join("\n");

/**
 * Executable Node script simulating the real Antigravity ACP CLI protocol.
 * Records every ACP lifecycle call (`session/resume`, `session/load`,
 * `session/new`, `session/prompt`), verifies `memory/MEMORY.md` and
 * `playground/legacy-note.txt` inside its real cwd, writes a turn marker into
 * `playground/`, and delivers its reply via real `teamhub message send` inside
 * a PTY.
 *
 * When `probeGateFile` is set, `--version` / `initialize` waits until that file
 * exists before replying (modeling delayed startup backfill in Scenario 4).
 */
const fakeAntigravityExecutable = (options: {
  readonly nodeBin: string;
  readonly probeGateFile?: string;
}): string => `#!/bin/sh
exec ${JSON.stringify(options.nodeBin)} -e '
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
const probeGateFile = ${JSON.stringify(options.probeGateFile ?? "")};
const waitForProbeGate = () => {
  if (!probeGateFile) return;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (fs.existsSync(probeGateFile)) return;
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, 50);
  }
};

if (args[0] === "--version") {
  process.stdout.write("1.6.2\\n");
  process.exit(0);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const readTrimmed = (p) => {
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};
const appendRecord = (cwd, rec) => {
  if (!cwd) return;
  const pgDir = path.join(cwd, "playground");
  try {
    fs.mkdirSync(pgDir, { recursive: true });
    fs.appendFileSync(path.join(pgDir, "e2e-runtime-records.jsonl"), JSON.stringify(rec) + "\\n", { mode: 0o600 });
  } catch {
    // Discovery probes run outside a context workspace.
  }
};
const extractPromptText = (prompt) => {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return JSON.stringify(prompt || "");
  return prompt.map((item) => (item && typeof item.text === "string" ? item.text : "")).join("\\n");
};
const sessionResult = (sid) => ({
  sessionId: sid,
  models: {
    availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }],
    currentModelId: "gemini-4-neon",
  },
  configOptions: [
    {
      id: "model",
      category: "model",
      currentValue: "gemini-4-neon",
      options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
    },
  ],
});

let seq = 0;
let turnCount = 0;
let activeCwd = process.cwd();
let activeSessionId = "agy-fresh-0";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    waitForProbeGate();
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP E2E", version: "1.6.2" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {}, load: {}, close: {} },
        },
        authMethods: [{ id: "gemini-api-key", name: "API Key" }],
      },
    });
    return;
  }
  if (req.method === "authenticate") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "session/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { sessions: [] } });
    return;
  }
  if (req.method === "session/new") {
    seq += 1;
    activeSessionId = "agy-new-" + seq;
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    appendRecord(activeCwd, {
      runtime: "antigravity",
      method: "session/new",
      sessionId: activeSessionId,
      cwd: activeCwd,
      memoryContent: readTrimmed(path.join(activeCwd, "memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
    });
    send({ jsonrpc: "2.0", id: req.id, result: sessionResult(activeSessionId) });
    return;
  }
  if (req.method === "session/resume" || req.method === "session/load") {
    activeSessionId = (req.params && req.params.sessionId) || activeSessionId;
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    appendRecord(activeCwd, {
      runtime: "antigravity",
      method: req.method,
      sessionId: activeSessionId,
      cwd: activeCwd,
      memoryContent: readTrimmed(path.join(activeCwd, "memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
    });
    send({ jsonrpc: "2.0", id: req.id, result: sessionResult(activeSessionId) });
    return;
  }
  if (req.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions: sessionResult(activeSessionId).configOptions } });
    return;
  }
  if (req.method === "session/cancel") {
    if (req.id !== undefined) send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "session/prompt") {
    turnCount += 1;
    const sid = (req.params && req.params.sessionId) || activeSessionId;
    const promptText = extractPromptText(req.params && req.params.prompt);
    const markerMatch = /TURN_TOKEN=([A-Za-z0-9_-]+)/.exec(promptText);
    const token = markerMatch ? markerMatch[1] : ("turn-" + turnCount);
    const legacy = readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt"));
    const memory = readTrimmed(path.join(activeCwd, "memory", "MEMORY.md"));
    try {
      fs.mkdirSync(path.join(activeCwd, "playground"), { recursive: true });
      fs.writeFileSync(
        path.join(activeCwd, "playground", "agy-turn-" + token + ".txt"),
        "session=" + sid + " token=" + token + "\\n",
        { mode: 0o600 },
      );
    } catch {
      // Best-effort marker in playground.
    }
    appendRecord(activeCwd, {
      runtime: "antigravity",
      method: "session/prompt",
      sessionId: sid,
      cwd: activeCwd,
      memoryContent: memory,
      legacyContent: legacy,
      promptText,
    });
    const replyText = "agy-ok session=" + sid + " token=" + token + (legacy ? " legacy=" + legacy : "");
    const pyRunner = ${JSON.stringify(PTY_TEAMHUB_SEND_PY_RUNNER)};
    const run = spawnSync("python3", ["-c", pyRunner, replyText], { encoding: "utf8", timeout: 20000 });
    const exitCode = run.error ? 1 : (run.status ?? 1);
    const callId = "agy-send-" + turnCount;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: callId,
          name: "run_command",
          kind: "execute",
          status: "pending",
          rawInput: { CommandLine: "teamhub message send --content " + JSON.stringify(replyText) },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: exitCode === 0 ? "completed" : "failed",
          rawOutput: { exit_code: exitCode, error: exitCode === 0 ? "" : (run.stderr || String(run.error || "pty failed")) },
          content: [{ type: "content", content: { type: "text", text: (run.stdout || "") + (run.stderr || "") } }],
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Delivered " + token },
        },
      },
    });
    send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
  }
});
' -- "$@"
`;

/**
 * Executable Node script simulating the real Codex app-server CLI protocol.
 * Records every JSON-RPC lifecycle call (`thread/resume`, `thread/start`,
 * `turn/start`), verifies `memory/MEMORY.md` and `playground/legacy-note.txt`,
 * writes a turn marker into `playground/`, and delivers its reply via real
 * `teamhub message send` inside a PTY.
 */
const fakeCodexExecutable = (nodeBin: string): string => `#!/bin/sh
exec ${JSON.stringify(nodeBin)} -e '
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.179.0\\n");
  process.exit(0);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const readTrimmed = (p) => {
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};
const appendRecord = (cwd, rec) => {
  if (!cwd) return;
  const pgDir = path.join(cwd, "playground");
  try {
    fs.mkdirSync(pgDir, { recursive: true });
    fs.appendFileSync(path.join(pgDir, "e2e-runtime-records.jsonl"), JSON.stringify(rec) + "\\n", { mode: 0o600 });
  } catch {
    // Discovery probes run outside a context workspace.
  }
};
const extractInputText = (input) => {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return JSON.stringify(input || "");
  return input.map((item) => (item && typeof item.text === "string" ? item.text : "")).join("\\n");
};

let seq = 0;
let turnCount = 0;
let activeCwd = process.cwd();
let activeThreadId = "codex-fresh-0";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { userAgent: "codex-e2e" } });
    return;
  }
  if (req.method === "config/read") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { config: { features: { memories: false, memory_tool: false } } },
    });
    return;
  }
  if (req.method === "model/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        data: [
          {
            id: "codex-default",
            model: "codex-default",
            displayName: "Codex default",
            isDefault: true,
          },
        ],
      },
    });
    return;
  }
  if (req.method === "account/read") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { account: { type: "apiKey" }, requiresOpenaiAuth: false },
    });
    return;
  }
  if (req.method === "thread/start") {
    seq += 1;
    activeThreadId = "codex-new-" + seq;
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    appendRecord(activeCwd, {
      runtime: "codex",
      method: "thread/start",
      sessionId: activeThreadId,
      cwd: activeCwd,
      memoryContent: readTrimmed(path.join(activeCwd, "memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
    });
    send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: activeThreadId } } });
    return;
  }
  if (req.method === "thread/resume") {
    activeThreadId = (req.params && req.params.threadId) || activeThreadId;
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    appendRecord(activeCwd, {
      runtime: "codex",
      method: "thread/resume",
      sessionId: activeThreadId,
      cwd: activeCwd,
      memoryContent: readTrimmed(path.join(activeCwd, "memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
    });
    send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: activeThreadId } } });
    return;
  }
  if (req.method === "thread/name/set" || req.method === "thread/unsubscribe") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "thread/backgroundTerminals/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { terminals: [] } });
    return;
  }
  if (req.method === "turn/start") {
    turnCount += 1;
    const threadId = (req.params && req.params.threadId) || activeThreadId;
    const turnId = "turn-codex-" + turnCount;
    const promptText = extractInputText(req.params && req.params.input);
    const markerMatch = /TURN_TOKEN=([A-Za-z0-9_-]+)/.exec(promptText);
    const token = markerMatch ? markerMatch[1] : ("turn-" + turnCount);
    const legacy = readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt"));
    const memory = readTrimmed(path.join(activeCwd, "memory", "MEMORY.md"));
    try {
      fs.mkdirSync(path.join(activeCwd, "playground"), { recursive: true });
      fs.writeFileSync(
        path.join(activeCwd, "playground", "codex-turn-" + token + ".txt"),
        "thread=" + threadId + " token=" + token + "\\n",
        { mode: 0o600 },
      );
    } catch {
      // Best-effort marker in playground.
    }
    appendRecord(activeCwd, {
      runtime: "codex",
      method: "turn/start",
      sessionId: threadId,
      cwd: activeCwd,
      memoryContent: memory,
      legacyContent: legacy,
      promptText,
    });
    const replyText = "codex-ok thread=" + threadId + " token=" + token + (legacy ? " legacy=" + legacy : "");
    send({ jsonrpc: "2.0", id: req.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } });
    const cmdLine = "teamhub message send --content " + JSON.stringify(replyText);
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId, turnId, item: { type: "commandExecution", id: "cmd-codex-" + turnCount, command: cmdLine } },
    });
    const pyRunner = ${JSON.stringify(PTY_TEAMHUB_SEND_PY_RUNNER)};
    const run = spawnSync("python3", ["-c", pyRunner, replyText], { encoding: "utf8", timeout: 20000 });
    const exitCode = run.error ? 1 : (run.status ?? 1);
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          type: "commandExecution",
          id: "cmd-codex-" + turnCount,
          command: cmdLine,
          status: exitCode === 0 ? "completed" : "failed",
          exitCode,
          aggregatedOutput: (run.stdout || "") + (run.stderr || ""),
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: { type: "agentMessage", id: "msg-codex-" + turnCount, text: "Delivered " + token, phase: "final_answer" },
      },
    });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  }
});
' -- "$@"
`;

const readRequestBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
};

const writeJson = (
  response: ServerResponse,
  status: number,
  body: unknown,
): void => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

/**
 * Durable HTTP TeamHub Runtime State + Room Messaging + Agent Credential server
 * that survives full `node-services` and `linger-computer-daemon` restarts.
 */
const startDurableTeamHubServer = async (options: {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
}) => {
  let currentEpoch: string | null = null;
  let runSeq = 0;
  let messageSeq = 0;
  let receiptOrder = 0;

  const wakeClients = new Set<ServerResponse>();
  const computers = new Map<string, Record<string, unknown>>();
  const configs = new Map<string, Record<string, unknown>>();
  const agentMemories = new Map<
    string,
    { revision: number; memory: string; summary: string }
  >();
  const contexts = new Map<string, DurableContextRecord>();
  const contextStates = new Map<string, DurableContextState>();
  const daemonIdentities = new Map<string, Record<string, unknown>>();
  const runtimeRegistrations = new Map<string, Record<string, unknown>>();
  const runtimeAssignments = new Map<string, Record<string, unknown>>();
  const reconciliations = new Map<string, Record<string, unknown>>();
  const receipts: Array<{
    readonly kind: string;
    readonly receipt: Record<string, unknown>;
    readonly recorded_order: number;
  }> = [];
  const runOperations = new Map<string, Record<string, unknown>>();
  const committedMessages: CommittedRoomMessage[] = [];
  const runTokenOwners = new Map<
    string,
    { readonly agentId: string; readonly runId?: string }
  >();

  computers.set(options.computerId, {
    computer_id: options.computerId,
    display_name: "Upgrade Resume E2E Computer",
    owner: {
      tenant_id: options.tenantId,
      owner_actor_id: options.ownerActorId,
    },
    status: "offline",
    credential_generation: "0",
    runtimes: [],
    runtime_diagnostics: [],
    workspace_grants: [],
  });

  const emitWake = (event: string, data: unknown): void => {
    for (const client of wakeClients) {
      client.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  const ensureContextState = (key: string): DurableContextState => {
    let state = contextStates.get(key);
    if (!state) {
      state = {
        inputs: new Map(),
        runs: new Map(),
        session: null,
        recentlyUsed: false,
      };
      contextStates.set(key, state);
    }
    return state;
  };

  const ensureRegistration = (params: {
    readonly computerId: string;
    readonly daemonId: string;
    readonly tenantId: string;
    readonly ownerActorId: string;
    readonly providerType: string;
    readonly seenAt: string;
  }) => {
    const key = [
      params.daemonId,
      params.tenantId,
      params.ownerActorId,
      params.providerType,
    ].join("\0");
    const existing = runtimeRegistrations.get(key);
    const registration = {
      registration_id:
        (existing?.registration_id as string | undefined) ??
        `reg-${createHash("sha256").update(key).digest("hex").slice(0, 20)}`,
      computer_id: params.computerId,
      daemon_id: params.daemonId,
      tenant_id: params.tenantId,
      owner_actor_id: params.ownerActorId,
      provider_type: params.providerType,
      status: "online",
      observed_revision: (existing?.observed_revision as string) ?? "1",
      capabilities: existing?.capabilities ?? [],
      runtime_diagnostics: existing?.runtime_diagnostics ?? {},
      last_seen_at: params.seenAt,
    };
    runtimeRegistrations.set(key, registration);
    return registration;
  };

  const registerAgent = (input: TeamHubAgentConfigInput): void => {
    const canonical = {
      agent_id: input.agentId,
      actor_id: `actor-${input.agentId}`,
      tenant_id: input.tenantId,
      configuration_revision: "1",
      runtime_configuration_revision: "1",
      agent: {
        name: input.agentName,
        instructions:
          "Resume the existing conversation and deliver every reply via teamhub message send.",
      },
      runtime: {
        type: "local",
        model: input.model,
        placement: {
          tenant_id: input.tenantId,
          owner_actor_id: input.ownerActorId,
          computer_id: input.computerId,
          runtime_type: input.runtimeType,
          workspace_grant_id: input.workspaceGrantId,
          assignment_revision: "1",
        },
      },
      resources: {
        skills: [],
        mcp_servers: [],
      },
    };
    configs.set(input.agentId, {
      ...canonical,
      permission_review: false,
      content_hash: createHash("sha256")
        .update(JSON.stringify(canonical))
        .digest("hex"),
    });
    agentMemories.set(input.agentId, {
      revision: 1,
      memory: input.memoryBody,
      summary: input.memoryBody.trim(),
    });
  };

  const updateAgentMemory = (agentId: string, nextMemory: string): void => {
    const prev = agentMemories.get(agentId);
    agentMemories.set(agentId, {
      revision: (prev?.revision ?? 0) + 1,
      memory: nextMemory,
      summary: nextMemory.trim(),
    });
  };

  const seedPersistedRoomContext = (params: {
    readonly agentId: string;
    readonly roomId: string;
    readonly sessionId?: string;
    readonly historicalMessage?: string;
    readonly markRecentlyUsed?: boolean;
  }): string => {
    const config = configs.get(params.agentId);
    if (!config) {
      throw new Error(`Agent ${params.agentId} is not registered`);
    }
    const ref: ExecutionContextRef = {
      kind: "meta",
      agentId: params.agentId,
      roomId: params.roomId,
    };
    const key = encodeExecutionContextRef(ref);
    contexts.set(key, {
      context_key: key,
      ref: {
        kind: "meta",
        agent_id: params.agentId,
        room_id: params.roomId,
      },
      room_kind: "direct",
      tenant_id: config.tenant_id as string,
      agent_actor_id: config.actor_id as string,
      target_residency: "active",
      state_revision: "1",
      next_input_sequence: "1",
    });
    const state = ensureContextState(key);
    state.recentlyUsed = params.markRecentlyUsed ?? true;
    if (params.sessionId) {
      state.session = {
        schema_version: "2",
        provider_kind: "local",
        configuration_revision: "1",
        thread_id: params.sessionId,
        revision: "1",
        updated_at: new Date().toISOString(),
        session: {
          nativeSession: { threadId: params.sessionId },
          executionResources: {
            version: 1,
            effectiveSha256: createHash("sha256")
              .update("empty-skills")
              .digest("hex"),
            skills: [],
          },
        },
      };
    }
    if (params.historicalMessage) {
      messageSeq += 1;
      committedMessages.push({
        messageId: `msg-legacy-${messageSeq}`,
        roomId: params.roomId,
        inboxId: `room:${params.roomId}`,
        agentId: params.agentId,
        text: params.historicalMessage,
        continuing: false,
        createdAtMs: Date.now() - 60_000,
      });
    }
    return key;
  };

  /**
   * Simulates a human posting a mention message in a Room: persists the inbox
   * input + queued run in TeamHub and emits a real `run.queued` SSE wake event.
   */
  const enqueueRoomHumanMessage = (params: {
    readonly agentId: string;
    readonly roomId: string;
    readonly text: string;
    readonly messageId?: string;
  }): { readonly contextKey: string; readonly runId: string } => {
    const config = configs.get(params.agentId);
    if (!config) throw new Error(`Unknown agent ${params.agentId}`);
    const ref: ExecutionContextRef = {
      kind: "meta",
      agentId: params.agentId,
      roomId: params.roomId,
    };
    const key = encodeExecutionContextRef(ref);
    let context = contexts.get(key);
    if (!context) {
      context = {
        context_key: key,
        ref: {
          kind: "meta",
          agent_id: params.agentId,
          room_id: params.roomId,
        },
        room_kind: "direct",
        tenant_id: config.tenant_id as string,
        agent_actor_id: config.actor_id as string,
        target_residency: "active",
        state_revision: "1",
        next_input_sequence: "0",
      };
      contexts.set(key, context);
    }
    const state = ensureContextState(key);
    state.recentlyUsed = true;
    context.next_input_sequence = incrementBigInt(context.next_input_sequence);
    const msgId = params.messageId ?? `human-msg-${randomUUID()}`;
    const inputId = `inbox-input-${context.next_input_sequence}-${msgId}`;
    const inboxId = `room:${params.roomId}`;
    const agentObj = config.agent as { name: string };
    const input: Record<string, unknown> = {
      input_id: inputId,
      sequence: context.next_input_sequence,
      status: "handled",
      source_kind: "inbox",
      source_message_id: msgId,
      source_inbox_id: inboxId,
      selection_result: {
        selected: "trusted_inbox_notification",
        effective: "enqueue",
      },
      payload: {
        messageId: inputId,
        rawMessage: params.text,
        segments: [{ type: "text", content: params.text }],
        sourceInboxIds: [inboxId],
        invocationMessageIds: [msgId],
        notificationRender: {
          agentName: agentObj.name,
          triggeredAt: new Date().toISOString(),
        },
        acceptedNotification: {
          inboxId,
          cursorEncoding: "room_event_v1",
          after: String(BigInt(context.next_input_sequence) - 1n),
          through: context.next_input_sequence,
          targeted: true,
          messages: [
            {
              id: msgId,
              body: params.text,
              author: "Owner Human",
              authorActorId: options.ownerActorId,
              authorType: "user",
              mentioned: true,
              messageKind: "conversation",
            },
          ],
        },
      },
    };
    state.inputs.set(inputId, input);
    const runId = `local-run-${++runSeq}`;
    const run: DurableRunRecord = {
      run_id: runId,
      context_key: key,
      status: "queued",
      attempt_count: 0,
      initial_input_ids: [inputId],
      steer_input_ids: [],
      input_ids: [inputId],
      startedAtMs: Date.now(),
    };
    input.local_run_id = runId;
    state.runs.set(runId, run);
    context.state_revision = incrementBigInt(context.state_revision);
    emitWake("run.queued", { context_key: key });
    return { contextKey: key, runId };
  };

  const getRun = (
    contextKey: string,
    runId: string,
  ): DurableRunRecord | undefined =>
    contextStates.get(contextKey)?.runs.get(runId);

  const getSession = (contextKey: string): Record<string, unknown> | null =>
    contextStates.get(contextKey)?.session ?? null;

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");

      if (
        request.method === "GET" &&
        (url.pathname === "/healthz" || url.pathname === "/health")
      ) {
        writeJson(response, 200, { status: "ok" });
        return;
      }

      // Agent CLI credential + run token endpoints.
      const credMatch =
        /^\/internal\/agents\/([^/]+)\/access-credentials$/.exec(url.pathname);
      if (request.method === "POST" && credMatch?.[1]) {
        const agentId = decodeURIComponent(credMatch[1]);
        const accessToken = `th_agent_${randomBytes(32).toString("base64url")}`;
        runTokenOwners.set(accessToken, { agentId });
        writeJson(response, 201, {
          credential_id: `cred_${agentId}_${randomUUID().slice(0, 8)}`,
          agent_id: agentId,
          tenant_id: options.tenantId,
          access_token: accessToken,
          expires_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
        });
        return;
      }

      const runTokenIssueMatch =
        /^\/internal\/agents\/([^/]+)\/run-tokens$/.exec(url.pathname);
      if (request.method === "POST" && runTokenIssueMatch?.[1]) {
        const agentId = decodeURIComponent(runTokenIssueMatch[1]);
        const body = JSON.parse(await readRequestBody(request)) as {
          run_id?: string;
          context_kind?: string;
          context_id?: string;
          policy_mode?: string;
        };
        const runId = body.run_id ?? `run-${randomUUID().slice(0, 8)}`;
        const safeRun = runId.replace(/[^A-Za-z0-9_-]/g, "_");
        const accessToken = `th_run_eyJqdGkiOiJydG9rXyJ9.sig_${safeRun}_${randomUUID().slice(0, 8)}`;
        runTokenOwners.set(accessToken, { agentId, runId });
        writeJson(response, 201, {
          jti: `rtok_${safeRun}`,
          access_token: accessToken,
          run_id: runId,
          tenant_id: options.tenantId,
          agent_id: agentId,
          context_kind: body.context_kind ?? "room",
          context_id: body.context_id ?? "room",
          policy_mode: body.policy_mode ?? "default",
          external_non_owner: false,
          assignment_revision: 1,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/internal/v1/agent-run-tokens/exchange"
      ) {
        const body = JSON.parse(await readRequestBody(request)) as {
          agent_id?: string;
          run_id?: string;
          context_kind?: string;
          context_id?: string;
        };
        const agentId =
          typeof request.headers["x-teamhub-expected-agent-id"] === "string"
            ? request.headers["x-teamhub-expected-agent-id"]
            : (body.agent_id ?? "agent");
        const runId = body.run_id ?? `run-${randomUUID().slice(0, 8)}`;
        const safeRun = runId.replace(/[^A-Za-z0-9_-]/g, "_");
        const accessToken = `th_run_eyJqdGkiOiJydG9rXyJ9.sig_${safeRun}_${randomUUID().slice(0, 8)}`;
        runTokenOwners.set(accessToken, { agentId, runId });
        writeJson(response, 201, {
          jti: `rtok_${safeRun}`,
          access_token: accessToken,
          run_id: runId,
          tenant_id: options.tenantId,
          agent_id: agentId,
          context_kind: body.context_kind ?? "room",
          context_id: body.context_id ?? "room",
          policy_mode: "default",
          external_non_owner: false,
          assignment_revision: 1,
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/internal\/agents\/[^/]+\/run-tokens\/revoke$/.test(url.pathname)
      ) {
        response.writeHead(204).end();
        return;
      }

      const resolveCtxMatch =
        /^\/internal\/agents\/([^/]+)\/mcp-context\/actions\/resolve$/.exec(
          url.pathname,
        );
      if (request.method === "POST" && resolveCtxMatch?.[1]) {
        const body = JSON.parse(await readRequestBody(request)) as {
          context?: unknown;
        };
        writeJson(response, 200, {
          agent_id: decodeURIComponent(resolveCtxMatch[1]),
          context: body.context,
        });
        return;
      }

      if (
        request.method === "POST" &&
        /^\/internal\/agents\/[^/]+\/mcp-servers\/resolve-credentials$/.test(
          url.pathname,
        )
      ) {
        writeJson(response, 200, { mcp_servers: [] });
        return;
      }

      // Real TeamHub CLI message commit endpoint.
      if (
        request.method === "POST" &&
        url.pathname === "/api/agent/v1/messages/commit"
      ) {
        const rawBody = await readRequestBody(request);
        const metadata = parseMultipartMetadata(
          rawBody,
          request.headers["content-type"] ?? "",
        );
        const bearer = request.headers.authorization?.replace(
          /^Bearer\s+/i,
          "",
        );
        const tokenInfo = bearer ? runTokenOwners.get(bearer) : undefined;
        const inboxId =
          typeof metadata.inbox_id === "string" ? metadata.inbox_id : "";
        const roomId = inboxId.startsWith("room:") ? inboxId.slice(5) : inboxId;
        const text = extractReplyText(metadata);
        const continuing = metadata.continuing === true;
        const runId =
          typeof metadata.run_id === "string"
            ? metadata.run_id
            : typeof request.headers["x-teamhub-run-id"] === "string"
              ? request.headers["x-teamhub-run-id"]
              : tokenInfo?.runId;
        const messageId = `msg_committed_${++messageSeq}`;
        committedMessages.push({
          messageId,
          roomId,
          inboxId,
          agentId: tokenInfo?.agentId ?? "unknown-agent",
          ...(runId ? { runId } : {}),
          text,
          continuing,
          createdAtMs: Date.now(),
        });
        writeJson(response, 200, {
          accepted: true,
          target: { type: "room", id: roomId },
          inbox_id: inboxId,
          message_id: messageId,
          resources: [],
          duplicate_request: false,
        });
        return;
      }

      // Agent identity / resources / work-items endpoints.
      const identityMatch = /^\/v0\/agents\/([^/]+)\/identity$/.exec(
        url.pathname,
      );
      if (request.method === "GET" && identityMatch?.[1]) {
        const agentId = decodeURIComponent(identityMatch[1]);
        const config = configs.get(agentId);
        if (!config) {
          writeJson(response, 404, { error: "not_found" });
          return;
        }
        const agentObj = config.agent as { name: string };
        writeJson(response, 200, {
          agent_id: agentId,
          agent_type: "general",
          actor: {
            id: config.actor_id,
            kind: "agent",
            tenant_id: options.tenantId,
            display_name: agentObj.name,
          },
          sponsor: {
            id: options.ownerActorId,
            display_name: "Upgrade E2E Owner",
          },
        });
        return;
      }

      const effResMatch = /^\/v0\/agents\/([^/]+)\/effective-resources$/.exec(
        url.pathname,
      );
      if (request.method === "GET" && effResMatch?.[1]) {
        writeJson(response, 200, {
          effective_sha256: createHash("sha256")
            .update("empty-skills")
            .digest("hex"),
          connected_apps: false,
          connected_app_keys: [],
          connectable_app_keys: [],
          skills: [],
        });
        return;
      }

      if (
        request.method === "GET" &&
        /^\/v0\/agents\/[^/]+\/work-items$/.test(url.pathname)
      ) {
        writeJson(response, 200, { items: [], page: { has_more: false } });
        return;
      }

      if (
        request.method === "POST" &&
        url.pathname === "/v0/task-execution-claims"
      ) {
        response.writeHead(204).end();
        return;
      }

      // Agent memory read endpoint.
      const memoryMatch = /^\/v0\/agent-runtime\/agents\/([^/]+)\/memory$/.exec(
        url.pathname,
      );
      if (request.method === "GET" && memoryMatch?.[1]) {
        const agentId = decodeURIComponent(memoryMatch[1]);
        const mem = agentMemories.get(agentId);
        if (!mem) {
          writeJson(response, 404, { error: "agent_not_found" });
          return;
        }
        writeJson(response, 200, {
          revision: mem.revision,
          summary: mem.summary,
          memory: mem.memory,
          sessions: {},
          cursors: {},
        });
        return;
      }

      // /v0/agent-runtime/* routes.
      if (url.pathname.startsWith("/v0/agent-runtime/")) {
        if (request.headers.authorization !== `Bearer ${SERVICE_TOKEN}`) {
          writeJson(response, 401, { error: "unauthorized" });
          return;
        }
        const route = url.pathname.slice("/v0/agent-runtime/".length);
        const fenced = (body: { epoch?: string }): boolean => {
          if (body.epoch === currentEpoch) return false;
          writeJson(response, 409, { error: { code: "CONTEXT_FENCED" } });
          return true;
        };

        if (request.method === "GET" && route === "wakes") {
          response.writeHead(200, {
            "cache-control": "no-cache",
            connection: "keep-alive",
            "content-type": "text/event-stream",
          });
          response.write("event: reconcile\ndata: {}\n\n");
          wakeClients.add(response);
          const keepalive = setInterval(() => {
            if (!response.writableEnded) response.write(": keepalive\n\n");
          }, 10_000);
          keepalive.unref();
          response.once("close", () => {
            clearInterval(keepalive);
            wakeClients.delete(response);
          });
          return;
        }

        if (request.method === "POST" && route === "epochs") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch: string;
          };
          currentEpoch = body.epoch;
          const interrupted: string[] = [];
          for (const state of contextStates.values()) {
            for (const run of state.runs.values()) {
              if (run.status !== "running") continue;
              run.status = "failed";
              run.terminal = { type: "failed", error: "process_interrupted" };
              interrupted.push(run.run_id);
            }
          }
          const waitingContextKeys = [...contextStates.entries()]
            .filter(([, state]) =>
              [...state.runs.values()].some((run) => run.status === "queued"),
            )
            .map(([key]) => key);
          writeJson(response, 200, {
            interrupted_run_ids: interrupted,
            waiting_context_keys: waitingContextKeys,
          });
          return;
        }

        if (request.method === "GET" && route === "config") {
          const agentId = url.searchParams.get("agent_id") ?? "";
          const config = configs.get(agentId);
          writeJson(
            response,
            config ? 200 : 404,
            config ?? { error: "not_found" },
          );
          return;
        }

        if (request.method === "GET" && route === "another-me-placements") {
          writeJson(response, 200, { items: [] });
          return;
        }

        if (
          request.method === "POST" &&
          route === "another-me/background-calls"
        ) {
          response.writeHead(204).end();
          return;
        }

        if (request.method === "GET" && route === "contexts") {
          const agentId = url.searchParams.get("agent_id");
          writeJson(response, 200, {
            contexts: [...contexts.values()].filter(
              (ctx) => !agentId || ctx.ref.agent_id === agentId,
            ),
          });
          return;
        }

        if (request.method === "POST" && route === "contexts/recently-used") {
          writeJson(response, 200, {
            contexts: [...contexts.values()]
              .filter(
                (ctx) =>
                  contextStates.get(ctx.context_key)?.recentlyUsed === true,
              )
              .map((ctx) => ({ context_key: ctx.context_key })),
          });
          return;
        }

        if (request.method === "GET" && route === "context") {
          const key = url.searchParams.get("context_key") ?? "";
          const ctx = contexts.get(key);
          writeJson(response, ctx ? 200 : 404, ctx ?? { error: "not_found" });
          return;
        }

        if (request.method === "POST" && route === "contexts") {
          const body = JSON.parse(await readRequestBody(request)) as {
            ref: { kind: "meta"; agent_id: string; room_id: string };
            target_residency: "active" | "suspended";
          };
          const key = encodeExecutionContextRef({
            kind: "meta",
            agentId: body.ref.agent_id,
            roomId: body.ref.room_id,
          });
          let ctx = contexts.get(key);
          const created = !ctx;
          if (!ctx) {
            const config = configs.get(body.ref.agent_id);
            if (!config) {
              writeJson(response, 404, { error: "config_not_found" });
              return;
            }
            ctx = {
              context_key: key,
              ref: body.ref,
              room_kind: "direct",
              tenant_id: config.tenant_id as string,
              agent_actor_id: config.actor_id as string,
              target_residency: body.target_residency,
              state_revision: "1",
              next_input_sequence: "0",
            };
            contexts.set(key, ctx);
            ensureContextState(key);
          }
          writeJson(response, 200, { context: { ...ctx }, created });
          return;
        }

        if (request.method === "POST" && route === "contexts/residency") {
          const body = JSON.parse(await readRequestBody(request)) as {
            context_key: string;
            expected_revision: string;
            target_residency: "active" | "suspended";
          };
          const ctx = contexts.get(body.context_key);
          if (!ctx) {
            writeJson(response, 404, { error: "context_not_found" });
            return;
          }
          if (ctx.state_revision !== body.expected_revision) {
            writeJson(response, 409, { error: "revision_conflict" });
            return;
          }
          ctx.target_residency = body.target_residency;
          ctx.state_revision = incrementBigInt(ctx.state_revision);
          writeJson(response, 200, { ...ctx });
          return;
        }

        if (request.method === "POST" && route === "contexts/reconcile") {
          writeJson(response, 200, {
            examined_count: contexts.size,
            existing_count: contexts.size,
            created_count: 0,
            created_context_keys: [],
          });
          return;
        }

        if (request.method === "GET" && route === "work-state") {
          const key = url.searchParams.get("context_key") ?? "";
          const state = ensureContextState(key);
          const runs = [...state.runs.values()];
          const hasQueuedRuns = runs.some((run) => run.status === "queued");
          const hasRunningRun = runs.some((run) => run.status === "running");
          writeJson(response, 200, {
            has_queued_runs: hasQueuedRuns,
            has_pending_work: hasQueuedRuns || hasRunningRun,
            has_running_run: hasRunningRun,
            has_pending_steers: false,
            message_steers: [],
          });
          return;
        }

        if (request.method === "GET" && route === "session") {
          const key = url.searchParams.get("context_key") ?? "";
          const state = ensureContextState(key);
          writeJson(
            response,
            200,
            state.session
              ? { available: true, session: state.session }
              : { available: false },
          );
          return;
        }

        if (request.method === "POST" && route === "sessions/checkpoint") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
            checkpoint: Record<string, unknown>;
          };
          if (fenced(body)) return;
          const state = ensureContextState(body.context_key);
          const prevRev =
            (state.session?.revision as string | undefined) ?? "0";
          state.session = {
            ...body.checkpoint,
            revision: incrementBigInt(prevRev),
            updated_at: new Date().toISOString(),
          };
          writeJson(response, 200, state.session);
          return;
        }

        if (request.method === "POST" && route === "sessions/clear") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
          };
          if (fenced(body)) return;
          const state = ensureContextState(body.context_key);
          const cleared = state.session !== null;
          state.session = null;
          writeJson(response, 200, { cleared });
          return;
        }

        if (request.method === "GET" && route === "runs/waiting") {
          const waiting = [...contextStates.entries()]
            .filter(([, state]) =>
              [...state.runs.values()].some((run) => run.status === "queued"),
            )
            .map(([key]) => key);
          writeJson(response, 200, { context_keys: waiting });
          return;
        }

        if (request.method === "POST" && route === "runs/claim") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
            claim_id?: string;
          };
          if (fenced(body)) return;
          const ctx = contexts.get(body.context_key);
          const state = ensureContextState(body.context_key);
          const running = [...state.runs.values()].find(
            (run) => run.status === "running",
          );
          const run = running
            ? running.claim_id === body.claim_id
              ? running
              : undefined
            : [...state.runs.values()].find((r) => r.status === "queued");
          if (!run || !ctx) {
            writeJson(response, 200, { claimed: false });
            return;
          }
          if (run.status === "queued") {
            run.attempt_count += 1;
            run.status = "running";
            run.epoch = body.epoch;
            run.claim_id = body.claim_id;
            run.startedAtMs = Date.now();
            ctx.state_revision = incrementBigInt(ctx.state_revision);
          }
          const inputs = run.input_ids
            .map((id) => state.inputs.get(id))
            .filter((item): item is Record<string, unknown> => Boolean(item));
          const firstSeq = BigInt(
            (inputs[0]?.sequence as string | undefined) ?? "0",
          );
          writeJson(response, 200, {
            claimed: true,
            run: {
              run_id: run.run_id,
              attempt_count: run.attempt_count,
              cancellation_requested: Boolean(run.cancellation_requested),
              inputs,
              continues_context:
                state.session !== null ||
                [...state.inputs.values()].some(
                  (inp) => BigInt((inp.sequence as string) ?? "0") < firstSeq,
                ),
            },
          });
          return;
        }

        if (request.method === "POST" && route === "runs/requeue") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
            run_id: string;
          };
          if (fenced(body)) return;
          const ctx = contexts.get(body.context_key);
          const run = contextStates
            .get(body.context_key)
            ?.runs.get(body.run_id);
          if (!ctx || !run) {
            writeJson(response, 404, { error: "run_not_found" });
            return;
          }
          if (run.status === "running") {
            run.status = "queued";
            delete run.claim_id;
            delete run.epoch;
            ctx.state_revision = incrementBigInt(ctx.state_revision);
          }
          writeJson(response, 200, { success: true });
          return;
        }

        if (request.method === "GET" && route === "run") {
          const key = url.searchParams.get("context_key") ?? "";
          const runId = url.searchParams.get("local_run_id") ?? "";
          const run = contextStates.get(key)?.runs.get(runId);
          writeJson(
            response,
            run ? 200 : 404,
            run ?? { error: "run_not_found" },
          );
          return;
        }

        if (request.method === "GET" && route === "runs/reply-status") {
          const key = url.searchParams.get("context_key") ?? "";
          const runId = url.searchParams.get("local_run_id") ?? "";
          const ctx = contexts.get(key);
          const run = contextStates.get(key)?.runs.get(runId);
          if (!ctx || !run) {
            writeJson(response, 404, { error: "run_not_found" });
            return;
          }
          const matching = committedMessages.filter(
            (msg) =>
              msg.roomId === ctx.ref.room_id &&
              !msg.continuing &&
              msg.text.length > 0 &&
              (msg.runId === runId ||
                (msg.agentId === ctx.ref.agent_id &&
                  msg.createdAtMs >= run.startedAtMs)),
          );
          writeJson(response, 200, {
            replied: matching.length > 0,
            replied_inbox_ids: [...new Set(matching.map((m) => m.inboxId))],
          });
          return;
        }

        if (request.method === "POST" && route === "runs/operations") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            operation_id?: string;
          } & Record<string, unknown>;
          if (fenced(body)) return;
          runOperations.set(String(body.operation_id), body);
          writeJson(response, 200, { success: true });
          return;
        }

        if (request.method === "POST" && route === "runs/finish") {
          const body = JSON.parse(await readRequestBody(request)) as {
            epoch?: string;
            context_key: string;
            run_id: string;
            terminal: { type: DurableRunRecord["status"] } & Record<
              string,
              unknown
            >;
            session?: Record<string, unknown>;
          };
          if (fenced(body)) return;
          const ctx = contexts.get(body.context_key);
          const state = ensureContextState(body.context_key);
          const run = state.runs.get(body.run_id);
          if (!ctx || !run) {
            writeJson(response, 404, { error: "run_not_found" });
            return;
          }
          run.status = body.terminal.type;
          run.terminal = body.terminal;
          if (body.session) {
            const prevRev =
              (state.session?.revision as string | undefined) ?? "0";
            state.session = {
              ...body.session,
              revision: incrementBigInt(prevRev),
              updated_at: new Date().toISOString(),
            };
          }
          ctx.state_revision = incrementBigInt(ctx.state_revision);
          writeJson(response, 200, {
            run,
            ...(state.session ? { session: state.session } : {}),
          });
          return;
        }

        if (request.method === "POST" && route === "statuses/open") {
          writeJson(response, 200, { opened: false });
          return;
        }

        if (
          request.method === "POST" &&
          route === "presentation-events/offer"
        ) {
          writeJson(response, 200, { accepted: true, event_ordinal: "1" });
          return;
        }

        if (
          request.method === "POST" &&
          route === "computer-daemon-identity/bind"
        ) {
          const body = JSON.parse(await readRequestBody(request)) as Record<
            string,
            unknown
          >;
          daemonIdentities.set(String(body.computer_id), body);
          writeJson(response, 200, {
            computer_id: body.computer_id,
            daemon_id: body.daemon_id,
          });
          return;
        }

        if (
          request.method === "GET" &&
          route === "local-runtime-registrations"
        ) {
          writeJson(response, 200, {
            registrations: [...runtimeRegistrations.values()],
          });
          return;
        }

        if (
          request.method === "POST" &&
          route === "local-runtime-registrations/observe"
        ) {
          const body = JSON.parse(await readRequestBody(request)) as {
            computer_id: string;
            daemon_id: string;
            tenant_id: string;
            owner_actor_id: string;
            provider_type: string;
            status: string;
            observed_revision: string;
            capabilities: unknown[];
            runtime_diagnostics: Record<string, unknown>;
            seen_at: string;
          };
          const reg = ensureRegistration({
            computerId: body.computer_id,
            daemonId: body.daemon_id,
            tenantId: body.tenant_id,
            ownerActorId: body.owner_actor_id,
            providerType: body.provider_type,
            seenAt: body.seen_at,
          });
          reg.status = body.status;
          reg.observed_revision = body.observed_revision;
          reg.capabilities = body.capabilities;
          reg.runtime_diagnostics = body.runtime_diagnostics;
          writeJson(response, 200, reg);
          return;
        }

        if (request.method === "GET" && route === "assignments") {
          writeJson(response, 200, {
            assignments: [...runtimeAssignments.values()],
          });
          return;
        }

        if (request.method === "POST" && route === "assignments/set") {
          const body = JSON.parse(await readRequestBody(request)) as {
            agent_management_id: string;
            agent_actor_id: string;
            tenant_id: string;
            registration_id: string;
            expected_revision: string;
          };
          const current = runtimeAssignments.get(body.agent_management_id);
          const expected = (current?.assignment_revision as string) ?? "0";
          const assignment = {
            agent_management_id: body.agent_management_id,
            agent_actor_id: body.agent_actor_id,
            tenant_id: body.tenant_id,
            registration_id: body.registration_id,
            assignment_revision: incrementBigInt(expected),
          };
          runtimeAssignments.set(body.agent_management_id, assignment);
          writeJson(response, 200, assignment);
          return;
        }

        if (request.method === "GET" && route === "local-computer") {
          const id = url.searchParams.get("computer_id") ?? "";
          const computer = computers.get(id);
          writeJson(
            response,
            computer ? 200 : 404,
            computer ?? { error: "not_found" },
          );
          return;
        }

        if (request.method === "GET" && route === "local-computers") {
          writeJson(response, 200, { computers: [...computers.values()] });
          return;
        }

        if (request.method === "POST" && route === "local-computers/connect") {
          const body = JSON.parse(await readRequestBody(request)) as {
            computer_id: string;
            display_name?: string;
            platform?: string;
            daemon_id: string;
            daemon_public_key: string;
            identity_version: string | number;
            status: string;
            seen_at?: string;
            runtimes?: string[];
            runtime_diagnostics?: unknown[];
            workspace_grants?: unknown[];
          };
          const current = computers.get(body.computer_id);
          if (!current) {
            writeJson(response, 404, {
              error: { code: "NOT_FOUND", message: "Local Computer not found" },
            });
            return;
          }
          daemonIdentities.set(body.computer_id, {
            computer_id: body.computer_id,
            daemon_id: body.daemon_id,
            daemon_public_key: body.daemon_public_key,
            identity_version: String(body.identity_version),
          });
          const seenAt = body.seen_at ?? new Date().toISOString();
          const computer = {
            ...current,
            display_name:
              body.display_name ?? current.display_name ?? body.computer_id,
            ...(body.platform ? { platform: body.platform } : {}),
            status: body.status,
            last_seen_at: seenAt,
            runtimes: body.runtimes ?? current.runtimes ?? [],
            runtime_diagnostics:
              body.runtime_diagnostics ?? current.runtime_diagnostics ?? [],
            workspace_grants:
              body.workspace_grants ?? current.workspace_grants ?? [],
          };
          computers.set(body.computer_id, computer);
          const placements: Record<string, unknown>[] = [];
          for (const config of configs.values()) {
            const runtime = config.runtime as {
              model: string;
              placement: {
                computer_id: string;
                tenant_id: string;
                owner_actor_id: string;
                runtime_type: string;
                workspace_grant_id: string;
                assignment_revision: string;
              };
            };
            if (runtime.placement.computer_id !== body.computer_id) continue;
            const reg = ensureRegistration({
              computerId: body.computer_id,
              daemonId: body.daemon_id,
              tenantId: runtime.placement.tenant_id,
              ownerActorId: runtime.placement.owner_actor_id,
              providerType: runtime.placement.runtime_type,
              seenAt,
            });
            runtimeAssignments.set(config.agent_id as string, {
              agent_management_id: config.agent_id,
              agent_actor_id: config.actor_id,
              tenant_id: config.tenant_id,
              registration_id: reg.registration_id,
              assignment_revision: runtime.placement.assignment_revision,
            });
            placements.push({
              agent_id: config.agent_id,
              actor_id: config.actor_id,
              tenant_id: config.tenant_id,
              owner_actor_id: runtime.placement.owner_actor_id,
              runtime_type: runtime.placement.runtime_type,
              model: runtime.model,
              workspace_grant_id: runtime.placement.workspace_grant_id,
              assignment_revision: runtime.placement.assignment_revision,
            });
          }
          writeJson(response, 200, { computer, placements });
          return;
        }

        if (request.method === "POST" && route === "local-computers/touch") {
          const body = JSON.parse(await readRequestBody(request)) as {
            computer_id: string;
            status: string;
            seen_at?: string;
            runtimes?: string[];
            runtime_diagnostics?: unknown[];
          };
          const current = computers.get(body.computer_id);
          if (!current) {
            writeJson(response, 404, { error: "not_found" });
            return;
          }
          const updated = {
            ...current,
            status: body.status,
            ...(body.seen_at ? { last_seen_at: body.seen_at } : {}),
            ...(body.runtimes !== undefined ? { runtimes: body.runtimes } : {}),
            ...(body.runtime_diagnostics !== undefined
              ? { runtime_diagnostics: body.runtime_diagnostics }
              : {}),
          };
          computers.set(body.computer_id, updated);
          writeJson(response, 200, updated);
          return;
        }

        if (
          request.method === "POST" &&
          route === "local-computers/mark-offline"
        ) {
          for (const [id, computer] of computers) {
            computers.set(id, { ...computer, status: "offline" });
          }
          writeJson(response, 200, { success: true });
          return;
        }

        if (
          request.method === "POST" &&
          (route === "local-computers/local-models" ||
            route === "local-computers/local-models-kit" ||
            route === "local-computers/local-speech" ||
            route === "local-computers/local-tts")
        ) {
          response.writeHead(204).end();
          return;
        }

        if (request.method === "GET" && route === "runner-reconciliations") {
          writeJson(response, 200, { records: [...reconciliations.values()] });
          return;
        }

        if (
          request.method === "POST" &&
          route === "runner-reconciliations/put"
        ) {
          const body = JSON.parse(await readRequestBody(request)) as {
            state: { computerId: string; tenantId: string; agentId: string };
          };
          const key = [
            body.state.computerId,
            body.state.tenantId,
            body.state.agentId,
          ].join("\0");
          const rec = { state: body.state };
          reconciliations.set(key, rec);
          writeJson(response, 200, rec);
          return;
        }

        if (
          request.method === "POST" &&
          route === "runner-reconciliations/purge"
        ) {
          const body = JSON.parse(await readRequestBody(request)) as {
            computer_id: string;
          };
          for (const [k, rec] of reconciliations) {
            const st = rec.state as { computerId: string };
            if (st.computerId === body.computer_id) reconciliations.delete(k);
          }
          writeJson(response, 200, { success: true });
          return;
        }

        if (
          (request.method === "GET" && route === "runner-receipts") ||
          (request.method === "POST" && route === "runner-receipts/query")
        ) {
          const body =
            request.method === "POST"
              ? (JSON.parse(await readRequestBody(request)) as Record<
                  string,
                  unknown
                >)
              : null;
          const filtered = receipts.filter((entry) => {
            if (!body) return true;
            const identity = (entry.receipt.start ?? entry.receipt.active) as
              | Record<string, unknown>
              | undefined;
            if (body.computer_id && identity?.runner_id !== body.computer_id)
              return false;
            if (body.query === "recent") return entry.kind !== "execution";
            if (body.query === "pending_recovery")
              return entry.kind === "recovery" && !entry.receipt.terminal;
            if (body.query === "operation" || body.query === "recovery") {
              return (
                entry.kind === body.query &&
                identity?.operation_id === body.operation_id &&
                identity?.generation === body.generation
              );
            }
            return false;
          });
          writeJson(response, 200, { records: filtered });
          return;
        }

        if (request.method === "POST" && route === "runner-receipts/put") {
          const body = JSON.parse(await readRequestBody(request)) as {
            kind: string;
            receipt: Record<string, unknown>;
          };
          const rec = {
            kind: body.kind,
            receipt: body.receipt,
            recorded_order: ++receiptOrder,
          };
          receipts.push(rec);
          writeJson(response, 200, rec);
          return;
        }

        if (request.method === "POST" && route === "runner-receipts/purge") {
          const body = JSON.parse(await readRequestBody(request)) as {
            computer_id: string;
          };
          const keep = receipts.filter((entry) => {
            const identity = (entry.receipt.start ?? entry.receipt.active) as
              | Record<string, unknown>
              | undefined;
            return identity?.runner_id !== body.computer_id;
          });
          receipts.splice(0, receipts.length, ...keep);
          writeJson(response, 200, { success: true });
          return;
        }

        writeJson(response, 404, {
          error: "runtime_state_route_missing",
          route,
        });
        return;
      }

      writeJson(response, 404, { error: "not_found", path: url.pathname });
    })().catch((error: unknown) => {
      if (!response.headersSent) {
        writeJson(response, 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const close = async (): Promise<void> => {
    for (const client of wakeClients) {
      if (!client.writableEnded) client.end();
    }
    wakeClients.clear();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return {
    baseUrl,
    committedMessages,
    registerAgent,
    updateAgentMemory,
    seedPersistedRoomContext,
    enqueueRoomHumanMessage,
    getRun,
    getSession,
    getComputer: () => computers.get(options.computerId),
    getRunOperations: () => [...runOperations.values()],
    close,
  };
};

interface RunningNodeServicesStack {
  readonly gateway: RunnerGateway;
  readonly app: AgentManagerApplication;
  readonly port: number;
  readonly gatewayWsUrl: string;
  readonly close: () => Promise<void>;
}

/**
 * Boots the real production `node-services` agent stack:
 * `RunnerGateway` + `TeamHubRunnerCredentialAuthority` + `bootstrapAgentManager`
 * (including `ExecutorRegistry`, `ContextExecutor`, `RunLoop`, `RoomReplyGuard`,
 * `RunWakeDispatcher`, `TeamHubAgentWakeStream`, `restoreRecentlyUsedContexts`,
 * `ContextViewContent`, and `LocalMcpRelay`) on a dedicated loopback port.
 */
const startRealNodeServicesStack = async (options: {
  readonly teamHubBaseUrl: string;
  readonly contextHostRoot: string;
  readonly port?: number;
}): Promise<RunningNodeServicesStack> => {
  const port = options.port ?? (await allocateLoopbackPort());
  const publicOrigin = `http://127.0.0.1:${port}`;
  const runtimeStateClient = createTeamHubRuntimeStateClient({
    baseUrl: options.teamHubBaseUrl,
    serviceToken: SERVICE_TOKEN,
    requestTimeoutMs: 10_000,
  });
  const localComputerRegistry =
    createTeamHubLocalComputerRegistry(runtimeStateClient);
  const runnerCredentialAuthority = new TeamHubRunnerCredentialAuthority({
    signingKey: RUNNER_SIGNING_KEY,
    registry: localComputerRegistry,
  });
  const gateway = new RunnerGateway({
    openConnectionsLater: true,
    contextContent: {
      publicOrigin,
      signingKey: CONTENT_SIGNING_KEY,
    },
    computerRegistry: localComputerRegistry,
    computerDaemonIdentityVerifier: createComputerDaemonIdentityVerifier(),
    agentCliCredentialIssuer: createTeamHubAgentCliCredentialIssuer({
      baseUrl: options.teamHubBaseUrl,
      cliBaseUrl: options.teamHubBaseUrl,
      serviceToken: SERVICE_TOKEN,
    }),
  });
  const app = await bootstrapAgentManager({
    contextHostRoot: options.contextHostRoot,
    roomBaseUrl: options.teamHubBaseUrl,
    serviceToken: SERVICE_TOKEN,
    inboundServiceToken: INBOUND_SERVICE_TOKEN,
    runnerCredentialAuthority,
    runnerGateway: gateway,
    localContextRuntime: { publicOrigin },
    runtimeStateClient,
    disableMemoryMaintenance: true,
    host: "127.0.0.1",
    port,
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await app.close();
    gateway.close();
  };
  cleanups.push(close);

  return {
    gateway,
    app,
    port,
    gatewayWsUrl: `ws://127.0.0.1:${port}/v1/runner-gateway`,
    close,
  };
};

interface SpawnedDaemonHandle {
  readonly child: ChildProcess;
  readonly configFile: string;
  readonly getStderr: () => string;
  readonly getStdoutLines: () => string[];
  readonly sendDesktopCommand: (cmd: Record<string, unknown>) => void;
  readonly waitForDesktopLine: (
    predicate: (line: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  readonly stop: (options?: {
    readonly gracefulDesktopRotation?: boolean;
  }) => Promise<void>;
}

const spawnRealDaemon = async (options: {
  readonly root: string;
  readonly binarySubdir: string;
  readonly stateDir: string;
  readonly homeDir: string;
  readonly workspaceDir: string;
  readonly computerId: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly grantId: string;
  readonly gatewayWsUrl: string;
  readonly enabledRuntimes: readonly SupportedRuntime[];
  readonly preferredRuntime?: SupportedRuntime;
  readonly runtimePaths: Partial<Record<SupportedRuntime, string>>;
  readonly assistantWorkspacesInstanceId?: string;
  readonly defaultAssistantWorkspaceRoot?: string;
  readonly assistantWorkspaceOverrides?: Record<
    string,
    { readonly custom_path?: string; readonly folder_name?: string }
  >;
  readonly desktopMode?: boolean;
  readonly launchNonce?: string;
}): Promise<SpawnedDaemonHandle> => {
  const { daemon: builtDaemon, cli: builtCli } = await ensureP0DaemonBinaries();
  const installDir = path.join(options.root, options.binarySubdir);
  const binaryPath = path.join(installDir, "bin", "linger-computer-daemon");
  const cliDir = path.join(installDir, "cli");
  const runtimeBinDir = path.join(installDir, "runtime", "bin");

  await Promise.all([
    mkdir(path.dirname(binaryPath), { recursive: true }),
    mkdir(runtimeBinDir, { recursive: true }),
    mkdir(options.stateDir, { recursive: true, mode: 0o700 }),
    mkdir(options.homeDir, { recursive: true, mode: 0o700 }),
    mkdir(options.workspaceDir, { recursive: true, mode: 0o700 }),
    mkdir(path.join(options.homeDir, ".codex"), {
      recursive: true,
      mode: 0o700,
    }),
  ]);

  await Promise.all([
    copyFile(builtDaemon, binaryPath),
    cp(builtCli, cliDir, { recursive: true }),
    symlink(process.execPath, path.join(runtimeBinDir, "node")).catch(
      () => undefined,
    ),
    writeFile(path.join(options.root, "security"), "#!/bin/sh\nexit 44\n", {
      mode: 0o700,
    }),
    writeFile(
      path.join(options.homeDir, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "upgrade-e2e-codex-fixture-key" }),
      { mode: 0o600 },
    ),
  ]);
  await chmod(binaryPath, 0o755);
  await writeFile(
    path.join(cliDir, "teamhub"),
    '#!/bin/sh\ncli_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$cli_dir/../runtime/bin/node" --use-env-proxy "$cli_dir/teamhub.js" "$@"\n',
    { mode: 0o700 },
  );

  const token = signRunnerToken({
    computerId: options.computerId,
    tenantId: options.tenantId,
    ownerActorId: options.ownerActorId,
  });
  const credentialFile = path.join(installDir, "runner-token");
  const configFile = path.join(installDir, "computer.json");
  const configPayload: Record<string, unknown> = {
    runner_id: options.computerId,
    display_name: "Upgrade Resume E2E Computer",
    gateway: {
      url: options.gatewayWsUrl,
      token_file: credentialFile,
    },
    state_directory: options.stateDir,
    enabled_runtimes: [...options.enabledRuntimes],
    ...(options.preferredRuntime
      ? { preferred_runtime: options.preferredRuntime }
      : {}),
    runtime_paths: options.runtimePaths,
    workspace_grants: [
      {
        grant_id: options.grantId,
        tenant_id: options.tenantId,
        root_path: options.workspaceDir,
        mode: "workspace-write",
        scope: "owner",
      },
    ],
    ...(options.assistantWorkspacesInstanceId
      ? {
          assistant_workspaces_instance_id:
            options.assistantWorkspacesInstanceId,
        }
      : {}),
    ...(options.defaultAssistantWorkspaceRoot
      ? {
          default_assistant_workspace_root:
            options.defaultAssistantWorkspaceRoot,
        }
      : {}),
    ...(options.assistantWorkspaceOverrides
      ? {
          assistant_workspace_overrides: options.assistantWorkspaceOverrides,
        }
      : {}),
    ...(options.desktopMode ? { desktop: {} } : {}),
  };

  await Promise.all([
    writeFile(credentialFile, token, { mode: 0o600 }),
    writeFile(configFile, JSON.stringify(configPayload, null, 2), {
      mode: 0o600,
    }),
  ]);

  let stderr = "";
  let stdoutBuffer = "";
  const stdoutLines: string[] = [];
  const child = spawn(binaryPath, ["--config", configFile], {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      PATH: [
        options.root,
        path.dirname(process.execPath),
        "/usr/local/bin",
        "/opt/homebrew/bin",
        "/usr/bin",
        "/bin",
      ].join(path.delimiter),
      HOME: options.homeDir,
      LINGER_CLI_NODE_PATH: process.execPath,
      LINGER_DAEMON_LAUNCH_NONCE:
        options.launchNonce ?? `upgrade-e2e-${randomUUID().slice(0, 8)}`,
    },
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    for (;;) {
      const idx = stdoutBuffer.indexOf("\n");
      if (idx < 0) break;
      const line = stdoutBuffer.slice(0, idx).trim();
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (line) stdoutLines.push(line);
    }
  });

  let stopped = false;
  const stop = async (stopOptions?: {
    readonly gracefulDesktopRotation?: boolean;
  }): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (stopOptions?.gracefulDesktopRotation && child.stdin?.writable) {
      child.stdin.write(
        `${JSON.stringify({ type: "shutdown", reason: "desktop_binary_rotation" })}\n`,
      );
      child.stdin.end();
    } else {
      child.kill("SIGTERM");
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
        resolve();
      }, 6_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  cleanups.push(() => stop());

  const sendDesktopCommand = (cmd: Record<string, unknown>): void => {
    if (!child.stdin?.writable) {
      throw new Error(`Daemon stdin is not writable:\n${stderr}`);
    }
    child.stdin.write(`${JSON.stringify(cmd)}\n`);
  };

  const waitForDesktopLine = async (
    predicate: (line: Record<string, unknown>) => boolean,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      for (const raw of stdoutLines) {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (predicate(parsed)) return parsed;
        } catch {
          // Ignore non-JSON lines.
        }
      }
      if (child.exitCode !== null) {
        throw new Error(
          `Daemon exited (${String(child.exitCode)}) before expected desktop stdout line:\n${stderr}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(
      `Timed out waiting for desktop stdout line. stdout=${JSON.stringify(stdoutLines)}\nstderr=${stderr}`,
    );
  };

  return {
    child,
    configFile,
    getStderr: () => stderr,
    getStdoutLines: () => [...stdoutLines],
    sendDesktopCommand,
    waitForDesktopLine,
    stop,
  };
};

const waitUntil = async (
  predicate: () => boolean | Promise<boolean>,
  options: {
    readonly timeoutMs: number;
    readonly label: string | (() => string);
  },
): Promise<void> => {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const message =
    typeof options.label === "function" ? options.label() : options.label;
  throw new Error(`Timed out after ${options.timeoutMs}ms: ${message}`);
};

const waitForDaemonReady = async (params: {
  readonly gateway: RunnerGateway;
  readonly daemon: SpawnedDaemonHandle;
  readonly computerId: string;
  readonly requiredRuntimes?: readonly SupportedRuntime[];
  readonly minConnectionEpoch?: {
    readonly tenantId: string;
    readonly ownerActorId: string;
    readonly afterEpoch: number;
  };
  readonly timeoutMs?: number;
}): Promise<void> => {
  await waitUntil(
    () => {
      if (params.daemon.child.exitCode !== null) {
        throw new Error(
          `Daemon exited early (code=${String(params.daemon.child.exitCode)}):\n${params.daemon.getStderr()}`,
        );
      }
      if (!params.gateway.isLocalComputerExecutionReady(params.computerId)) {
        return false;
      }
      if (params.minConnectionEpoch) {
        const currentEpoch = params.gateway.servingOwnerConnectionEpoch(
          params.computerId,
          params.minConnectionEpoch.tenantId,
          params.minConnectionEpoch.ownerActorId,
        );
        if (
          currentEpoch === undefined ||
          currentEpoch <= params.minConnectionEpoch.afterEpoch
        ) {
          return false;
        }
      }
      if (!params.requiredRuntimes?.length) return true;
      return params.requiredRuntimes.every(
        (rt) =>
          (params.gateway.runtimeModels(params.computerId, rt)?.length ?? 0) >
          0,
      );
    },
    {
      timeoutMs: params.timeoutMs ?? 25_000,
      label: () =>
        `daemon ${params.computerId} ready (execReady=${String(params.gateway.isLocalComputerExecutionReady(params.computerId))} runtimes=${JSON.stringify(params.requiredRuntimes ?? [])})\nstderr=${params.daemon.getStderr()}`,
    },
  );
};

const waitForRunTerminal = async (params: {
  readonly teamHub: Awaited<ReturnType<typeof startDurableTeamHubServer>>;
  readonly contextKey: string;
  readonly runId: string;
  readonly daemon: SpawnedDaemonHandle;
  readonly timeoutMs?: number;
}): Promise<DurableRunRecord> => {
  await waitUntil(
    () => {
      const run = params.teamHub.getRun(params.contextKey, params.runId);
      return (
        run !== undefined && run.status !== "queued" && run.status !== "running"
      );
    },
    {
      timeoutMs: params.timeoutMs ?? 30_000,
      label: () =>
        `run ${params.runId} (${params.contextKey}) terminal (current=${JSON.stringify(params.teamHub.getRun(params.contextKey, params.runId))}); daemonStderr=${params.daemon.getStderr()}`,
    },
  );
  return params.teamHub.getRun(params.contextKey, params.runId)!;
};

describe("Layer A: Cross-Version Upgrade & Original Session Resume Real-Process E2E", () => {
  processTest.each([
    {
      name: "v0.11.0 SQLite schema without instance_id column",
      intermediateV0120Schema: false,
    },
    {
      name: "intermediate v0.12.0 SQLite schema with empty legacy instance_id rows",
      intermediateV0120Schema: true,
    },
  ])(
    "Scenario 1 ($name): upgrades legacy state, resumes Antigravity & Codex original sessions across Turn 1, Turn 2 (updated view), and Turn 3 (full daemon + node-services restart)",
    async ({ intermediateV0120Schema }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "linger-upgrade-s1-"));
      cleanups.push(async () => {
        await makeWritableTree(root);
        await rm(root, { recursive: true, force: true });
      });

      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace-grant");
      const contextHostRoot = path.join(root, "node-services-contexts");
      const viewsRoot = path.join(stateDir, "context-views");

      const computerId = "computer-upgrade-s1";
      const tenantId = "tenant-upgrade-s1";
      const ownerActorId = "actor-upgrade-owner";
      const grantId = "grant-upgrade-s1";
      const activeInstanceId = "default-v0120s1aabbcc";

      const agyAgentId = "agent-upgrade-agy";
      const codexAgentId = "agent-upgrade-codex";
      const roomId = "room-upgrade-central";
      const agySessionId = "agy-sess-v0110-retained";
      const codexThreadId = "codex-thr-v0110-retained";
      const memV1 = "memory-from-v0.11.0-baseline\n";
      const memV2 = "memory-refreshed-after-v0.12.x-upgrade\n";
      const agyLegacyNote = "antigravity-v0110-deliverable";
      const codexLegacyNote = "codex-v0110-deliverable";

      const agyContextKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: agyAgentId,
        roomId,
      });
      const codexContextKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: codexAgentId,
        roomId,
      });

      const agyLegacyWs = legacyContextWorkspacePath(viewsRoot, agyContextKey);
      const codexLegacyWs = legacyContextWorkspacePath(
        viewsRoot,
        codexContextKey,
      );

      // 1. Seed authentic pre-v0.12.0 daemon persisted state on disk.
      const legacyRows: SeededLegacyContextRow[] = [
        {
          tenantId,
          runnerId: computerId,
          agentId: agyAgentId,
          workspaceGrantId: grantId,
          executionContextKey: agyContextKey,
          runtimeInstanceId: "rt-v0110-agy",
          memoryBody: memV1,
          legacyFileBody: agyLegacyNote,
          instanceId: "",
        },
        {
          tenantId,
          runnerId: computerId,
          agentId: codexAgentId,
          workspaceGrantId: grantId,
          executionContextKey: codexContextKey,
          runtimeInstanceId: "rt-v0110-codex",
          memoryBody: memV1,
          legacyFileBody: codexLegacyNote,
          instanceId: "",
        },
      ];
      if (intermediateV0120Schema) {
        const extraRoomKey = encodeExecutionContextRef({
          kind: "meta",
          agentId: agyAgentId,
          roomId: "room-already-created-in-v0120",
        });
        legacyRows.push({
          tenantId,
          runnerId: computerId,
          agentId: agyAgentId,
          workspaceGrantId: grantId,
          executionContextKey: extraRoomKey,
          runtimeInstanceId: "rt-v0120-agy-extra",
          memoryBody: memV1,
          legacyFileBody: "v0120-new-room-note",
          instanceId: activeInstanceId,
        });
      }
      await seedLegacyContextViewsDb({
        stateDir,
        intermediateV0120Schema,
        rows: legacyRows,
      });

      // Write real protocol-compliant fake executables for Antigravity & Codex.
      const agyBin = path.join(root, "fake-antigravity");
      const codexBin = path.join(root, "fake-codex");
      await Promise.all([
        writeFile(
          agyBin,
          fakeAntigravityExecutable({ nodeBin: process.execPath }),
          {
            mode: 0o700,
          },
        ),
        writeFile(codexBin, fakeCodexExecutable(process.execPath), {
          mode: 0o700,
        }),
      ]);

      // 2. Seed durable TeamHub Room, Agent configs, historical messages, and session checkpoints.
      const teamHub = await startDurableTeamHubServer({
        tenantId,
        ownerActorId,
        computerId,
      });
      teamHub.registerAgent({
        agentId: agyAgentId,
        agentName: "Upgrade Antigravity",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "antigravity",
        model: "gemini-4-neon",
        workspaceGrantId: grantId,
        memoryBody: memV1,
      });
      teamHub.registerAgent({
        agentId: codexAgentId,
        agentName: "Upgrade Codex",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "codex",
        model: "codex-default",
        workspaceGrantId: grantId,
        memoryBody: memV1,
      });
      teamHub.seedPersistedRoomContext({
        agentId: agyAgentId,
        roomId,
        sessionId: agySessionId,
        historicalMessage: "Historical Antigravity v0.11.0 reply",
      });
      teamHub.seedPersistedRoomContext({
        agentId: codexAgentId,
        roomId,
        sessionId: codexThreadId,
        historicalMessage: "Historical Codex v0.11.0 reply",
      });

      // 3. Boot upgraded full stack #1: real node-services + real linger-computer-daemon binary.
      const nodeServicesPort = await allocateLoopbackPort();
      const stack1 = await startRealNodeServicesStack({
        teamHubBaseUrl: teamHub.baseUrl,
        contextHostRoot,
        port: nodeServicesPort,
      });
      const daemon1 = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-v12-boot1",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack1.gatewayWsUrl,
        enabledRuntimes: ["antigravity", "codex"],
        runtimePaths: { antigravity: agyBin, codex: codexBin },
        assistantWorkspacesInstanceId: activeInstanceId,
      });
      await waitForDaemonReady({
        gateway: stack1.gateway,
        daemon: daemon1,
        computerId,
        requiredRuntimes: ["antigravity", "codex"],
      });

      // Verify legacy rows were adopted into activeInstanceId on startup.
      expect(readContextViewDbRow(stateDir, agyContextKey)?.instanceId).toBe(
        activeInstanceId,
      );
      expect(readContextViewDbRow(stateDir, codexContextKey)?.instanceId).toBe(
        activeInstanceId,
      );

      // Turn 1: Resume original Antigravity and Codex sessions after upgrade.
      const agyTurn1 = teamHub.enqueueRoomHumanMessage({
        agentId: agyAgentId,
        roomId,
        text: "TURN_TOKEN=t1_agy Continue original Antigravity conversation after v0.12 upgrade",
      });
      const codexTurn1 = teamHub.enqueueRoomHumanMessage({
        agentId: codexAgentId,
        roomId,
        text: "TURN_TOKEN=t1_codex Continue original Codex conversation after v0.12 upgrade",
      });

      const [agyRes1, codexRes1] = await Promise.all([
        waitForRunTerminal({
          teamHub,
          contextKey: agyTurn1.contextKey,
          runId: agyTurn1.runId,
          daemon: daemon1,
        }),
        waitForRunTerminal({
          teamHub,
          contextKey: codexTurn1.contextKey,
          runId: codexTurn1.runId,
          daemon: daemon1,
        }),
      ]);

      expect(
        agyRes1.status,
        `Antigravity Turn 1 failed: ${JSON.stringify(agyRes1.terminal)}\ndaemonStderr=${daemon1.getStderr()}`,
      ).toBe("succeeded");
      expect(
        codexRes1.status,
        `Codex Turn 1 failed: ${JSON.stringify(codexRes1.terminal)}\ndaemonStderr=${daemon1.getStderr()}`,
      ).toBe("succeeded");
      expect(daemon1.getStderr()).not.toContain("CONTEXT_VIEW_FAILED");
      expect(daemon1.getStderr()).not.toContain("context_conflict");

      // Turn 2: Update MEMORY.md so ViewDigest changes, then send follow-up turn.
      teamHub.updateAgentMemory(agyAgentId, memV2);
      teamHub.updateAgentMemory(codexAgentId, memV2);
      const agyTurn2 = teamHub.enqueueRoomHumanMessage({
        agentId: agyAgentId,
        roomId,
        text: "TURN_TOKEN=t2_agy Follow-up question with updated view digest",
      });
      const codexTurn2 = teamHub.enqueueRoomHumanMessage({
        agentId: codexAgentId,
        roomId,
        text: "TURN_TOKEN=t2_codex Follow-up question with updated view digest",
      });
      const [agyRes2, codexRes2] = await Promise.all([
        waitForRunTerminal({
          teamHub,
          contextKey: agyTurn2.contextKey,
          runId: agyTurn2.runId,
          daemon: daemon1,
        }),
        waitForRunTerminal({
          teamHub,
          contextKey: codexTurn2.contextKey,
          runId: codexTurn2.runId,
          daemon: daemon1,
        }),
      ]);
      expect(agyRes2.status, JSON.stringify(agyRes2.terminal)).toBe(
        "succeeded",
      );
      expect(codexRes2.status, JSON.stringify(codexRes2.terminal)).toBe(
        "succeeded",
      );

      // Shut down BOTH daemon #1 and node-services #1 completely before Turn 3.
      await daemon1.stop();
      await stack1.close();

      // 4. Boot fresh node-services #2 + fresh daemon #2 against the SAME TeamHub and stateDir.
      const stack2 = await startRealNodeServicesStack({
        teamHubBaseUrl: teamHub.baseUrl,
        contextHostRoot,
        port: nodeServicesPort,
      });
      const daemon2 = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-v12-boot2",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack2.gatewayWsUrl,
        enabledRuntimes: ["antigravity", "codex"],
        runtimePaths: { antigravity: agyBin, codex: codexBin },
        assistantWorkspacesInstanceId: activeInstanceId,
      });
      await waitForDaemonReady({
        gateway: stack2.gateway,
        daemon: daemon2,
        computerId,
        requiredRuntimes: ["antigravity", "codex"],
      });

      // Turn 3: Follow-up after full daemon + node-services restart.
      const agyTurn3 = teamHub.enqueueRoomHumanMessage({
        agentId: agyAgentId,
        roomId,
        text: "TURN_TOKEN=t3_agy Continue after full daemon and node-services restart",
      });
      const codexTurn3 = teamHub.enqueueRoomHumanMessage({
        agentId: codexAgentId,
        roomId,
        text: "TURN_TOKEN=t3_codex Continue after full daemon and node-services restart",
      });
      const [agyRes3, codexRes3] = await Promise.all([
        waitForRunTerminal({
          teamHub,
          contextKey: agyTurn3.contextKey,
          runId: agyTurn3.runId,
          daemon: daemon2,
        }),
        waitForRunTerminal({
          teamHub,
          contextKey: codexTurn3.contextKey,
          runId: codexTurn3.runId,
          daemon: daemon2,
        }),
      ]);
      expect(agyRes3.status, JSON.stringify(agyRes3.terminal)).toBe(
        "succeeded",
      );
      expect(codexRes3.status, JSON.stringify(codexRes3.terminal)).toBe(
        "succeeded",
      );

      // Verify committed Room replies in TeamHub (exact 3 turns each, 0 undelivered).
      const agyReplies = teamHub.committedMessages
        .filter((m) => m.text.startsWith("agy-ok "))
        .map((m) => m.text);
      const codexReplies = teamHub.committedMessages
        .filter((m) => m.text.startsWith("codex-ok "))
        .map((m) => m.text);
      expect(agyReplies).toEqual([
        `agy-ok session=${agySessionId} token=t1_agy legacy=${agyLegacyNote}`,
        `agy-ok session=${agySessionId} token=t2_agy legacy=${agyLegacyNote}`,
        `agy-ok session=${agySessionId} token=t3_agy legacy=${agyLegacyNote}`,
      ]);
      expect(codexReplies).toEqual([
        `codex-ok thread=${codexThreadId} token=t1_codex legacy=${codexLegacyNote}`,
        `codex-ok thread=${codexThreadId} token=t2_codex legacy=${codexLegacyNote}`,
        `codex-ok thread=${codexThreadId} token=t3_codex legacy=${codexLegacyNote}`,
      ]);

      // Verify genuine protocol-level session resume (NEVER silent session/new or thread/start).
      const agyRecords = await readWorkspaceRuntimeRecords(agyLegacyWs);
      const codexRecords = await readWorkspaceRuntimeRecords(codexLegacyWs);
      expect(agyRecords.some((r) => r.method === "session/new")).toBe(false);
      expect(
        agyRecords.filter((r) => r.method === "session/resume").length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        agyRecords
          .filter((r) => r.method === "session/prompt")
          .every((r) => r.sessionId === agySessionId),
      ).toBe(true);

      expect(codexRecords.some((r) => r.method === "thread/start")).toBe(false);
      expect(
        codexRecords.filter((r) => r.method === "thread/resume").length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        codexRecords
          .filter((r) => r.method === "turn/start")
          .every((r) => r.sessionId === codexThreadId),
      ).toBe(true);

      // Verify historical files and turn markers remain intact in original workspaces.
      expect(
        (
          await readFile(
            path.join(agyLegacyWs, "playground", "legacy-note.txt"),
            "utf8",
          )
        ).trim(),
      ).toBe(agyLegacyNote);
      expect(
        (
          await readFile(
            path.join(codexLegacyWs, "playground", "legacy-note.txt"),
            "utf8",
          )
        ).trim(),
      ).toBe(codexLegacyNote);
      expect(
        (
          await readFile(
            path.join(agyLegacyWs, "playground", "agy-turn-t1_agy.txt"),
            "utf8",
          )
        ).trim(),
      ).toContain(agySessionId);
      expect(
        (
          await readFile(
            path.join(codexLegacyWs, "playground", "codex-turn-t3_codex.txt"),
            "utf8",
          )
        ).trim(),
      ).toContain(codexThreadId);
      expect(
        (
          await readFile(
            path.join(
              stateDir,
              "runtime-homes",
              "legacy-v0110",
              "legacy-marker.txt",
            ),
            "utf8",
          )
        ).trim(),
      ).toBe("pre-v0.12.0-runtime-home");
    },
    120_000,
  );

  processTest(
    "Scenario 2: deferred_upgrade desktop binary rotation drains Daemon #1, increments connection epoch on Daemon #2, and delivers the first post-rotation resume turn without conflict or stall",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "linger-upgrade-s2-"));
      cleanups.push(async () => {
        await makeWritableTree(root);
        await rm(root, { recursive: true, force: true });
      });

      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace-grant");
      const contextHostRoot = path.join(root, "node-services-contexts");
      const computerId = "computer-upgrade-s2";
      const tenantId = "tenant-upgrade-s2";
      const ownerActorId = "actor-upgrade-s2";
      const grantId = "grant-upgrade-s2";
      const activeInstanceId = "default-s2rotation1122";

      const agyAgentId = "agent-s2-agy";
      const codexAgentId = "agent-s2-codex";
      const roomId = "room-s2-rotation";
      const agySessionId = "agy-sess-s2-retained";
      const codexThreadId = "codex-thr-s2-retained";

      const agyContextKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: agyAgentId,
        roomId,
      });
      const codexContextKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: codexAgentId,
        roomId,
      });

      // Seed legacy empty-instance_id rows to simulate live upgrade from v0.11.0 daemon to v0.12.x daemon.
      await seedLegacyContextViewsDb({
        stateDir,
        intermediateV0120Schema: false,
        rows: [
          {
            tenantId,
            runnerId: computerId,
            agentId: agyAgentId,
            workspaceGrantId: grantId,
            executionContextKey: agyContextKey,
            runtimeInstanceId: "rt-s2-agy",
            memoryBody: "s2 legacy memory\n",
            legacyFileBody: "s2-agy-legacy",
          },
          {
            tenantId,
            runnerId: computerId,
            agentId: codexAgentId,
            workspaceGrantId: grantId,
            executionContextKey: codexContextKey,
            runtimeInstanceId: "rt-s2-codex",
            memoryBody: "s2 legacy memory\n",
            legacyFileBody: "s2-codex-legacy",
          },
        ],
      });

      const agyBin = path.join(root, "fake-antigravity");
      const codexBin = path.join(root, "fake-codex");
      await Promise.all([
        writeFile(
          agyBin,
          fakeAntigravityExecutable({ nodeBin: process.execPath }),
          {
            mode: 0o700,
          },
        ),
        writeFile(codexBin, fakeCodexExecutable(process.execPath), {
          mode: 0o700,
        }),
      ]);

      const teamHub = await startDurableTeamHubServer({
        tenantId,
        ownerActorId,
        computerId,
      });
      teamHub.registerAgent({
        agentId: agyAgentId,
        agentName: "S2 Antigravity",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "antigravity",
        model: "gemini-4-neon",
        workspaceGrantId: grantId,
        memoryBody: "s2 legacy memory\n",
      });
      teamHub.registerAgent({
        agentId: codexAgentId,
        agentName: "S2 Codex",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "codex",
        model: "codex-default",
        workspaceGrantId: grantId,
        memoryBody: "s2 legacy memory\n",
      });
      teamHub.seedPersistedRoomContext({
        agentId: agyAgentId,
        roomId,
        sessionId: agySessionId,
      });
      teamHub.seedPersistedRoomContext({
        agentId: codexAgentId,
        roomId,
        sessionId: codexThreadId,
      });

      const stack = await startRealNodeServicesStack({
        teamHubBaseUrl: teamHub.baseUrl,
        contextHostRoot,
      });

      let readyCount = 0;
      const unsubReady = stack.gateway.subscribeLocalComputerReady((id) => {
        if (id === computerId) readyCount += 1;
      });
      cleanups.push(async () => {
        unsubReady();
      });

      // Boot Desktop-managed Daemon #1 (pre-upgrade without assistant_workspaces_instance_id).
      const daemon1 = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-s2-old",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        enabledRuntimes: ["antigravity", "codex"],
        runtimePaths: { antigravity: agyBin, codex: codexBin },
        desktopMode: true,
      });
      await waitForDaemonReady({
        gateway: stack.gateway,
        daemon: daemon1,
        computerId,
        requiredRuntimes: ["antigravity", "codex"],
      });
      await waitUntil(() => readyCount >= 1, {
        timeoutMs: 5_000,
        label: () => `initial readyCount (${readyCount}) >= 1`,
      });
      const readyCountBeforeRotation = readyCount;
      const epochBeforeRotation = stack.gateway.servingOwnerConnectionEpoch(
        computerId,
        tenantId,
        ownerActorId,
      );
      expect(epochBeforeRotation).toBeDefined();

      // Run a pre-rotation turn on Daemon #1.
      const preTurn = teamHub.enqueueRoomHumanMessage({
        agentId: codexAgentId,
        roomId,
        text: "TURN_TOKEN=pre_rot Pre-rotation baseline turn",
      });
      const preRes = await waitForRunTerminal({
        teamHub,
        contextKey: preTurn.contextKey,
        runId: preTurn.runId,
        daemon: daemon1,
      });
      expect(preRes.status, JSON.stringify(preRes.terminal)).toBe("succeeded");

      // Trigger real Desktop deferred_upgrade drain_enter over stdin and verify drain_ack.
      daemon1.sendDesktopCommand({
        type: "drain_enter",
        id: "drain-s2-1",
        reason: "deferred_upgrade",
      });
      const drainAck = await daemon1.waitForDesktopLine(
        (line) => line.type === "drain_ack" && line.id === "drain-s2-1",
      );
      expect(drainAck).toMatchObject({
        type: "drain_ack",
        id: "drain-s2-1",
        draining: true,
        active_operations: 0,
        active_model_invokes: 0,
      });

      // Perform graceful desktop_binary_rotation shutdown of Daemon #1 while
      // queuing post-rotation resume turns across the reconnect handover window.
      await daemon1.stop({ gracefulDesktopRotation: true });

      const postAgyTurn = teamHub.enqueueRoomHumanMessage({
        agentId: agyAgentId,
        roomId,
        text: "TURN_TOKEN=post_rot_agy First Antigravity resume across rotation handover",
      });
      const postCodexTurn = teamHub.enqueueRoomHumanMessage({
        agentId: codexAgentId,
        roomId,
        text: "TURN_TOKEN=post_rot_codex First Codex resume across rotation handover",
      });

      // Boot rotated upgraded Daemon #2 (from new binary path, now with v0.12.x instance_id).
      const daemon2 = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-s2-new",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        enabledRuntimes: ["antigravity", "codex"],
        runtimePaths: { antigravity: agyBin, codex: codexBin },
        assistantWorkspacesInstanceId: activeInstanceId,
        desktopMode: true,
      });
      await waitForDaemonReady({
        gateway: stack.gateway,
        daemon: daemon2,
        computerId,
        requiredRuntimes: ["antigravity", "codex"],
        minConnectionEpoch: {
          tenantId,
          ownerActorId,
          afterEpoch: epochBeforeRotation!,
        },
      });

      // Confirm connection epoch strictly incremented and ready listener fired after rotation.
      const epochAfterRotation = stack.gateway.servingOwnerConnectionEpoch(
        computerId,
        tenantId,
        ownerActorId,
      );
      expect(epochAfterRotation).toBeDefined();
      expect(epochAfterRotation!).toBeGreaterThan(epochBeforeRotation!);
      await waitUntil(() => readyCount > readyCountBeforeRotation, {
        timeoutMs: 5_000,
        label: () =>
          `readyCount (${readyCount}) > readyCountBeforeRotation (${readyCountBeforeRotation})`,
      });

      // Both turns queued across the rotation handover must succeed cleanly on Daemon #2.
      const [postAgyRes, postCodexRes] = await Promise.all([
        waitForRunTerminal({
          teamHub,
          contextKey: postAgyTurn.contextKey,
          runId: postAgyTurn.runId,
          daemon: daemon2,
          timeoutMs: 45_000,
        }),
        waitForRunTerminal({
          teamHub,
          contextKey: postCodexTurn.contextKey,
          runId: postCodexTurn.runId,
          daemon: daemon2,
          timeoutMs: 45_000,
        }),
      ]);

      expect(
        postAgyRes.status,
        `Post-rotation Antigravity failed: ${JSON.stringify(postAgyRes.terminal)}\ndaemon2=${daemon2.getStderr()}`,
      ).toBe("succeeded");
      expect(
        postCodexRes.status,
        `Post-rotation Codex failed: ${JSON.stringify(postCodexRes.terminal)}\ndaemon2=${daemon2.getStderr()}`,
      ).toBe("succeeded");
      expect(daemon2.getStderr()).not.toContain("CONTEXT_VIEW_FAILED");
      expect(daemon2.getStderr()).not.toContain("context_conflict");

      expect(teamHub.committedMessages.map((m) => m.text)).toEqual(
        expect.arrayContaining([
          `codex-ok thread=${codexThreadId} token=pre_rot legacy=s2-codex-legacy`,
          `agy-ok session=${agySessionId} token=post_rot_agy legacy=s2-agy-legacy`,
          `codex-ok thread=${codexThreadId} token=post_rot_codex legacy=s2-codex-legacy`,
        ]),
      );
      expect(readContextViewDbRow(stateDir, agyContextKey)?.instanceId).toBe(
        activeInstanceId,
      );
      expect(readContextViewDbRow(stateDir, codexContextKey)?.instanceId).toBe(
        activeInstanceId,
      );
    },
    120_000,
  );

  processTest(
    "Scenario 3a: supports visible assistant folder binding and per-assistant override switching after upgrade without losing legacy contexts",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "linger-upgrade-s3a-"));
      cleanups.push(async () => {
        await makeWritableTree(root);
        await rm(root, { recursive: true, force: true });
      });

      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace-grant");
      const contextHostRoot = path.join(root, "node-services-contexts");
      const defaultVisibleRoot = path.join(homeDir, "VisibleAssistants");
      const customFolderA = path.join(homeDir, "CustomFolderA");
      const customFolderB = path.join(homeDir, "CustomFolderB");
      await Promise.all([
        mkdir(defaultVisibleRoot, { recursive: true, mode: 0o750 }),
        mkdir(customFolderA, { recursive: true, mode: 0o750 }),
        mkdir(customFolderB, { recursive: true, mode: 0o750 }),
      ]);

      const computerId = "computer-upgrade-s3a";
      const tenantId = "tenant-upgrade-s3a";
      const ownerActorId = "actor-upgrade-s3a";
      const grantId = "grant-upgrade-s3a";
      const activeInstanceId = "default-s3local111111";

      const localAgentId = "agent-s3-visible";
      const defaultRootAgentId = "agent-s3-default-root";
      const legacyRoomId = "room-s3-legacy";
      const newRoomAId = "room-s3-new-a";
      const newRoomBId = "room-s3-new-b";
      const defaultRootRoomId = "room-s3-default-root";

      const legacyKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: localAgentId,
        roomId: legacyRoomId,
      });
      const newRoomAKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: localAgentId,
        roomId: newRoomAId,
      });
      const newRoomBKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: localAgentId,
        roomId: newRoomBId,
      });
      const defaultRootRoomKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: defaultRootAgentId,
        roomId: defaultRootRoomId,
      });

      await seedLegacyContextViewsDb({
        stateDir,
        intermediateV0120Schema: false,
        rows: [
          {
            tenantId,
            runnerId: computerId,
            agentId: localAgentId,
            workspaceGrantId: grantId,
            executionContextKey: legacyKey,
            runtimeInstanceId: "rt-s3-legacy",
            memoryBody: "s3 local legacy memory\n",
            legacyFileBody: "s3-legacy-preserved",
          },
        ],
      });

      const agyBin = path.join(root, "fake-antigravity");
      await writeFile(
        agyBin,
        fakeAntigravityExecutable({ nodeBin: process.execPath }),
        { mode: 0o700 },
      );

      const teamHub = await startDurableTeamHubServer({
        tenantId,
        ownerActorId,
        computerId,
      });
      teamHub.registerAgent({
        agentId: localAgentId,
        agentName: "S3 Visible Folder Assistant",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "antigravity",
        model: "gemini-4-neon",
        workspaceGrantId: grantId,
        memoryBody: "s3 local legacy memory\n",
      });
      teamHub.registerAgent({
        agentId: defaultRootAgentId,
        agentName: "S3 Default Root Assistant",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "antigravity",
        model: "gemini-4-neon",
        workspaceGrantId: grantId,
        memoryBody: "s3 default root memory\n",
      });
      teamHub.seedPersistedRoomContext({
        agentId: localAgentId,
        roomId: legacyRoomId,
        sessionId: "agy-s3-legacy-sess",
      });

      const nodeServicesPort = await allocateLoopbackPort();
      const stack = await startRealNodeServicesStack({
        teamHubBaseUrl: teamHub.baseUrl,
        contextHostRoot,
        port: nodeServicesPort,
      });

      // Boot Daemon #1 with default visible root + per-assistant override CustomFolderA.
      const daemon1 = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-s3-folder-a",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        enabledRuntimes: ["antigravity"],
        runtimePaths: { antigravity: agyBin },
        assistantWorkspacesInstanceId: activeInstanceId,
        defaultAssistantWorkspaceRoot: defaultVisibleRoot,
        assistantWorkspaceOverrides: {
          [localAgentId]: { custom_path: customFolderA },
        },
      });
      await waitForDaemonReady({
        gateway: stack.gateway,
        daemon: daemon1,
        computerId,
        requiredRuntimes: ["antigravity"],
      });

      // 1. Legacy room resumes in its retained workspace (unbound to visible folder).
      const legacyTurn1 = teamHub.enqueueRoomHumanMessage({
        agentId: localAgentId,
        roomId: legacyRoomId,
        text: "TURN_TOKEN=s3_legacy_1 Resume legacy room under visible workspace config",
      });
      // 2. Brand-new post-upgrade Room A binds to CustomFolderA.
      const newRoomATurn1 = teamHub.enqueueRoomHumanMessage({
        agentId: localAgentId,
        roomId: newRoomAId,
        text: "TURN_TOKEN=s3_new_a_1 Start room A under CustomFolderA",
      });
      // 3. Brand-new post-upgrade room for an assistant without override binds under defaultVisibleRoot.
      const defaultRootTurn1 = teamHub.enqueueRoomHumanMessage({
        agentId: defaultRootAgentId,
        roomId: defaultRootRoomId,
        text: "TURN_TOKEN=s3_default_1 Start room under default visible root",
      });

      const [legacyRes1, newRoomARes1, defaultRootRes1] = await Promise.all([
        waitForRunTerminal({
          teamHub,
          contextKey: legacyTurn1.contextKey,
          runId: legacyTurn1.runId,
          daemon: daemon1,
        }),
        waitForRunTerminal({
          teamHub,
          contextKey: newRoomATurn1.contextKey,
          runId: newRoomATurn1.runId,
          daemon: daemon1,
        }),
        waitForRunTerminal({
          teamHub,
          contextKey: defaultRootTurn1.contextKey,
          runId: defaultRootTurn1.runId,
          daemon: daemon1,
        }),
      ]);
      expect(legacyRes1.status, JSON.stringify(legacyRes1.terminal)).toBe(
        "succeeded",
      );
      expect(newRoomARes1.status, JSON.stringify(newRoomARes1.terminal)).toBe(
        "succeeded",
      );
      expect(
        defaultRootRes1.status,
        JSON.stringify(defaultRootRes1.terminal),
      ).toBe("succeeded");

      const legacyRow = readContextViewDbRow(stateDir, legacyKey);
      expect(legacyRow?.instanceId).toBe(activeInstanceId);
      expect(legacyRow?.visibleWorkspacePath).toBe("");

      const roomARowBeforeSwitch = readContextViewDbRow(stateDir, newRoomAKey);
      expect(roomARowBeforeSwitch?.instanceId).toBe(activeInstanceId);
      expect(
        await canonicalPath(roomARowBeforeSwitch!.visibleWorkspacePath),
      ).toBe(await canonicalPath(customFolderA));

      const defaultRootRow = readContextViewDbRow(stateDir, defaultRootRoomKey);
      expect(defaultRootRow?.instanceId).toBe(activeInstanceId);
      const canonicalDefaultRoot = await canonicalPath(defaultVisibleRoot);
      expect(await canonicalPath(defaultRootRow!.visibleWorkspacePath)).toMatch(
        new RegExp(
          `^${canonicalDefaultRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`,
        ),
      );

      // 4. Switch per-assistant override from CustomFolderA -> CustomFolderB across restart.
      await daemon1.stop();
      const daemon2 = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-s3-folder-b",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        enabledRuntimes: ["antigravity"],
        runtimePaths: { antigravity: agyBin },
        assistantWorkspacesInstanceId: activeInstanceId,
        defaultAssistantWorkspaceRoot: defaultVisibleRoot,
        assistantWorkspaceOverrides: {
          [localAgentId]: { custom_path: customFolderB },
        },
      });
      await waitForDaemonReady({
        gateway: stack.gateway,
        daemon: daemon2,
        computerId,
        requiredRuntimes: ["antigravity"],
      });

      // Existing Room A retains CustomFolderA and resumes cleanly; brand-new Room B binds to CustomFolderB.
      const newRoomATurn2 = teamHub.enqueueRoomHumanMessage({
        agentId: localAgentId,
        roomId: newRoomAId,
        text: "TURN_TOKEN=s3_new_a_2 Continue room A after switching override to FolderB",
      });
      const newRoomBTurn1 = teamHub.enqueueRoomHumanMessage({
        agentId: localAgentId,
        roomId: newRoomBId,
        text: "TURN_TOKEN=s3_new_b_1 Start room B under switched CustomFolderB",
      });
      const [newRoomARes2, newRoomBRes1] = await Promise.all([
        waitForRunTerminal({
          teamHub,
          contextKey: newRoomATurn2.contextKey,
          runId: newRoomATurn2.runId,
          daemon: daemon2,
        }),
        waitForRunTerminal({
          teamHub,
          contextKey: newRoomBTurn1.contextKey,
          runId: newRoomBTurn1.runId,
          daemon: daemon2,
        }),
      ]);
      expect(newRoomARes2.status, JSON.stringify(newRoomARes2.terminal)).toBe(
        "succeeded",
      );
      expect(newRoomBRes1.status, JSON.stringify(newRoomBRes1.terminal)).toBe(
        "succeeded",
      );
      expect(
        await canonicalPath(
          readContextViewDbRow(stateDir, newRoomAKey)!.visibleWorkspacePath,
        ),
      ).toBe(await canonicalPath(customFolderA));
      expect(
        await canonicalPath(
          readContextViewDbRow(stateDir, newRoomBKey)!.visibleWorkspacePath,
        ),
      ).toBe(await canonicalPath(customFolderB));
    },
    120_000,
  );

  processTest(
    "Scenario 3b: strictly fails closed with CONTEXT_VIEW_FAILED / context_conflict for a retained Context View belonging to a foreign non-empty instance",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "linger-upgrade-s3b-"));
      cleanups.push(async () => {
        await makeWritableTree(root);
        await rm(root, { recursive: true, force: true });
      });

      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace-grant");
      const contextHostRoot = path.join(root, "node-services-contexts");

      const computerId = "computer-upgrade-s3b";
      const tenantId = "tenant-upgrade-s3b";
      const ownerActorId = "actor-upgrade-s3b";
      const grantId = "grant-upgrade-s3b";
      const activeInstanceId = "default-s3local111111";
      const foreignInstanceId = "other-home-foreign999";

      const foreignAgentId = "agent-s3-foreign";
      const foreignRoomId = "room-s3-foreign-conflict";
      const foreignKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: foreignAgentId,
        roomId: foreignRoomId,
      });

      await seedLegacyContextViewsDb({
        stateDir,
        intermediateV0120Schema: true,
        rows: [
          {
            tenantId,
            runnerId: computerId,
            agentId: foreignAgentId,
            workspaceGrantId: grantId,
            executionContextKey: foreignKey,
            runtimeInstanceId: "rt-s3-foreign",
            memoryBody: "s3 foreign secret memory\n",
            legacyFileBody: "s3-foreign-secret",
            instanceId: foreignInstanceId,
          },
        ],
      });

      const agyBin = path.join(root, "fake-antigravity");
      await writeFile(
        agyBin,
        fakeAntigravityExecutable({ nodeBin: process.execPath }),
        { mode: 0o700 },
      );

      const teamHub = await startDurableTeamHubServer({
        tenantId,
        ownerActorId,
        computerId,
      });
      teamHub.registerAgent({
        agentId: foreignAgentId,
        agentName: "S3 Foreign Instance Assistant",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "antigravity",
        model: "gemini-4-neon",
        workspaceGrantId: grantId,
        memoryBody: "s3 foreign secret memory\n",
      });
      teamHub.seedPersistedRoomContext({
        agentId: foreignAgentId,
        roomId: foreignRoomId,
        sessionId: "agy-s3-foreign-sess",
      });

      const stack = await startRealNodeServicesStack({
        teamHubBaseUrl: teamHub.baseUrl,
        contextHostRoot,
      });
      const daemon = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-s3b-foreign",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        enabledRuntimes: ["antigravity"],
        runtimePaths: { antigravity: agyBin },
        assistantWorkspacesInstanceId: activeInstanceId,
      });
      await waitForDaemonReady({
        gateway: stack.gateway,
        daemon,
        computerId,
        requiredRuntimes: ["antigravity"],
      });

      const foreignTurn = teamHub.enqueueRoomHumanMessage({
        agentId: foreignAgentId,
        roomId: foreignRoomId,
        text: "TURN_TOKEN=s3_foreign_must_fail Attempt foreign cross-instance resume",
      });
      const foreignRes = await waitForRunTerminal({
        teamHub,
        contextKey: foreignTurn.contextKey,
        runId: foreignTurn.runId,
        daemon,
      });

      expect(foreignRes.status).toBe("failed");
      expect(foreignRes.terminal).toMatchObject({
        type: "failed",
        failure: {
          detail:
            "stage=context_view; code=CONTEXT_VIEW_FAILED; reason=context_conflict",
        },
      });
      expect(daemon.getStderr()).toContain("belongs to another instance");
      // Foreign row must remain untouched and zero messages committed for foreignRoomId.
      expect(readContextViewDbRow(stateDir, foreignKey)?.instanceId).toBe(
        foreignInstanceId,
      );
      expect(
        teamHub.committedMessages.filter((m) => m.roomId === foreignRoomId),
      ).toEqual([]);
      const foreignWs = legacyContextWorkspacePath(
        path.join(stateDir, "context-views"),
        foreignKey,
      );
      expect(await readWorkspaceRuntimeRecords(foreignWs)).toEqual([]);
    },
    120_000,
  );

  processTest(
    "Scenario 4 (#1999): isolates heterogeneous Runtime readiness so ready Codex resumes immediately while Antigravity is still backfilling, then delivers Antigravity once ready",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "linger-upgrade-s4-"));
      cleanups.push(async () => {
        await makeWritableTree(root);
        await rm(root, { recursive: true, force: true });
      });

      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace-grant");
      const contextHostRoot = path.join(root, "node-services-contexts");
      const agyProbeReleaseFile = path.join(root, "release-agy-probe");

      const computerId = "computer-upgrade-s4";
      const tenantId = "tenant-upgrade-s4";
      const ownerActorId = "actor-upgrade-s4";
      const grantId = "grant-upgrade-s4";
      const activeInstanceId = "default-s4hetero5566";

      const codexAgentId = "agent-s4-codex";
      const agyAgentId = "agent-s4-agy";
      const codexRoomId = "room-s4-codex";
      const agyRoomId = "room-s4-agy";
      const codexThreadId = "codex-thr-s4-retained";
      const agySessionId = "agy-sess-s4-retained";

      const codexKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: codexAgentId,
        roomId: codexRoomId,
      });
      const agyKey = encodeExecutionContextRef({
        kind: "meta",
        agentId: agyAgentId,
        roomId: agyRoomId,
      });

      await seedLegacyContextViewsDb({
        stateDir,
        intermediateV0120Schema: false,
        rows: [
          {
            tenantId,
            runnerId: computerId,
            agentId: codexAgentId,
            workspaceGrantId: grantId,
            executionContextKey: codexKey,
            runtimeInstanceId: "rt-s4-codex",
            memoryBody: "s4 codex legacy memory\n",
            legacyFileBody: "s4-codex-legacy",
          },
          {
            tenantId,
            runnerId: computerId,
            agentId: agyAgentId,
            workspaceGrantId: grantId,
            executionContextKey: agyKey,
            runtimeInstanceId: "rt-s4-agy",
            memoryBody: "s4 agy legacy memory\n",
            legacyFileBody: "s4-agy-legacy",
          },
        ],
      });

      // Antigravity blocks its discovery probe until `agyProbeReleaseFile` appears;
      // Codex is ready immediately on startup via preferred_runtime="codex".
      const agyBin = path.join(root, "fake-antigravity-delayed");
      const codexBin = path.join(root, "fake-codex-ready");
      await Promise.all([
        writeFile(
          agyBin,
          fakeAntigravityExecutable({
            nodeBin: process.execPath,
            probeGateFile: agyProbeReleaseFile,
          }),
          { mode: 0o700 },
        ),
        writeFile(codexBin, fakeCodexExecutable(process.execPath), {
          mode: 0o700,
        }),
      ]);

      const teamHub = await startDurableTeamHubServer({
        tenantId,
        ownerActorId,
        computerId,
      });
      teamHub.registerAgent({
        agentId: codexAgentId,
        agentName: "S4 Ready Codex",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "codex",
        model: "codex-default",
        workspaceGrantId: grantId,
        memoryBody: "s4 codex legacy memory\n",
      });
      teamHub.registerAgent({
        agentId: agyAgentId,
        agentName: "S4 Delayed Antigravity",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "antigravity",
        model: "gemini-4-neon",
        workspaceGrantId: grantId,
        memoryBody: "s4 agy legacy memory\n",
      });
      teamHub.seedPersistedRoomContext({
        agentId: codexAgentId,
        roomId: codexRoomId,
        sessionId: codexThreadId,
      });
      teamHub.seedPersistedRoomContext({
        agentId: agyAgentId,
        roomId: agyRoomId,
        sessionId: agySessionId,
      });

      const stack = await startRealNodeServicesStack({
        teamHubBaseUrl: teamHub.baseUrl,
        contextHostRoot,
      });

      const daemon = await spawnRealDaemon({
        root,
        binarySubdir: "daemon-s4",
        stateDir,
        homeDir,
        workspaceDir,
        computerId,
        tenantId,
        ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        enabledRuntimes: ["codex", "antigravity"],
        preferredRuntime: "codex",
        runtimePaths: { codex: codexBin, antigravity: agyBin },
        assistantWorkspacesInstanceId: activeInstanceId,
      });

      // Wait until Codex is ready while Antigravity is still blocked in backfill.
      await waitForDaemonReady({
        gateway: stack.gateway,
        daemon,
        computerId,
        requiredRuntimes: ["codex"],
      });
      expect(
        stack.gateway.runtimeModels(computerId, "antigravity") ?? [],
      ).toEqual([]);

      // Queue Codex resume turn while Antigravity is NOT ready yet; Codex must
      // complete immediately without being blocked by Antigravity backfill.
      const codexTurn = teamHub.enqueueRoomHumanMessage({
        agentId: codexAgentId,
        roomId: codexRoomId,
        text: "TURN_TOKEN=s4_codex_fast Codex resumes while Antigravity is still unavailable",
      });
      const codexRes = await waitForRunTerminal({
        teamHub,
        contextKey: codexTurn.contextKey,
        runId: codexTurn.runId,
        daemon,
      });
      expect(
        codexRes.status,
        `Codex failed while Antigravity unready: ${JSON.stringify(codexRes.terminal)}\ndaemon=${daemon.getStderr()}`,
      ).toBe("succeeded");
      // Confirm Antigravity was STILL unready when Codex finished!
      expect(
        stack.gateway.runtimeModels(computerId, "antigravity") ?? [],
      ).toEqual([]);

      // Queue Antigravity resume turn BEFORE releasing its backfill gate, then
      // release the gate so the daemon publishes live `antigravity: ready`
      // diagnostics and wakes the deferred context restore without manual retry.
      const agyTurn = teamHub.enqueueRoomHumanMessage({
        agentId: agyAgentId,
        roomId: agyRoomId,
        text: "TURN_TOKEN=s4_agy_after_backfill Antigravity resumes once ready",
      });

      // Wait briefly to ensure Antigravity enters deferred/waiting state while unready.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(
        teamHub.committedMessages.filter((m) => m.roomId === agyRoomId),
      ).toEqual([]);

      // Release Antigravity's backfill probe.
      await writeFile(agyProbeReleaseFile, "ready\n", { mode: 0o600 });
      await waitForDaemonReady({
        gateway: stack.gateway,
        daemon,
        computerId,
        requiredRuntimes: ["codex", "antigravity"],
      });

      const agyRes = await waitForRunTerminal({
        teamHub,
        contextKey: agyTurn.contextKey,
        runId: agyTurn.runId,
        daemon,
        timeoutMs: 35_000,
      });
      expect(
        agyRes.status,
        `Antigravity failed after backfill became ready: ${JSON.stringify(agyRes.terminal)}\ndaemon=${daemon.getStderr()}`,
      ).toBe("succeeded");

      // Confirm exact single delivery for both Codex and Antigravity.
      expect(
        teamHub.committedMessages
          .filter((m) => m.roomId === codexRoomId)
          .map((m) => m.text),
      ).toEqual([
        `codex-ok thread=${codexThreadId} token=s4_codex_fast legacy=s4-codex-legacy`,
      ]);
      expect(
        teamHub.committedMessages
          .filter((m) => m.roomId === agyRoomId)
          .map((m) => m.text),
      ).toEqual([
        `agy-ok session=${agySessionId} token=s4_agy_after_backfill legacy=s4-agy-legacy`,
      ]);
      expect(daemon.getStderr()).not.toContain("CONTEXT_VIEW_FAILED");
      expect(daemon.getStderr()).not.toContain("context_conflict");
    },
    120_000,
  );
});
