import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  cleanupP0DaemonBuild,
  ensureP0FullStackBinaries,
  type PrebuiltP0FullStackBinaries,
} from "./p0-daemon-build.js";
import {
  RealPostgresCluster,
  RealUpgradeResumeStack,
} from "./real-teamhub-e2e-harness.js";

const runGoLocalDaemonE2E =
  process.env.LINGER_GO_LOCAL_DAEMON_TEST === "1" &&
  process.platform !== "win32";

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

/**
 * Mirrors Go's `workspace.runtimeHomeDigest` (`json.Marshal(RuntimeHomeIdentity)`):
 * field order MUST match Go struct declaration:
 * `tenant_id`, `owner_actor_id`, `agent_id`, `scope_id`, `provider_type`.
 */
const computeRuntimeHomeDir = (input: {
  readonly stateDir: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly agentId: string;
  readonly executionContextKey: string;
  readonly providerType: "antigravity" | "codex";
}): string => {
  const payload = JSON.stringify({
    tenant_id: input.tenantId,
    owner_actor_id: input.ownerActorId,
    agent_id: input.agentId,
    scope_id: input.executionContextKey,
    provider_type: input.providerType,
  });
  const digest = createHash("sha256").update(payload).digest("hex");
  return path.join(input.stateDir, "runtime-homes", input.providerType, digest);
};

interface LegacyContextViewSeed {
  readonly tenantId: string;
  readonly runnerId: string;
  readonly agentId: string;
  readonly workspaceGrantId: string;
  readonly executionContextKey: string;
  readonly runtimeInstanceId: string;
  readonly viewDigest: string;
  readonly instanceId?: string;
  readonly legacyNoteContent: string;
}

type LegacySqliteLayout =
  | "v0.11.0-no-instance-column"
  | "v0.12.0-empty-instance-rows";

/**
 * Seeds genuine on-disk pre-v0.12.0 daemon Context View state matching
 * `apps/computer/local-daemon/internal/linger/context/view_store.go`:
 *  - SQLite `context-views.sqlite` (either v0.11.0 table without `instance_id`
 *    column or intermediate v0.12.0 table with empty/foreign `instance_id` rows)
 *  - Retained `context-views/<hash>/workspace/playground/legacy-note.txt`
 */
const seedLegacyDaemonContextViews = async (input: {
  readonly stateDir: string;
  readonly layout: LegacySqliteLayout;
  readonly rows: readonly LegacyContextViewSeed[];
}): Promise<void> => {
  const viewsRoot = path.join(input.stateDir, "context-views");
  await mkdir(viewsRoot, { recursive: true, mode: 0o700 });
  const dbPath = path.join(input.stateDir, "context-views.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE context_views_v3 (
        execution_context_key TEXT PRIMARY KEY,
        view_json TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        ready INTEGER NOT NULL CHECK (ready IN (0,1)),
        pending_projection_json TEXT
      ) STRICT;
    `);
    db.exec(`
      CREATE TABLE shared_task_scopes (
        execution_context_key TEXT PRIMARY KEY,
        scope_json TEXT NOT NULL
      ) STRICT;
    `);
    db.exec(`
      CREATE TABLE shared_task_links (
        execution_context_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        link_path TEXT NOT NULL,
        target_path TEXT NOT NULL,
        PRIMARY KEY (execution_context_key, task_id)
      ) STRICT;
    `);
    if (input.layout === "v0.12.0-empty-instance-rows") {
      db.exec(
        "ALTER TABLE context_views_v3 ADD COLUMN instance_id TEXT NOT NULL DEFAULT '';",
      );
      db.exec(`
        CREATE TABLE assistant_visible_workspaces (
          execution_context_key TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          visible_workspace_path TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'bound' CHECK (status IN ('pending', 'bound')),
          created_at_ms INTEGER NOT NULL
        ) STRICT;
      `);
    }

    for (const row of input.rows) {
      const wsPath = legacyContextWorkspacePath(
        viewsRoot,
        row.executionContextKey,
      );
      await mkdir(path.join(wsPath, "memory"), {
        recursive: true,
        mode: 0o700,
      });
      await mkdir(path.join(wsPath, "playground"), {
        recursive: true,
        mode: 0o700,
      });
      const legacyMemBody = "# Legacy Memory v0.11.0\n";
      const memDigest = createHash("sha256")
        .update(legacyMemBody, "utf8")
        .digest("hex");
      await writeFile(path.join(wsPath, "memory", "MEMORY.md"), legacyMemBody, {
        mode: 0o400,
      });
      await writeFile(
        path.join(wsPath, "playground", "legacy-note.txt"),
        row.legacyNoteContent,
        { mode: 0o600 },
      );

      const viewJson = JSON.stringify({
        tenant_id: row.tenantId,
        runner_id: row.runnerId,
        agent_id: row.agentId,
        workspace_grant_id: row.workspaceGrantId,
        execution_context_key: row.executionContextKey,
        runtime_instance_id: row.runtimeInstanceId,
        view_digest: row.viewDigest,
        mappings: [
          {
            kind: "memory",
            target_path: "memory",
            access: "read_only",
            files: [
              {
                relative_path: "MEMORY.md",
                media_type: "text/markdown",
                size_bytes: Buffer.byteLength(legacyMemBody, "utf8"),
                sha256: memDigest,
              },
            ],
          },
        ],
      });

      if (input.layout === "v0.12.0-empty-instance-rows") {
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

/**
 * Seeds authentic historical runtime-home session files at the EXACT paths and
 * schemas parsed by Go `runtimehistory.InspectAntigravity` and
 * `runtimehistory.Inspect` (`workspace.PrepareAntigravityRuntimeHome` and
 * `workspace.PrepareCodexRuntimeHome`):
 *  - Antigravity: `<runtimeHome>/gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl`
 *  - Codex:       `<runtimeHome>/sessions/2026/12/22/rollout-2026-12-22T00-00-00-<threadId>.jsonl`
 */
const seedLegacyRuntimeHome = async (input: {
  readonly stateDir: string;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly agentId: string;
  readonly executionContextKey: string;
  readonly providerType: "antigravity" | "codex";
  readonly sessionId: string;
  readonly legacyHistoryFact: string;
}): Promise<string> => {
  const homeDir = computeRuntimeHomeDir(input);
  if (input.providerType === "antigravity") {
    const appDataDir = path.join(homeDir, "gemini", "antigravity-cli");
    const logsDir = path.join(
      appDataDir,
      "brain",
      input.sessionId,
      ".system_generated",
      "logs",
    );
    await mkdir(logsDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(appDataDir, "settings.json"),
      JSON.stringify({ selectedAuthType: "oauth-personal" }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(appDataDir, "installation_id"),
      "legacy-v0110-agy-install-id\n",
      { mode: 0o600 },
    );
    const transcriptLines = [
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        step_index: 0,
        created_at: "2026-12-22T00:00:00Z",
        content: "init",
      }),
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 1,
        created_at: "2026-12-22T00:00:01Z",
        content: "Pre-v0.12.0 legacy Antigravity prompt",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-12-22T00:00:02Z",
        content: input.legacyHistoryFact,
      }),
    ].join("\n");
    await writeFile(
      path.join(logsDir, "transcript.jsonl"),
      `${transcriptLines}\n`,
      { mode: 0o600 },
    );
  } else {
    const sessionsDayDir = path.join(homeDir, "sessions", "2026", "12", "22");
    await mkdir(sessionsDayDir, { recursive: true, mode: 0o700 });
    const rolloutLines = [
      JSON.stringify({
        timestamp: "2026-12-22T00:00:00Z",
        type: "session_meta",
        payload: {
          id: input.sessionId,
          timestamp: "2026-12-22T00:00:00Z",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T00:00:01Z",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-legacy-0" },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T00:00:02Z",
        type: "event_msg",
        payload: { type: "agent_message", message: input.legacyHistoryFact },
      }),
      JSON.stringify({
        timestamp: "2026-12-22T00:00:03Z",
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-legacy-0" },
      }),
    ].join("\n");
    await writeFile(
      path.join(
        sessionsDayDir,
        `rollout-2026-12-22T00-00-00-${input.sessionId}.jsonl`,
      ),
      `${rolloutLines}\n`,
      { mode: 0o600 },
    );
  }
  return homeDir;
};

const readContextViewDbRow = (
  stateDir: string,
  executionContextKey: string,
): {
  readonly instanceId: string;
  readonly workspacePath: string;
  readonly viewDigest: string;
} | null => {
  const dbPath = path.join(stateDir, "context-views.sqlite");
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(
        `SELECT instance_id, workspace_path, view_json
         FROM context_views_v3
         WHERE execution_context_key = ?
         LIMIT 1`,
      )
      .get(executionContextKey) as
      | {
          instance_id: string;
          workspace_path: string;
          view_json: string;
        }
      | undefined;
    if (!row) return null;
    const parsedView = JSON.parse(row.view_json) as { view_digest?: string };
    return {
      instanceId: row.instance_id,
      workspacePath: row.workspace_path,
      viewDigest: parsedView.view_digest ?? "",
    };
  } finally {
    db.close();
  }
};

const readVisibleBindingsDb = (
  stateDir: string,
  executionContextKey: string,
): {
  readonly visibleFolder: string;
  readonly status: string;
} | null => {
  const dbPath = path.join(stateDir, "context-views.sqlite");
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tableExists = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name='assistant_visible_workspaces'`,
      )
      .get();
    if (!tableExists) return null;
    const row = db
      .prepare(
        `SELECT visible_workspace_path, status
         FROM assistant_visible_workspaces
         WHERE execution_context_key = ? AND status = 'bound'
         LIMIT 1`,
      )
      .get(executionContextKey) as
      | { visible_workspace_path: string; status: string }
      | undefined;
    if (!row) return null;
    return {
      visibleFolder: row.visible_workspace_path,
      status: row.status,
    };
  } finally {
    db.close();
  }
};

/**
 * Python helper that executes `teamhub message send --content <reply>` inside
 * a real PTY (`pty.openpty()`), matching how real CLIs invoke the TeamHub CLI.
 */
const PTY_TEAMHUB_SEND_PY_RUNNER = `
import os, pty, select, subprocess, sys
reply = sys.argv[1]
master, slave = pty.openpty()
proc = subprocess.Popen(["teamhub", "message", "send", "--content", reply], stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
out = bytearray()
while True:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            out.extend(chunk)
        except OSError:
            break
    elif proc.poll() is not None:
        break
os.close(master)
code = proc.wait()
sys.stdout.write(out.decode("utf-8", errors="replace"))
sys.exit(code)
`;

interface RuntimeExecutionRecord {
  readonly runtime: "antigravity" | "codex";
  readonly method: string;
  readonly sessionMode: "new" | "resume" | "none";
  readonly sessionId: string;
  readonly cwd: string;
  readonly agentMemoryContent: string;
  readonly legacyContent: string;
  readonly runtimeHomeDir: string;
  readonly runtimeHomeHistory: readonly string[];
  readonly turnToken?: string;
  readonly turnTokens?: readonly string[];
  readonly promptText?: string;
}

const readRuntimeRecordsFile = (filePath: string): RuntimeExecutionRecord[] => {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  return raw
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RuntimeExecutionRecord);
};

const readRuntimeRecords = (
  workspaceDir: string,
  runtimeHomeRecordPath?: string,
): RuntimeExecutionRecord[] => {
  const fromPlayground = readRuntimeRecordsFile(
    path.join(workspaceDir, "playground", "e2e-runtime-records.jsonl"),
  );
  if (fromPlayground.length > 0) return fromPlayground;
  return runtimeHomeRecordPath
    ? readRuntimeRecordsFile(runtimeHomeRecordPath)
    : [];
};

interface TurnHoldSpec {
  readonly matchToken: string;
  readonly startedFileName: string;
  readonly releaseFile: string;
  readonly timeoutMs?: number;
}

/**
 * Executable Node script speaking the real Antigravity ACP JSON-RPC protocol:
 *  - Reads & appends native Antigravity transcripts at
 *    `<gemini-dir>/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript.jsonl`
 *    using the exact `USER_INPUT` / `PLANNER_RESPONSE` schema recognized by
 *    Go `runtimehistory.InspectAntigravity`.
 *  - `session/new` ALWAYS mints a fresh globally unique UUID-suffixed session ID
 *    so it can NEVER collide with any pre-seeded or previous session ID (P1-2).
 *  - When `requireSeededRuntimeHome` is true, `session/resume` FAILS CLOSED with
 *    a JSON-RPC error if the native transcript file is absent!
 *  - When `probeGateFile` is configured (Scenario 4), blocks `initialize` until
 *    the gate file exists, and FAILS CLOSED (exit 1) on timeout — NEVER silently proceeding!
 *  - Delivers every reply through real `teamhub message send` inside a PTY.
 */
const fakeAntigravityExecutable = (
  nodeBin: string,
  options?: {
    readonly probeGateFile?: string;
    readonly probeGateTimeoutMs?: number;
    readonly requireSeededRuntimeHome?: boolean;
    readonly turnHolds?: readonly TurnHoldSpec[];
  },
): string => `#!/bin/sh
exec ${JSON.stringify(nodeBin)} -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
if (args[0] === "--version") {
  process.stdout.write("1.6.2\\n");
  process.exit(0);
}

const parseArgValue = (flag) => {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  for (const arg of args) {
    if (arg.startsWith(flag + "=")) return arg.slice(flag.length + 1);
  }
  return "";
};

const probeGateFile = ${JSON.stringify(options?.probeGateFile ?? "")};
const probeGateTimeoutMs = ${JSON.stringify(options?.probeGateTimeoutMs ?? 30000)};
const requireSeededRuntimeHome = ${JSON.stringify(options?.requireSeededRuntimeHome === true)};
const turnHolds = ${JSON.stringify(options?.turnHolds ?? [])};

const waitForFileFailClosed = (gateFile, timeoutMs, label) => {
  if (!gateFile) return;
  const deadline = Date.now() + timeoutMs;
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  while (!fs.existsSync(gateFile)) {
    if (Date.now() >= deadline) {
      process.stderr.write(label + " timed out fail-closed: " + gateFile + "\\n");
      process.exit(1);
    }
    Atomics.wait(ia, 0, 0, 50);
  }
};

const waitForProbeGateFailClosed = () =>
  waitForFileFailClosed(probeGateFile, probeGateTimeoutMs, "antigravity probe gate");

const resolveAppDataDir = () => {
  const geminiDir = parseArgValue("--gemini-dir");
  if (geminiDir) return path.join(geminiDir, "antigravity-cli");
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) return process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (process.env.ANTIGRAVITY_HOME) return process.env.ANTIGRAVITY_HOME;
  return path.join(process.env.HOME || ".", ".gemini", "antigravity-cli");
};

const appDataDir = resolveAppDataDir();

const primaryTranscriptPath = (sid) =>
  path.join(appDataDir, "brain", sid, ".system_generated", "logs", "transcript.jsonl");

const fallbackTranscriptPath = (sid, cwd) =>
  path.join(cwd || process.cwd(), "playground", ".agy-brain", sid, ".system_generated", "logs", "transcript.jsonl");

const readTranscriptFile = (file) => {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8").trim();
  if (!raw) return [];
  const facts = [];
  for (const line of raw.split(/\\r?\\n/)) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line);
    if (parsed.type === "PLANNER_RESPONSE" && typeof parsed.content === "string" && parsed.content.trim()) {
      facts.push(parsed.content.trim());
    }
  }
  return facts;
};

const readSessionHistory = (sid, cwd) => {
  const primary = readTranscriptFile(primaryTranscriptPath(sid));
  if (primary !== null || requireSeededRuntimeHome) return primary;
  return readTranscriptFile(fallbackTranscriptPath(sid, cwd));
};

const countLines = (file) => {
  if (!fs.existsSync(file)) return 0;
  const raw = fs.readFileSync(file, "utf8").trim();
  return raw ? raw.split(/\\r?\\n/).filter(Boolean).length : 0;
};

const appendTranscriptToFile = (file, userContent, plannerContent) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const baseStep = countLines(file);
  const now = new Date().toISOString();
  const lines = [
    JSON.stringify({ type: "USER_INPUT", step_index: baseStep, created_at: now, content: userContent }),
    JSON.stringify({ type: "PLANNER_RESPONSE", step_index: baseStep + 1, created_at: now, content: plannerContent }),
  ].join("\\n") + "\\n";
  fs.appendFileSync(file, lines, { mode: 0o600 });
};

const appendSessionHistory = (sid, userContent, plannerContent, cwd) => {
  try {
    appendTranscriptToFile(primaryTranscriptPath(sid), userContent, plannerContent);
  } catch (err) {
    if (
      requireSeededRuntimeHome ||
      !(err && (err.code === "EACCES" || err.code === "EPERM" || err.code === "EROFS"))
    ) {
      throw err;
    }
    appendTranscriptToFile(fallbackTranscriptPath(sid, cwd), userContent, plannerContent);
  }
};

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const readTrimmed = (p) => {
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};
const appendRecord = (cwd, rec) => {
  // Never log daemon startup model-catalog probes that run in operation-tmp.
  if (appDataDir.includes("operation-tmp") || (cwd && cwd.includes("operation-tmp"))) {
    return;
  }
  const line = JSON.stringify(rec) + "\\n";
  if (cwd) {
    try {
      const pgDir = path.join(cwd, "playground");
      fs.mkdirSync(pgDir, { recursive: true });
      fs.appendFileSync(path.join(pgDir, "e2e-runtime-records.jsonl"), line, { mode: 0o600 });
    } catch {}
  }
  try {
    const brainDir = path.join(appDataDir, "brain");
    fs.mkdirSync(brainDir, { recursive: true });
    fs.appendFileSync(path.join(brainDir, "e2e-runtime-records.jsonl"), line, { mode: 0o600 });
  } catch {}
};
const extractPromptText = (prompt) => {
  if (typeof prompt === "string") return prompt;
  if (!Array.isArray(prompt)) return JSON.stringify(prompt || "");
  return prompt.map((item) => (item && typeof item.text === "string" ? item.text : "")).join("\\n");
};

let seq = 0;
let turnCount = 0;
let activeCwd = process.cwd();
let activeSessionId = "agy-uninitialized-" + process.pid;
let activeSessionMode = "none";
const sessionResult = (sid) => ({
  sessionId: sid,
  configOptions: [
    {
      id: "model",
      category: "model",
      currentValue: "agy-default",
      options: [{ value: "agy-default", name: "Antigravity default" }],
    },
    {
      id: "thought_level",
      category: "thought_level",
      currentValue: "medium",
      options: [{ value: "medium", name: "Medium" }],
    },
  ],
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    waitForProbeGateFailClosed();
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        agentInfo: { name: "antigravity-e2e", version: "1.6.2" },
      },
    });
    return;
  }
  if (req.method === "session/new") {
    seq += 1;
    // Always mint a fresh globally unique session ID — NEVER collide with any prior/seeded ID (P1-2).
    activeSessionId = "agy-new-" + process.pid + "-" + seq + "-" + crypto.randomUUID().slice(0, 8);
    activeSessionMode = "new";
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    appendSessionHistory(activeSessionId, "session/new", "created-new-session", activeCwd);
    appendRecord(activeCwd, {
      runtime: "antigravity",
      method: "session/new",
      sessionMode: activeSessionMode,
      sessionId: activeSessionId,
      cwd: activeCwd,
      agentMemoryContent: readTrimmed(path.join(activeCwd, "agent-memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
      runtimeHomeDir: appDataDir,
      runtimeHomeHistory: readSessionHistory(activeSessionId, activeCwd) || [],
    });
    send({ jsonrpc: "2.0", id: req.id, result: sessionResult(activeSessionId) });
    return;
  }
  if (req.method === "session/resume" || req.method === "session/load") {
    activeSessionId = (req.params && req.params.sessionId) || activeSessionId;
    activeSessionMode = "resume";
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    const history = readSessionHistory(activeSessionId, activeCwd);
    if (requireSeededRuntimeHome && history === null) {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: -32004,
          message: "Legacy Antigravity native transcript missing: " + primaryTranscriptPath(activeSessionId),
        },
      });
      return;
    }
    appendRecord(activeCwd, {
      runtime: "antigravity",
      method: req.method,
      sessionMode: activeSessionMode,
      sessionId: activeSessionId,
      cwd: activeCwd,
      agentMemoryContent: readTrimmed(path.join(activeCwd, "agent-memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
      runtimeHomeDir: appDataDir,
      runtimeHomeHistory: history || [],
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
    const allTokens = [];
    const tokenRe = /TURN_TOKEN=([A-Za-z0-9_-]+)/g;
    let tm;
    while ((tm = tokenRe.exec(promptText)) !== null) allTokens.push(tm[1]);
    const token = allTokens[0] || ("turn-" + turnCount);
    const allFacts = [];
    const factRe = /RECORD_FACT=([A-Za-z0-9_-]+)/g;
    let fm;
    while ((fm = factRe.exec(promptText)) !== null) allFacts.push(fm[1]);
    for (const hold of turnHolds) {
      if (allTokens.includes(hold.matchToken)) {
        const startedPath = path.join(activeCwd, "playground", hold.startedFileName);
        fs.mkdirSync(path.join(activeCwd, "playground"), { recursive: true });
        fs.writeFileSync(startedPath, "started\\n", { mode: 0o600 });
        waitForFileFailClosed(hold.releaseFile, hold.timeoutMs || 30000, "antigravity turn hold " + hold.matchToken);
      }
    }
    const historyBefore = readSessionHistory(sid, activeCwd) || [];
    const legacy = readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt"));
    const agentMemory = readTrimmed(path.join(activeCwd, "agent-memory", "MEMORY.md"));
    for (const fact of allFacts) {
      appendSessionHistory(sid, "prompt:" + token, fact, activeCwd);
    }
    try {
      fs.mkdirSync(path.join(activeCwd, "playground"), { recursive: true });
      fs.writeFileSync(
        path.join(activeCwd, "playground", "agy-turn-" + token + ".txt"),
        "session=" + sid + " token=" + token + "\\n",
        { mode: 0o600 },
      );
    } catch {}
    appendRecord(activeCwd, {
      runtime: "antigravity",
      method: "session/prompt",
      sessionMode: activeSessionMode,
      sessionId: sid,
      cwd: activeCwd,
      agentMemoryContent: agentMemory,
      legacyContent: legacy,
      runtimeHomeDir: appDataDir,
      runtimeHomeHistory: historyBefore,
      turnToken: token,
      turnTokens: allTokens.length > 0 ? allTokens : [token],
      promptText,
    });
    const replyText =
      "agy-ok mode=" + activeSessionMode +
      " session=" + sid +
      " token=" + token +
      (allTokens.length > 1 ? " tokens=" + allTokens.join(",") : "") +
      (legacy ? " legacy=" + legacy : "") +
      (historyBefore.length > 0 ? " hist=" + historyBefore.join(",") : "") +
      (agentMemory ? " mem=" + agentMemory.replace(/\\s+/g, " ").slice(0, 140) : "");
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
 * Executable Node script speaking the real Codex app-server protocol:
 *  - Reads & appends native Codex rollout files under
 *    `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-...-<threadId>.jsonl`
 *    starting with the exact `session_meta` header and `event_msg` records
 *    recognized by Go `runtimehistory.Inspect`.
 *  - `thread/start` ALWAYS mints a fresh globally unique UUID-suffixed thread ID
 *    so it can NEVER collide with any pre-seeded or previous thread ID (P1-2).
 *  - When `requireSeededRuntimeHome` is true, `thread/resume` FAILS CLOSED with
 *    a JSON-RPC error if the native rollout file or its `session_meta` header
 *    is missing in `$CODEX_HOME/sessions/`.
 *  - Delivers every reply through real `teamhub message send` inside a PTY.
 */
const fakeCodexExecutable = (
  nodeBin: string,
  options?: { readonly requireSeededRuntimeHome?: boolean },
): string => `#!/bin/sh
exec ${JSON.stringify(nodeBin)} -e '
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.179.0\\n");
  process.exit(0);
}

const requireSeededRuntimeHome = ${JSON.stringify(options?.requireSeededRuntimeHome === true)};
const codexHome = process.env.CODEX_HOME || path.join(process.env.HOME || ".", ".codex");
const sessionsDir = path.join(codexHome, "sessions");

const findRolloutFile = (tid) => {
  if (!fs.existsSync(sessionsDir)) return null;
  const suffix = "-" + tid + ".jsonl";
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = walk(full);
        if (hit) return hit;
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        return full;
      }
    }
    return null;
  };
  return walk(sessionsDir);
};

const defaultRolloutFile = (tid) =>
  path.join(sessionsDir, "2026", "12", "22", "rollout-2026-12-22T00-00-00-" + tid + ".jsonl");

const readThreadHistory = (tid) => {
  const file = findRolloutFile(tid);
  if (!file) return null;
  const raw = fs.readFileSync(file, "utf8").trim();
  if (!raw) return null;
  const lines = raw.split(/\\r?\\n/).filter(Boolean).map((line) => JSON.parse(line));
  if (
    lines.length === 0 ||
    lines[0].type !== "session_meta" ||
    !lines[0].payload ||
    lines[0].payload.id !== tid
  ) {
    return null;
  }
  const facts = [];
  for (const item of lines.slice(1)) {
    if (
      item.type === "event_msg" &&
      item.payload &&
      item.payload.type === "agent_message" &&
      typeof item.payload.message === "string" &&
      item.payload.message.trim()
    ) {
      facts.push(item.payload.message.trim());
    }
  }
  return facts;
};

const ensureRolloutInitialized = (tid) => {
  const existing = findRolloutFile(tid);
  if (existing) return existing;
  const file = defaultRolloutFile(tid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    file,
    JSON.stringify({ timestamp: now, type: "session_meta", payload: { id: tid, timestamp: now } }) + "\\n",
    { mode: 0o600 },
  );
  return file;
};

const appendThreadHistory = (tid, turnId, message) => {
  const file = ensureRolloutInitialized(tid);
  const now = new Date().toISOString();
  const lines = [
    JSON.stringify({ timestamp: now, type: "event_msg", payload: { type: "task_started", turn_id: turnId } }),
    JSON.stringify({ timestamp: now, type: "event_msg", payload: { type: "agent_message", message } }),
    JSON.stringify({ timestamp: now, type: "event_msg", payload: { type: "task_complete", turn_id: turnId } }),
  ].join("\\n") + "\\n";
  fs.appendFileSync(file, lines, { mode: 0o600 });
};

const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const readTrimmed = (p) => {
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};
const appendRecord = (cwd, rec) => {
  if (codexHome.includes("operation-tmp") || (cwd && cwd.includes("operation-tmp"))) {
    return;
  }
  const line = JSON.stringify(rec) + "\\n";
  if (cwd) {
    try {
      const pgDir = path.join(cwd, "playground");
      fs.mkdirSync(pgDir, { recursive: true });
      fs.appendFileSync(path.join(pgDir, "e2e-runtime-records.jsonl"), line, { mode: 0o600 });
    } catch {}
  }
  try {
    fs.mkdirSync(codexHome, { recursive: true });
    fs.appendFileSync(path.join(codexHome, "e2e-runtime-records.jsonl"), line, { mode: 0o600 });
  } catch {}
};
const extractInputText = (input) => {
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return JSON.stringify(input || "");
  return input.map((item) => (item && typeof item.text === "string" ? item.text : "")).join("\\n");
};

let seq = 0;
let turnCount = 0;
let activeCwd = process.cwd();
let activeThreadId = "codex-uninitialized-" + process.pid;
let activeSessionMode = "none";
const loadedThreads = new Set();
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
    // Always mint a fresh globally unique thread ID — NEVER collide with any prior/seeded ID (P1-2).
    activeThreadId = "codex-new-" + process.pid + "-" + seq + "-" + crypto.randomUUID().slice(0, 8);
    activeSessionMode = "new";
    loadedThreads.add(activeThreadId);
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    appendThreadHistory(activeThreadId, "turn-init-" + seq, "created-new-thread");
    appendRecord(activeCwd, {
      runtime: "codex",
      method: "thread/start",
      sessionMode: activeSessionMode,
      sessionId: activeThreadId,
      cwd: activeCwd,
      agentMemoryContent: readTrimmed(path.join(activeCwd, "agent-memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
      runtimeHomeDir: codexHome,
      runtimeHomeHistory: readThreadHistory(activeThreadId) || [],
    });
    send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: activeThreadId } } });
    return;
  }
  if (req.method === "thread/resume") {
    activeThreadId = (req.params && req.params.threadId) || activeThreadId;
    activeSessionMode = "resume";
    loadedThreads.add(activeThreadId);
    if (req.params && typeof req.params.cwd === "string" && req.params.cwd) {
      activeCwd = req.params.cwd;
    }
    const history = readThreadHistory(activeThreadId);
    if (requireSeededRuntimeHome && history === null) {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32004, message: "Legacy Codex native rollout missing: " + activeThreadId + " in " + sessionsDir },
      });
      return;
    }
    appendRecord(activeCwd, {
      runtime: "codex",
      method: "thread/resume",
      sessionMode: activeSessionMode,
      sessionId: activeThreadId,
      cwd: activeCwd,
      agentMemoryContent: readTrimmed(path.join(activeCwd, "agent-memory", "MEMORY.md")),
      legacyContent: readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt")),
      runtimeHomeDir: codexHome,
      runtimeHomeHistory: history || [],
    });
    send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: activeThreadId } } });
    return;
  }
  if (req.method === "thread/unsubscribe") {
    const targetTid = req.params && req.params.threadId;
    if (targetTid) loadedThreads.delete(targetTid);
    else loadedThreads.clear();
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "thread/name/set" || req.method === "config/mcpServer/reload") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "thread/loaded/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { data: [...loadedThreads], nextCursor: null } });
    return;
  }
  if (req.method === "thread/backgroundTerminals/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { data: [], terminals: [] } });
    return;
  }
  if (req.method === "turn/start") {
    turnCount += 1;
    const threadId = (req.params && req.params.threadId) || activeThreadId;
    const turnId = "turn-codex-" + turnCount;
    const promptText = extractInputText(req.params && req.params.input);
    const markerMatch = /TURN_TOKEN=([A-Za-z0-9_-]+)/.exec(promptText);
    const token = markerMatch ? markerMatch[1] : ("turn-" + turnCount);
    const factMatch = /RECORD_FACT=([A-Za-z0-9_-]+)/.exec(promptText);
    const historyBefore = readThreadHistory(threadId) || [];
    const legacy = readTrimmed(path.join(activeCwd, "playground", "legacy-note.txt"));
    const agentMemory = readTrimmed(path.join(activeCwd, "agent-memory", "MEMORY.md"));
    if (factMatch) {
      appendThreadHistory(threadId, turnId, factMatch[1]);
    }
    try {
      fs.mkdirSync(path.join(activeCwd, "playground"), { recursive: true });
      fs.writeFileSync(
        path.join(activeCwd, "playground", "codex-turn-" + token + ".txt"),
        "thread=" + threadId + " token=" + token + "\\n",
        { mode: 0o600 },
      );
    } catch {}
    appendRecord(activeCwd, {
      runtime: "codex",
      method: "turn/start",
      sessionMode: activeSessionMode,
      sessionId: threadId,
      cwd: activeCwd,
      agentMemoryContent: agentMemory,
      legacyContent: legacy,
      runtimeHomeDir: codexHome,
      runtimeHomeHistory: historyBefore,
      turnToken: token,
      promptText,
    });
    const replyText =
      "codex-ok mode=" + activeSessionMode +
      " thread=" + threadId +
      " token=" + token +
      (legacy ? " legacy=" + legacy : "") +
      (historyBefore.length > 0 ? " hist=" + historyBefore.join(",") : "") +
      (agentMemory ? " mem=" + agentMemory.replace(/\\s+/g, " ").slice(0, 140) : "");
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
      params: { threadId, turnId, item: { type: "agentMessage", id: "msg-codex-" + turnCount, text: "Delivered " + token } },
    });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed", error: null } },
    });
    return;
  }
  if (req.id !== undefined) {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
' -- "$@"
`;

const makeWritableTree = async (dir: string): Promise<void> => {
  try {
    await chmod(dir, 0o700);
  } catch {
    return;
  }
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await makeWritableTree(child);
    } else if (entry.isFile()) {
      await chmod(child, 0o600).catch(() => undefined);
    }
  }
};

interface DaemonExitResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface SpawnedDaemon {
  readonly child: ChildProcess;
  readonly configPath: string;
  readonly daemonBinaryPath: string;
  readonly exited: Promise<DaemonExitResult>;
  getStderr(): string;
  getStdoutLines(): readonly Record<string, unknown>[];
  sendDesktopLine(msg: Record<string, unknown>): void;
  waitForDesktopMessage(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  /** Initiates graceful shutdown (stdin shutdown + EOF for desktop mode, or SIGTERM). */
  beginGracefulShutdown(reason?: string): void;
  /** Stops gracefully and strictly asserts clean exit with ZERO SIGKILL. */
  stopGracefully(
    reason?: string,
    timeoutMs?: number,
  ): Promise<DaemonExitResult>;
  /** Cleanup-only teardown safe for afterEach (never hides errors inside test assertions). */
  forceCleanup(): Promise<void>;
}

const activeDaemons: SpawnedDaemon[] = [];

const spawnRealDaemon = async (input: {
  readonly binaries: PrebuiltP0FullStackBinaries;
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
  readonly gatewayToken: string;
  readonly runtimePaths: Readonly<Record<string, string>>;
  readonly enabledRuntimes: readonly string[];
  readonly preferredRuntime?: string;
  readonly assistantWorkspacesInstanceId?: string;
  readonly defaultAssistantWorkspaceRoot?: string;
  readonly assistantWorkspaceOverrides?: Readonly<Record<string, string>>;
  readonly desktopMode?: boolean;
}): Promise<SpawnedDaemon> => {
  const layoutDir = path.join(input.root, input.binarySubdir);
  const daemonDir = path.join(layoutDir, "daemon");
  const cliDir = path.join(layoutDir, "cli");
  const runtimeBinDir = path.join(layoutDir, "runtime", "bin");
  await Promise.all([
    mkdir(daemonDir, { recursive: true, mode: 0o700 }),
    mkdir(cliDir, { recursive: true, mode: 0o700 }),
    mkdir(runtimeBinDir, { recursive: true, mode: 0o700 }),
    mkdir(input.stateDir, { recursive: true, mode: 0o700 }),
    mkdir(input.workspaceDir, { recursive: true, mode: 0o700 }),
    mkdir(path.join(input.homeDir, ".codex"), { recursive: true, mode: 0o700 }),
    mkdir(path.join(input.homeDir, ".gemini", "antigravity-cli"), {
      recursive: true,
      mode: 0o700,
    }),
  ]);

  const daemonBin = path.join(daemonDir, "linger-computer-daemon");
  if (!existsSync(daemonBin)) {
    await copyFile(input.binaries.daemon, daemonBin);
    await chmod(daemonBin, 0o700);
  }
  const teamhubJsTarget = path.join(cliDir, "teamhub.js");
  if (!existsSync(teamhubJsTarget)) {
    await cp(input.binaries.cli, cliDir, { recursive: true });
  }
  const nodeLink = path.join(runtimeBinDir, "node");
  if (!existsSync(nodeLink)) {
    await symlink(process.execPath, nodeLink);
  }
  await writeFile(
    path.join(cliDir, "teamhub"),
    `#!/bin/sh\ncli_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$cli_dir/../runtime/bin/node" "$cli_dir/teamhub.js" "$@"\n`,
    { mode: 0o700 },
  );

  const codexAuthFile = path.join(input.homeDir, ".codex", "auth.json");
  await writeFile(
    codexAuthFile,
    JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-e2e-fake" }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(
      input.homeDir,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    ),
    JSON.stringify({ access_token: "e2e-agy-token", expiry: 4_102_444_800 }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(input.homeDir, ".gemini", "antigravity-cli", "settings.json"),
    JSON.stringify({ selectedAuthType: "oauth-personal" }),
    { mode: 0o600 },
  );

  const tokenFile = path.join(layoutDir, "runner-token");
  await writeFile(tokenFile, `${input.gatewayToken}\n`, { mode: 0o600 });

  const configPath = path.join(layoutDir, "computer.json");
  const overridesPayload = input.assistantWorkspaceOverrides
    ? Object.fromEntries(
        Object.entries(input.assistantWorkspaceOverrides).map(
          ([agentId, customPath]) => [agentId, { custom_path: customPath }],
        ),
      )
    : undefined;
  const configObj: Record<string, unknown> = {
    runner_id: input.computerId,
    display_name: "Upgrade Resume E2E Computer",
    state_directory: input.stateDir,
    gateway: {
      url: input.gatewayWsUrl,
      token_file: tokenFile,
    },
    workspace_grants: [
      {
        grant_id: input.grantId,
        tenant_id: input.tenantId,
        scope: "owner",
        label: "E2E Workspace",
        root_path: input.workspaceDir,
        mode: "workspace-write",
      },
    ],
    enabled_runtimes: [...input.enabledRuntimes],
    ...(input.preferredRuntime
      ? { preferred_runtime: input.preferredRuntime }
      : {}),
    runtime_paths: { ...input.runtimePaths },
    codex: { auth_file: codexAuthFile },
    ...(input.assistantWorkspacesInstanceId
      ? {
          assistant_workspaces_instance_id: input.assistantWorkspacesInstanceId,
        }
      : {}),
    ...(input.defaultAssistantWorkspaceRoot
      ? {
          default_assistant_workspace_root: input.defaultAssistantWorkspaceRoot,
        }
      : {}),
    ...(overridesPayload
      ? {
          assistant_workspace_overrides: overridesPayload,
        }
      : {}),
    ...(input.desktopMode ? { desktop: {} } : {}),
  };
  await writeFile(configPath, JSON.stringify(configObj, null, 2), {
    mode: 0o600,
  });

  const child = spawn(daemonBin, ["--config", configPath], {
    detached: true,
    stdio: [input.desktopMode ? "pipe" : "ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      HOME: input.homeDir,
      XDG_CONFIG_HOME: path.join(input.homeDir, ".config"),
      XDG_DATA_HOME: path.join(input.homeDir, ".local", "share"),
      LINGER_COMPUTER_DAEMON_ALLOW_TEST_FIXTURES: "1",
      LINGER_COMPUTER_DISABLE_KEYCHAIN: "1",
    },
  });

  let stderr = "";
  let stdoutBuf = "";
  const stdoutLines: Record<string, unknown>[] = [];
  const lineWaiters = new Set<() => void>();

  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    for (;;) {
      const idx = stdoutBuf.indexOf("\n");
      if (idx === -1) break;
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        stdoutLines.push(parsed);
        for (const wake of lineWaiters) wake();
      } catch {
        // Ignore non-JSON stdout lines.
      }
    }
  });

  const exited = new Promise<DaemonExitResult>((resolve) => {
    child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
  });

  let shutdownSent = false;
  const beginGracefulShutdown = (reason?: string): void => {
    if (shutdownSent || child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    shutdownSent = true;
    if (input.desktopMode && child.stdin && !child.stdin.destroyed) {
      if (reason) {
        child.stdin.write(`${JSON.stringify({ type: "shutdown", reason })}\n`);
      }
      child.stdin.end();
    } else {
      child.kill("SIGTERM");
    }
  };

  const handle: SpawnedDaemon = {
    child,
    configPath,
    daemonBinaryPath: daemonBin,
    exited,
    getStderr: () => stderr,
    getStdoutLines: () => stdoutLines,
    sendDesktopLine: (msg) => {
      if (!child.stdin || child.stdin.destroyed) {
        throw new Error("Desktop daemon stdin is not writable");
      }
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    waitForDesktopMessage: async (predicate, timeoutMs = 10_000) => {
      const existing = stdoutLines.find(predicate);
      if (existing) return existing;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          lineWaiters.delete(check);
          reject(
            new Error(
              `Timed out waiting for desktop daemon stdout message; stderr=${stderr.slice(-1000)}`,
            ),
          );
        }, timeoutMs);
        timer.unref();
        const check = (): void => {
          const found = stdoutLines.find(predicate);
          if (found) {
            clearTimeout(timer);
            lineWaiters.delete(check);
            resolve(found);
          }
        };
        lineWaiters.add(check);
      });
    },
    beginGracefulShutdown,
    stopGracefully: async (reason?: string, timeoutMs = 10_000) => {
      beginGracefulShutdown(reason);
      const timeout = new Promise<"timeout">((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref();
      });
      const result = await Promise.race([exited, timeout]);
      if (result === "timeout") {
        child.kill("SIGKILL");
        await exited;
        throw new Error(
          `Daemon (${input.binarySubdir}) failed to exit gracefully within ${timeoutMs}ms (had to SIGKILL); stderr=${stderr.slice(-1200)}`,
        );
      }
      return result;
    },
    forceCleanup: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        beginGracefulShutdown();
        const timeout = new Promise<"timeout">((resolve) => {
          const timer = setTimeout(() => resolve("timeout"), 4_000);
          timer.unref();
        });
        const res = await Promise.race([exited, timeout]);
        if (res === "timeout") {
          child.kill("SIGKILL");
          await exited;
        }
      }
    },
  };

  activeDaemons.push(handle);
  return handle;
};

const waitUntil = async (
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 20_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timed out waiting for: ${description}`);
};

const waitForDaemonReady = async (input: {
  readonly stack: RealUpgradeResumeStack;
  readonly computerId: string;
  readonly runtimes: readonly ("antigravity" | "codex")[];
  readonly daemon: SpawnedDaemon;
  readonly minConnectionEpoch?: {
    readonly tenantId: string;
    readonly ownerActorId: string;
    readonly afterEpoch: number;
  };
  readonly timeoutMs?: number;
}): Promise<void> => {
  const deadline = Date.now() + (input.timeoutMs ?? 25_000);
  while (Date.now() < deadline) {
    if (input.daemon.child.exitCode !== null) {
      throw new Error(
        `Daemon exited prematurely (code=${String(input.daemon.child.exitCode)}): ${input.daemon.getStderr()}`,
      );
    }
    const ready = input.stack.gateway.isLocalComputerExecutionReady(
      input.computerId,
    );
    const modelsReady = input.runtimes.every(
      (rt) =>
        (input.stack.gateway.runtimeModels(input.computerId, rt)?.length ?? 0) >
        0,
    );
    const epochOk =
      !input.minConnectionEpoch ||
      (input.stack.gateway.servingOwnerConnectionEpoch(
        input.computerId,
        input.minConnectionEpoch.tenantId,
        input.minConnectionEpoch.ownerActorId,
      ) ?? 0) > input.minConnectionEpoch.afterEpoch;
    if (ready && modelsReady && epochOk) return;
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  throw new Error(
    `Daemon did not become execution-ready for [${input.runtimes.join(",")}]; stderr=${input.daemon.getStderr().slice(-2000)}`,
  );
};

describe.skipIf(!runGoLocalDaemonE2E)(
  "Layer A: Cross-Version Upgrade & Original Session Resume Real-Process E2E (Real TeamHub + PostgreSQL)",
  () => {
    let binaries: PrebuiltP0FullStackBinaries;
    let pgCluster: RealPostgresCluster;
    const tempDirs: string[] = [];
    const stacks: RealUpgradeResumeStack[] = [];

    const makeTempDir = async (prefix: string): Promise<string> => {
      const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
      tempDirs.push(dir);
      return dir;
    };

    beforeAll(async () => {
      binaries = await ensureP0FullStackBinaries();
      pgCluster = await RealPostgresCluster.start(binaries);
    }, 240_000);

    afterEach(async () => {
      const daemonsToStop = activeDaemons.splice(0);
      const stacksToClose = stacks.splice(0);
      const dirsToRemove = tempDirs.splice(0);
      for (const daemon of daemonsToStop.reverse()) {
        await daemon.forceCleanup().catch(() => undefined);
      }
      for (const stack of stacksToClose.reverse()) {
        await stack.close().catch(() => undefined);
      }
      for (const dir of dirsToRemove.reverse()) {
        await makeWritableTree(dir);
        await rm(dir, { recursive: true, force: true });
      }
    }, 60_000);

    afterAll(async () => {
      await pgCluster?.close();
      await cleanupP0DaemonBuild();
    }, 60_000);

    // =========================================================================
    // Scenario 1: Legacy pre-v0.12.0 state (BOTH v0.11.0 no-instance-column AND
    // intermediate v0.12.0 empty-instance rows) -> v0.12.x upgrade -> real
    // TeamHub + PostgreSQL + authentic runtime-homes + room_presence + Turn 1,
    // Turn 2 (immediate fresh summary & view refresh), and Turn 3 (after full
    // restart of daemon + node-services + real TeamHub).
    // =========================================================================
    it.each<readonly [LegacySqliteLayout, string]>([
      [
        "v0.11.0-no-instance-column",
        "v0.11.0 SQLite schema without instance_id column",
      ],
      [
        "v0.12.0-empty-instance-rows",
        "intermediate v0.12.0 SQLite schema with empty instance_id rows",
      ],
    ])(
      "Scenario 1 (%s): upgrades real TeamHub + PostgreSQL + legacy runtime-homes, verifies room_presence, Turn 2 fresh summary, and Turn 3 full-stack restart",
      async (sqliteLayout) => {
        const root = await makeTempDir("linger-upgrade-s1-");
        const stateDir = path.join(root, "state");
        const homeDir = path.join(root, "home");
        const workspaceDir = path.join(root, "workspace");
        const grantId = "grant-upgrade-s1";
        const activeInstanceId = "default-v0120s1aabbcc";

        const fakeAgyPath = path.join(root, "fake-antigravity");
        const fakeCodexPath = path.join(root, "fake-codex");
        await writeFile(
          fakeAgyPath,
          fakeAntigravityExecutable(process.execPath, {
            requireSeededRuntimeHome: true,
          }),
          { mode: 0o700 },
        );
        await writeFile(
          fakeCodexPath,
          fakeCodexExecutable(process.execPath, {
            requireSeededRuntimeHome: true,
          }),
          { mode: 0o700 },
        );

        const stack = await RealUpgradeResumeStack.start({
          cluster: pgCluster,
          binaries,
          label: `s1_${sqliteLayout.slice(0, 6)}`,
          rootDir: root,
        });
        stacks.push(stack);

        const enrolled = await stack.enrollLocalComputer("S1 Upgrade Mac");

        // Phase 0: Briefly connect pre-upgrade daemon (empty instance_id) so real
        // TeamHub records the computer's workspace_grants and runtime_diagnostics
        // before creating real Local Agents via public TeamHub APIs.
        const preDaemon = await spawnRealDaemon({
          binaries,
          root,
          binarySubdir: "daemon-pre-v0110",
          stateDir,
          homeDir,
          workspaceDir,
          computerId: enrolled.computerId,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          grantId,
          gatewayWsUrl: stack.gatewayWsUrl,
          gatewayToken: enrolled.gatewayToken,
          runtimePaths: { antigravity: fakeAgyPath, codex: fakeCodexPath },
          enabledRuntimes: ["antigravity", "codex"],
        });
        await waitForDaemonReady({
          stack,
          computerId: enrolled.computerId,
          runtimes: ["antigravity", "codex"],
          daemon: preDaemon,
        });

        const agyAgent = await stack.createLocalAgent({
          name: "LegacyAgy",
          instructions: "Resume the original Antigravity session cleanly.",
          runtimeType: "antigravity",
          model: "agy-default",
          computerId: enrolled.computerId,
          workspaceGrantId: grantId,
          openDirectRoom: true,
        });
        const codexAgent = await stack.createLocalAgent({
          name: "LegacyCodex",
          instructions: "Resume the original Codex session cleanly.",
          runtimeType: "codex",
          model: "codex-default",
          computerId: enrolled.computerId,
          workspaceGrantId: grantId,
          openDirectRoom: true,
        });

        const agyRoomId = agyAgent.directRoomId;
        const codexRoomId = codexAgent.directRoomId;
        expect(agyRoomId).toBeTruthy();
        expect(codexRoomId).toBeTruthy();

        const agyContextKey = JSON.stringify([
          "meta",
          agyAgent.agentId,
          "room",
          agyRoomId,
        ]);
        const codexContextKey = JSON.stringify([
          "meta",
          codexAgent.agentId,
          "room",
          codexRoomId,
        ]);
        const agySessionId = "agy-sess-v0110-retained";
        const codexThreadId = "codex-thr-v0110-retained";

        const agyContextRef = {
          kind: "meta" as const,
          agentId: agyAgent.agentId,
          roomId: agyRoomId,
        };
        const codexContextRef = {
          kind: "meta" as const,
          agentId: codexAgent.agentId,
          roomId: codexRoomId,
        };

        const memV1 =
          "# Agent Memory v1\n- Legacy fact: TURN1_INITIAL_MEMORY_V1\n";
        const memV2 =
          "# Agent Memory v2\n- Refreshed before Turn 2: TURN2_FRESH_MEMORY_V2\n";
        const memV3 =
          "# Agent Memory v3\n- Refreshed before Turn 3: TURN3_POST_RESTART_MEMORY_V3\n";
        await stack.commitAgentMemory({
          agentId: agyAgent.agentId,
          memory: memV1,
          summary: "Pre-upgrade memory v1",
        });
        await stack.commitAgentMemory({
          agentId: codexAgent.agentId,
          memory: memV1,
          summary: "Pre-upgrade memory v1",
        });

        // Gracefully shut down pre-upgrade daemon before seeding the exact pre-v0.12.0
        // SQLite layout, runtime-homes session stores, and PostgreSQL history.
        const preExit = await preDaemon.stopGracefully();
        expect(preExit.exitCode).toBe(0);
        expect(preExit.signal).toBeNull();
        await rm(path.join(stateDir, "context-views.sqlite"), { force: true });
        await rm(path.join(stateDir, "context-views.sqlite-wal"), {
          force: true,
        });
        await rm(path.join(stateDir, "context-views.sqlite-shm"), {
          force: true,
        });
        await rm(path.join(stateDir, "context-views"), {
          recursive: true,
          force: true,
        });
        await rm(path.join(stateDir, "runtime-homes"), {
          recursive: true,
          force: true,
        });

        await stack.seedPreUpgradeRoomHistoryAndSession({
          roomId: agyRoomId,
          agentId: agyAgent.agentId,
          agentActorId: agyAgent.actorId,
          executionContextKey: agyContextKey,
          sessionId: agySessionId,
          configurationRevision: agyAgent.configurationRevision,
          profileRevision: agyAgent.profileRevision,
          priorQuestion: "Pre-v0.12.0 Antigravity baseline prompt",
          priorReply: "Pre-v0.12.0 Antigravity baseline reply",
        });
        await stack.seedPreUpgradeRoomHistoryAndSession({
          roomId: codexRoomId,
          agentId: codexAgent.agentId,
          agentActorId: codexAgent.actorId,
          executionContextKey: codexContextKey,
          sessionId: codexThreadId,
          configurationRevision: codexAgent.configurationRevision,
          profileRevision: codexAgent.profileRevision,
          priorQuestion: "Pre-v0.12.0 Codex baseline prompt",
          priorReply: "Pre-v0.12.0 Codex baseline reply",
        });

        await seedLegacyDaemonContextViews({
          stateDir,
          layout: sqliteLayout,
          rows: [
            {
              tenantId: stack.tenantId,
              runnerId: enrolled.computerId,
              agentId: agyAgent.agentId,
              workspaceGrantId: grantId,
              executionContextKey: agyContextKey,
              runtimeInstanceId: "v0110-agy-rt",
              viewDigest: "a".repeat(64),
              instanceId: "",
              legacyNoteContent: "LEGACY_V0110_AGY_FILE_INTACT",
            },
            {
              tenantId: stack.tenantId,
              runnerId: enrolled.computerId,
              agentId: codexAgent.agentId,
              workspaceGrantId: grantId,
              executionContextKey: codexContextKey,
              runtimeInstanceId: "v0110-codex-rt",
              viewDigest: "b".repeat(64),
              instanceId: "",
              legacyNoteContent: "LEGACY_V0110_CODEX_FILE_INTACT",
            },
          ],
        });

        const agyRuntimeHome = await seedLegacyRuntimeHome({
          stateDir,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          agentId: agyAgent.agentId,
          executionContextKey: agyContextKey,
          providerType: "antigravity",
          sessionId: agySessionId,
          legacyHistoryFact: "LEGACY_RH_AGY_V0110",
        });
        const codexRuntimeHome = await seedLegacyRuntimeHome({
          stateDir,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          agentId: codexAgent.agentId,
          executionContextKey: codexContextKey,
          providerType: "codex",
          sessionId: codexThreadId,
          legacyHistoryFact: "LEGACY_RH_CODEX_V0110",
        });

        // Restart real TeamHub + node-services cleanly so the upgraded daemon
        // connects to a clean post-upgrade server state reading from PostgreSQL.
        await stack.restartTeamHubAndNodeServices();

        // Phase 1: Boot UPGRADED v0.12.x daemon with activeInstanceId.
        const daemon1 = await spawnRealDaemon({
          binaries,
          root,
          binarySubdir: "daemon-v12-boot1",
          stateDir,
          homeDir,
          workspaceDir,
          computerId: enrolled.computerId,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          grantId,
          gatewayWsUrl: stack.gatewayWsUrl,
          gatewayToken: enrolled.gatewayToken,
          runtimePaths: { antigravity: fakeAgyPath, codex: fakeCodexPath },
          enabledRuntimes: ["antigravity", "codex"],
          assistantWorkspacesInstanceId: activeInstanceId,
        });
        await waitForDaemonReady({
          stack,
          computerId: enrolled.computerId,
          runtimes: ["antigravity", "codex"],
          daemon: daemon1,
        });

        // Assert pre-v0.12.0 Context Views were adopted into activeInstanceId on startup.
        expect(readContextViewDbRow(stateDir, agyContextKey)?.instanceId).toBe(
          activeInstanceId,
        );
        expect(
          readContextViewDbRow(stateDir, codexContextKey)?.instanceId,
        ).toBe(activeInstanceId);

        // Trigger real TeamHub `room_presence` wake BEFORE Turn 1 and verify activation!
        await stack.notifyRoomPresence(agyRoomId, "browse");
        await stack.notifyRoomPresence(codexRoomId, "browse");
        expect(
          await stack.waitForPresencePreparation({ contextKey: agyContextKey }),
        ).toBe(true);
        expect(
          await stack.waitForPresencePreparation({
            contextKey: codexContextKey,
          }),
        ).toBe(true);
        expect(daemon1.getStderr()).not.toContain("CONTEXT_VIEW_FAILED");
        expect(daemon1.getStderr()).not.toContain("context_conflict");

        // Turn 1: Resume original Antigravity & Codex sessions and record new Turn 1 facts.
        const agyMsg1 = await stack.postHumanRoomMessage({
          roomId: agyRoomId,
          text: "TURN_TOKEN=t1_agy RECORD_FACT=TURN1_FACT_AGY Continue original Antigravity conversation",
        });
        const codexMsg1 = await stack.postHumanRoomMessage({
          roomId: codexRoomId,
          text: "TURN_TOKEN=t1_codex RECORD_FACT=TURN1_FACT_CODEX Continue original Codex conversation",
        });

        const [agyRun1, codexRun1] = await Promise.all([
          stack.waitForRunForSourceMessage({
            contextKey: agyContextKey,
            sourceMessageId: agyMsg1.messageId,
            daemonStderr: daemon1.getStderr,
          }),
          stack.waitForRunForSourceMessage({
            contextKey: codexContextKey,
            sourceMessageId: codexMsg1.messageId,
            daemonStderr: daemon1.getStderr,
          }),
        ]);
        expect(agyRun1.status, JSON.stringify(agyRun1.terminal)).toBe(
          "succeeded",
        );
        expect(codexRun1.status, JSON.stringify(codexRun1.terminal)).toBe(
          "succeeded",
        );
        expect(agyRun1.replyMessageIds).toHaveLength(1);
        expect(codexRun1.replyMessageIds).toHaveLength(1);

        // Read back EXACT Turn 1 reply messages via real TeamHub HTTP API.
        const agyReply1 = await stack.getMessageViaApi(
          agyRoomId,
          agyRun1.replyMessageIds[0]!,
        );
        const codexReply1 = await stack.getMessageViaApi(
          codexRoomId,
          codexRun1.replyMessageIds[0]!,
        );
        expect(agyReply1.body).toContain("mode=resume");
        expect(agyReply1.body).toContain("token=t1_agy");
        expect(agyReply1.body).toContain(`session=${agySessionId}`);
        expect(agyReply1.body).toContain("LEGACY_RH_AGY_V0110");
        expect(agyReply1.body).toContain("TURN1_INITIAL_MEMORY_V1");
        expect(codexReply1.body).toContain("mode=resume");
        expect(codexReply1.body).toContain("token=t1_codex");
        expect(codexReply1.body).toContain(`thread=${codexThreadId}`);
        expect(codexReply1.body).toContain("LEGACY_RH_CODEX_V0110");
        expect(codexReply1.body).toContain("TURN1_INITIAL_MEMORY_V1");

        // Prove the REAL compiled daemon's Go history readers
        // (`runtimehistory.InspectAntigravity` & `runtimehistory.Inspect`)
        // natively recognize our seeded legacy `runtime-homes` transcripts AND
        // Turn 1 appended facts (P1-1)!
        const [agyHistoryAfterT1, codexHistoryAfterT1] = await Promise.all([
          stack.inspectDebugContextHistory(agyContextRef, { limit: 50 }),
          stack.inspectDebugContextHistory(codexContextRef, { limit: 50 }),
        ]);
        expect(
          agyHistoryAfterT1.status,
          JSON.stringify(agyHistoryAfterT1),
        ).toBe("available");
        if (agyHistoryAfterT1.status === "available") {
          expect(agyHistoryAfterT1.source).toBe("antigravity_transcript");
        }
        expect(JSON.stringify(agyHistoryAfterT1.records)).toContain(
          "LEGACY_RH_AGY_V0110",
        );
        expect(JSON.stringify(agyHistoryAfterT1.records)).toContain(
          "TURN1_FACT_AGY",
        );

        expect(
          codexHistoryAfterT1.status,
          JSON.stringify(codexHistoryAfterT1),
        ).toBe("available");
        if (codexHistoryAfterT1.status === "available") {
          expect(codexHistoryAfterT1.source).toBe("codex_rollout");
        }
        expect(JSON.stringify(codexHistoryAfterT1.records)).toContain(
          "LEGACY_RH_CODEX_V0110",
        );
        expect(JSON.stringify(codexHistoryAfterT1.records)).toContain(
          "TURN1_FACT_CODEX",
        );

        const agyViewAfterT1 = readContextViewDbRow(stateDir, agyContextKey);
        const codexViewAfterT1 = readContextViewDbRow(
          stateDir,
          codexContextKey,
        );
        expect(agyViewAfterT1?.instanceId).toBe(activeInstanceId);
        expect(codexViewAfterT1?.instanceId).toBe(activeInstanceId);

        // Prepare Turn 2 WITHOUT restarting daemon, TeamHub, or Node Services,
        // and WITHOUT hand-writing any playground stand-in file:
        //  1. Commit memV2 (`TURN2_FRESH_MEMORY_V2`) to real TeamHub/PostgreSQL.
        //  2. Suspend the idle Context via real AgentManager `suspendContext`.
        //  3. Trigger real TeamHub `room_presence` (`compose`) so `prepareRuntime`
        //     projects genuine fresh `agent-memory/MEMORY.md` (`memV2`) on Turn 2!
        await stack.commitAgentMemory({
          agentId: agyAgent.agentId,
          memory: memV2,
          summary: "Turn 2 refreshed memory v2",
        });
        await stack.commitAgentMemory({
          agentId: codexAgent.agentId,
          memory: memV2,
          summary: "Turn 2 refreshed memory v2",
        });
        await stack.suspendContext(agyContextRef);
        await stack.suspendContext(codexContextRef);
        await stack.notifyRoomPresence(agyRoomId, "compose");
        await stack.notifyRoomPresence(codexRoomId, "compose");

        // Turn 2: Follow-up question BEFORE any restart — wakes the suspended
        // Context via real TeamHub -> Node Services -> Daemon, re-running
        // `prepareRuntime` so Turn 2 MUST immediately read Turn 1's native
        // runtime-home fact AND the real projected `memV2` in
        // `agent-memory/MEMORY.md` (NOT stale v1)!
        const agyMsg2 = await stack.postHumanRoomMessage({
          roomId: agyRoomId,
          text: "TURN_TOKEN=t2_agy RECORD_FACT=TURN2_FACT_AGY Verify Turn 2 sees Turn 1 summary and real projected memory v2 immediately",
        });
        const codexMsg2 = await stack.postHumanRoomMessage({
          roomId: codexRoomId,
          text: "TURN_TOKEN=t2_codex RECORD_FACT=TURN2_FACT_CODEX Verify Turn 2 sees Turn 1 summary and real projected memory v2 immediately",
        });
        const [agyRun2, codexRun2] = await Promise.all([
          stack.waitForRunForSourceMessage({
            contextKey: agyContextKey,
            sourceMessageId: agyMsg2.messageId,
            daemonStderr: daemon1.getStderr,
          }),
          stack.waitForRunForSourceMessage({
            contextKey: codexContextKey,
            sourceMessageId: codexMsg2.messageId,
            daemonStderr: daemon1.getStderr,
          }),
        ]);
        expect(agyRun2.status, JSON.stringify(agyRun2.terminal)).toBe(
          "succeeded",
        );
        expect(codexRun2.status, JSON.stringify(codexRun2.terminal)).toBe(
          "succeeded",
        );
        expect(agyRun2.replyMessageIds).toHaveLength(1);
        expect(codexRun2.replyMessageIds).toHaveLength(1);

        const agyReply2 = await stack.getMessageViaApi(
          agyRoomId,
          agyRun2.replyMessageIds[0]!,
        );
        const codexReply2 = await stack.getMessageViaApi(
          codexRoomId,
          codexRun2.replyMessageIds[0]!,
        );
        // Assert Turn 2 IMMEDIATELY read Turn 1's persisted native runtime-home fact
        // AND the genuine refreshed `agent-memory/MEMORY.md` (`memV2`, NOT stale v1)!
        expect(agyReply2.body).toContain("mode=resume");
        expect(agyReply2.body).toContain("token=t2_agy");
        expect(agyReply2.body).toContain(`session=${agySessionId}`);
        expect(agyReply2.body).toContain("TURN1_FACT_AGY");
        expect(agyReply2.body).toContain("TURN2_FRESH_MEMORY_V2");
        expect(agyReply2.body).not.toContain("TURN1_INITIAL_MEMORY_V1");

        expect(codexReply2.body).toContain("mode=resume");
        expect(codexReply2.body).toContain("token=t2_codex");
        expect(codexReply2.body).toContain(`thread=${codexThreadId}`);
        expect(codexReply2.body).toContain("TURN1_FACT_CODEX");
        expect(codexReply2.body).toContain("TURN2_FRESH_MEMORY_V2");
        expect(codexReply2.body).not.toContain("TURN1_INITIAL_MEMORY_V1");

        // Verify ViewDigest genuinely refreshed on Turn 2 from real Agent Memory projection!
        const agyViewAfterT2 = readContextViewDbRow(stateDir, agyContextKey);
        const codexViewAfterT2 = readContextViewDbRow(
          stateDir,
          codexContextKey,
        );
        expect(agyViewAfterT2?.viewDigest).not.toBe(agyViewAfterT1?.viewDigest);
        expect(codexViewAfterT2?.viewDigest).not.toBe(
          codexViewAfterT1?.viewDigest,
        );

        // Commit memV3 before full-stack restart so Turn 3 proves fresh post-restart projection too!
        await stack.commitAgentMemory({
          agentId: agyAgent.agentId,
          memory: memV3,
          summary: "Turn 3 post-restart memory v3",
        });
        await stack.commitAgentMemory({
          agentId: codexAgent.agentId,
          memory: memV3,
          summary: "Turn 3 post-restart memory v3",
        });

        // Full-stack restart before Turn 3: stop daemon gracefully + restart BOTH
        // real TeamHub AND node-services against the SAME PostgreSQL database!
        const d1Exit = await daemon1.stopGracefully();
        expect(d1Exit.exitCode).toBe(0);
        expect(d1Exit.signal).toBeNull();
        await stack.restartTeamHubAndNodeServices();

        const daemon2 = await spawnRealDaemon({
          binaries,
          root,
          binarySubdir: "daemon-v12-boot2",
          stateDir,
          homeDir,
          workspaceDir,
          computerId: enrolled.computerId,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          grantId,
          gatewayWsUrl: stack.gatewayWsUrl,
          gatewayToken: enrolled.gatewayToken,
          runtimePaths: { antigravity: fakeAgyPath, codex: fakeCodexPath },
          enabledRuntimes: ["antigravity", "codex"],
          assistantWorkspacesInstanceId: activeInstanceId,
        });
        await waitForDaemonReady({
          stack,
          computerId: enrolled.computerId,
          runtimes: ["antigravity", "codex"],
          daemon: daemon2,
        });

        await stack.notifyRoomPresence(agyRoomId, "browse");
        await stack.notifyRoomPresence(codexRoomId, "browse");

        // Turn 3: Post-restart resume must preserve original sessions & Turn 1+2 state.
        const agyMsg3 = await stack.postHumanRoomMessage({
          roomId: agyRoomId,
          text: "TURN_TOKEN=t3_agy Resume Antigravity after full TeamHub + node-services + daemon restart",
        });
        const codexMsg3 = await stack.postHumanRoomMessage({
          roomId: codexRoomId,
          text: "TURN_TOKEN=t3_codex Resume Codex after full TeamHub + node-services + daemon restart",
        });
        const [agyRun3, codexRun3] = await Promise.all([
          stack.waitForRunForSourceMessage({
            contextKey: agyContextKey,
            sourceMessageId: agyMsg3.messageId,
            daemonStderr: daemon2.getStderr,
          }),
          stack.waitForRunForSourceMessage({
            contextKey: codexContextKey,
            sourceMessageId: codexMsg3.messageId,
            daemonStderr: daemon2.getStderr,
          }),
        ]);
        expect(agyRun3.status, JSON.stringify(agyRun3.terminal)).toBe(
          "succeeded",
        );
        expect(codexRun3.status, JSON.stringify(codexRun3.terminal)).toBe(
          "succeeded",
        );
        expect(agyRun3.replyMessageIds).toHaveLength(1);
        expect(codexRun3.replyMessageIds).toHaveLength(1);

        const agyReply3 = await stack.getMessageViaApi(
          agyRoomId,
          agyRun3.replyMessageIds[0]!,
        );
        const codexReply3 = await stack.getMessageViaApi(
          codexRoomId,
          codexRun3.replyMessageIds[0]!,
        );
        expect(agyReply3.body).toContain("mode=resume");
        expect(agyReply3.body).toContain("token=t3_agy");
        expect(agyReply3.body).toContain(`session=${agySessionId}`);
        expect(agyReply3.body).toContain("TURN2_FACT_AGY");
        expect(agyReply3.body).toContain("TURN3_POST_RESTART_MEMORY_V3");
        expect(codexReply3.body).toContain("mode=resume");
        expect(codexReply3.body).toContain("token=t3_codex");
        expect(codexReply3.body).toContain(`thread=${codexThreadId}`);
        expect(codexReply3.body).toContain("TURN2_FACT_CODEX");
        expect(codexReply3.body).toContain("TURN3_POST_RESTART_MEMORY_V3");

        // Post-restart Go history reader still reads full cumulative native history!
        const [agyHistoryAfterT3, codexHistoryAfterT3] = await Promise.all([
          stack.inspectDebugContextHistory(agyContextRef, { limit: 50 }),
          stack.inspectDebugContextHistory(codexContextRef, { limit: 50 }),
        ]);
        expect(agyHistoryAfterT3.status).toBe("available");
        expect(JSON.stringify(agyHistoryAfterT3.records)).toContain(
          "TURN2_FACT_AGY",
        );
        expect(codexHistoryAfterT3.status).toBe("available");
        expect(JSON.stringify(codexHistoryAfterT3.records)).toContain(
          "TURN2_FACT_CODEX",
        );

        // Assert ZERO context conflicts or undelivered replies across both daemon boots.
        for (const log of [daemon1.getStderr(), daemon2.getStderr()]) {
          expect(log).not.toContain("CONTEXT_VIEW_FAILED");
          expect(log).not.toContain("context_conflict");
          expect(log).not.toContain("belongs to another instance");
        }

        // Assert original session IDs stayed intact in real TeamHub + PostgreSQL.
        const agySessionAfter = await stack.getPersistedSession(agyContextKey);
        const codexSessionAfter =
          await stack.getPersistedSession(codexContextKey);
        expect(agySessionAfter.threadId).toBe(agySessionId);
        expect(codexSessionAfter.threadId).toBe(codexThreadId);

        // Read back full Room timelines from the RESTARTED real TeamHub API and verify
        // Turn 1, Turn 2, and Turn 3 messages are all durably persisted in PostgreSQL.
        const agyMessages = await stack.listRoomMessagesViaApi(agyRoomId);
        const codexMessages = await stack.listRoomMessagesViaApi(codexRoomId);
        const agyIds = new Set(agyMessages.map((m) => m.id));
        const codexIds = new Set(codexMessages.map((m) => m.id));
        expect(agyIds.has(agyRun1.replyMessageIds[0]!)).toBe(true);
        expect(agyIds.has(agyRun2.replyMessageIds[0]!)).toBe(true);
        expect(agyIds.has(agyRun3.replyMessageIds[0]!)).toBe(true);
        expect(codexIds.has(codexRun1.replyMessageIds[0]!)).toBe(true);
        expect(codexIds.has(codexRun2.replyMessageIds[0]!)).toBe(true);
        expect(codexIds.has(codexRun3.replyMessageIds[0]!)).toBe(true);

        // Verify authentic runtime-home execution records (P1-1 & P1-2):
        //  - STRICTLY 0 session/new or thread/start fallbacks
        //  - Every prompt/turn strictly executed in `sessionMode === "resume"` with exact original ID
        //  - Turn 2 immediately read genuine `agent-memory/MEMORY.md` (`memV2`, NOT stale `v1`)!
        //  - Legacy workspace files survived untouched across upgrade & restarts
        const agyViewDir = agyViewAfterT2!.workspacePath;
        const codexViewDir = codexViewAfterT2!.workspacePath;
        const agyRecords = readRuntimeRecords(agyViewDir);
        const codexRecords = readRuntimeRecords(codexViewDir);

        expect(agyRecords.some((r) => r.method === "session/resume")).toBe(
          true,
        );
        expect(agyRecords.some((r) => r.method === "session/new")).toBe(false);
        const agyPromptRecs = agyRecords.filter(
          (r) => r.method === "session/prompt",
        );
        expect(agyPromptRecs).toHaveLength(3);
        for (const rec of agyPromptRecs) {
          expect(rec.sessionMode).toBe("resume");
          expect(rec.sessionId).toBe(agySessionId);
        }
        const agyTurn2Rec = agyPromptRecs.find((r) => r.turnToken === "t2_agy");
        expect(agyTurn2Rec?.agentMemoryContent).toContain(
          "TURN2_FRESH_MEMORY_V2",
        );
        expect(agyTurn2Rec?.agentMemoryContent).not.toContain(
          "TURN1_INITIAL_MEMORY_V1",
        );
        expect(agyTurn2Rec?.runtimeHomeHistory).toContain("TURN1_FACT_AGY");
        expect(
          agyTurn2Rec?.runtimeHomeDir.startsWith(
            path.join(agyRuntimeHome, "gemini"),
          ),
        ).toBe(true);
        const agyTurn3Rec = agyPromptRecs.find((r) => r.turnToken === "t3_agy");
        expect(agyTurn3Rec?.agentMemoryContent).toContain(
          "TURN3_POST_RESTART_MEMORY_V3",
        );

        expect(codexRecords.some((r) => r.method === "thread/resume")).toBe(
          true,
        );
        expect(codexRecords.some((r) => r.method === "thread/start")).toBe(
          false,
        );
        const codexTurnRecs = codexRecords.filter(
          (r) => r.method === "turn/start",
        );
        expect(codexTurnRecs).toHaveLength(3);
        for (const rec of codexTurnRecs) {
          expect(rec.sessionMode).toBe("resume");
          expect(rec.sessionId).toBe(codexThreadId);
        }
        const codexTurn2Rec = codexTurnRecs.find(
          (r) => r.turnToken === "t2_codex",
        );
        expect(codexTurn2Rec?.agentMemoryContent).toContain(
          "TURN2_FRESH_MEMORY_V2",
        );
        expect(codexTurn2Rec?.agentMemoryContent).not.toContain(
          "TURN1_INITIAL_MEMORY_V1",
        );
        expect(codexTurn2Rec?.runtimeHomeHistory).toContain("TURN1_FACT_CODEX");
        expect(codexTurn2Rec?.runtimeHomeDir).toBe(codexRuntimeHome);
        const codexTurn3Rec = codexTurnRecs.find(
          (r) => r.turnToken === "t3_codex",
        );
        expect(codexTurn3Rec?.agentMemoryContent).toContain(
          "TURN3_POST_RESTART_MEMORY_V3",
        );

        // Verify legacy pre-v0.12.0 files & Turn 1/2/3 markers remain preserved on disk.
        expect(
          existsSync(
            path.join(agyViewDir, "playground", "agy-turn-t1_agy.txt"),
          ),
        ).toBe(true);
        expect(
          existsSync(
            path.join(agyViewDir, "playground", "agy-turn-t3_agy.txt"),
          ),
        ).toBe(true);
        expect(
          existsSync(
            path.join(codexViewDir, "playground", "codex-turn-t1_codex.txt"),
          ),
        ).toBe(true);
        expect(
          existsSync(
            path.join(codexViewDir, "playground", "codex-turn-t3_codex.txt"),
          ),
        ).toBe(true);
      },
      180_000,
    );

    // =========================================================================
    // Scenario 2 (P1-2): Real live concurrent `deferred_upgrade` daemon rotation.
    // Daemon #1 stays online until desktop_binary_rotation handoff overlaps
    // directly with Daemon #2 launch and live post-rotation turns; Daemon #1 MUST
    // exit gracefully (code=0, signal=null, ZERO SIGKILL).
    // =========================================================================
    it("Scenario 2: deferred_upgrade live concurrent rotation hands off from Daemon #1 to Daemon #2 with graceful exit, epoch increment, and zero conflict", async () => {
      const root = await makeTempDir("linger-upgrade-s2-");
      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace");
      const grantId = "grant-upgrade-s2";
      const upgradedInstanceId = "default-v0120s2rotated";

      const fakeAgyPath = path.join(root, "fake-antigravity");
      const fakeCodexPath = path.join(root, "fake-codex");
      await writeFile(
        fakeAgyPath,
        fakeAntigravityExecutable(process.execPath),
        { mode: 0o700 },
      );
      await writeFile(fakeCodexPath, fakeCodexExecutable(process.execPath), {
        mode: 0o700,
      });

      const stack = await RealUpgradeResumeStack.start({
        cluster: pgCluster,
        binaries,
        label: "s2_rotate",
        rootDir: root,
      });
      stacks.push(stack);
      const enrolled = await stack.enrollLocalComputer("S2 Rotation Mac");

      let readyCount = 0;
      const unsubscribeReady = stack.gateway.subscribeLocalComputerReady(
        (id) => {
          if (id === enrolled.computerId) readyCount += 1;
        },
      );

      try {
        // Boot Desktop-mode Daemon #1 (pre-v0.12.0 empty instance_id).
        const daemon1 = await spawnRealDaemon({
          binaries,
          root,
          binarySubdir: "daemon-s2-old",
          stateDir,
          homeDir,
          workspaceDir,
          computerId: enrolled.computerId,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          grantId,
          gatewayWsUrl: stack.gatewayWsUrl,
          gatewayToken: enrolled.gatewayToken,
          runtimePaths: { antigravity: fakeAgyPath, codex: fakeCodexPath },
          enabledRuntimes: ["antigravity", "codex"],
          desktopMode: true,
        });
        await waitForDaemonReady({
          stack,
          computerId: enrolled.computerId,
          runtimes: ["antigravity", "codex"],
          daemon: daemon1,
        });
        await waitUntil(() => readyCount >= 1, "Daemon #1 ready signal");

        const agyAgent = await stack.createLocalAgent({
          name: "RotateAgy",
          instructions: "Resume across deferred_upgrade binary rotation.",
          runtimeType: "antigravity",
          model: "agy-default",
          computerId: enrolled.computerId,
          workspaceGrantId: grantId,
          openDirectRoom: true,
        });
        const codexAgent = await stack.createLocalAgent({
          name: "RotateCodex",
          instructions: "Resume across deferred_upgrade binary rotation.",
          runtimeType: "codex",
          model: "codex-default",
          computerId: enrolled.computerId,
          workspaceGrantId: grantId,
          openDirectRoom: true,
        });

        const agyContextKey = JSON.stringify([
          "meta",
          agyAgent.agentId,
          "room",
          agyAgent.directRoomId,
        ]);
        const codexContextKey = JSON.stringify([
          "meta",
          codexAgent.agentId,
          "room",
          codexAgent.directRoomId,
        ]);

        // Establish real pre-rotation sessions on Daemon #1 (empty instance_id).
        const preAgyMsg = await stack.postHumanRoomMessage({
          roomId: agyAgent.directRoomId,
          text: "TURN_TOKEN=s2_pre_agy RECORD_FACT=S2_PRE_AGY Establish pre-rotation Antigravity session",
        });
        const preCodexMsg = await stack.postHumanRoomMessage({
          roomId: codexAgent.directRoomId,
          text: "TURN_TOKEN=s2_pre_codex RECORD_FACT=S2_PRE_CODEX Establish pre-rotation Codex session",
        });
        const [preAgyRun, preCodexRun] = await Promise.all([
          stack.waitForRunForSourceMessage({
            contextKey: agyContextKey,
            sourceMessageId: preAgyMsg.messageId,
            daemonStderr: daemon1.getStderr,
          }),
          stack.waitForRunForSourceMessage({
            contextKey: codexContextKey,
            sourceMessageId: preCodexMsg.messageId,
            daemonStderr: daemon1.getStderr,
          }),
        ]);
        expect(
          preAgyRun.status,
          `preAgyRun failed: ${JSON.stringify(preAgyRun.terminal)}\ndaemon1=${daemon1.getStderr()}`,
        ).toBe("succeeded");
        expect(
          preCodexRun.status,
          `preCodexRun failed: ${JSON.stringify(preCodexRun.terminal)}\ndaemon1=${daemon1.getStderr()}`,
        ).toBe("succeeded");

        expect(preAgyRun.replyMessageIds).toHaveLength(1);
        expect(preCodexRun.replyMessageIds).toHaveLength(1);
        const agySessionBefore = await stack.getPersistedSession(agyContextKey);
        const codexSessionBefore =
          await stack.getPersistedSession(codexContextKey);
        expect(agySessionBefore.threadId).toBeTruthy();
        expect(codexSessionBefore.threadId).toBeTruthy();
        // Confirm Daemon #1 left pre-v0.12.0 empty instance_id rows in SQLite.
        expect(readContextViewDbRow(stateDir, agyContextKey)?.instanceId).toBe(
          "",
        );
        expect(
          readContextViewDbRow(stateDir, codexContextKey)?.instanceId,
        ).toBe("");

        const epochBeforeRotation =
          stack.gateway.servingOwnerConnectionEpoch(
            enrolled.computerId,
            stack.tenantId,
            stack.ownerActorId,
          ) ?? 0;
        expect(epochBeforeRotation).toBeGreaterThan(0);
        const readyCountBeforeRotation = readyCount;

        // Step 1: Send live `drain_enter` (reason: deferred_upgrade) while Daemon #1 is online.
        daemon1.sendDesktopLine({
          type: "drain_enter",
          id: "drain-s2-1",
          reason: "deferred_upgrade",
        });
        const drainAck = await daemon1.waitForDesktopMessage(
          (msg) => msg.type === "drain_ack" && msg.id === "drain-s2-1",
        );
        expect(drainAck.draining).toBe(true);
        expect(drainAck.active_operations).toBe(0);
        expect(drainAck.active_model_invokes).toBe(0);

        // Step 2: TRUE CONCURRENT HANDOFF COMPETITION!
        // First prove Daemon #2 contests the live lease while Daemon #1 is STILL online
        // (no stop-before-start), then trigger Daemon #1's graceful desktop_binary_rotation
        // shutdown concurrently with Daemon #2's takeover loop AND live post-rotation turns!
        const spawnUpgradedDaemon2 = () =>
          spawnRealDaemon({
            binaries,
            root,
            binarySubdir: "daemon-s2-new",
            stateDir,
            homeDir,
            workspaceDir,
            computerId: enrolled.computerId,
            tenantId: stack.tenantId,
            ownerActorId: stack.ownerActorId,
            grantId,
            gatewayWsUrl: stack.gatewayWsUrl,
            gatewayToken: enrolled.gatewayToken,
            runtimePaths: { antigravity: fakeAgyPath, codex: fakeCodexPath },
            enabledRuntimes: ["antigravity", "codex"],
            assistantWorkspacesInstanceId: upgradedInstanceId,
            desktopMode: true,
          });

        // Launch Daemon #2 while Daemon #1 is STILL LIVE & ONLINE — proving real overlap!
        const contestedAttempt = await spawnUpgradedDaemon2();
        const contestedExit = await contestedAttempt.exited;
        expect(contestedExit.exitCode).not.toBe(0);
        expect(contestedAttempt.getStderr()).toContain("already running");
        expect(daemon1.child.exitCode).toBeNull();

        // Now simultaneously:
        //  (a) Begin graceful `desktop_binary_rotation` shutdown on Daemon #1 (NO await yet!),
        //  (b) Concurrently launch Daemon #2 takeover loop racing Daemon #1's lease release,
        //  (c) Concurrently post first post-rotation Antigravity & Codex messages during handoff!
        daemon1.beginGracefulShutdown("desktop_binary_rotation");

        const daemon1GracefulPromise = (async (): Promise<DaemonExitResult> => {
          const timeout = new Promise<"timeout">((resolve) => {
            const timer = setTimeout(() => resolve("timeout"), 12_000);
            timer.unref();
          });
          const outcome = await Promise.race([daemon1.exited, timeout]);
          if (outcome === "timeout") {
            throw new Error(
              `Daemon #1 did not exit gracefully during desktop_binary_rotation; stderr=${daemon1.getStderr().slice(-1000)}`,
            );
          }
          return outcome;
        })();

        const daemon2TakeoverPromise = (async (): Promise<SpawnedDaemon> => {
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            const candidate = await spawnUpgradedDaemon2();
            const raceOutcome = await Promise.race([
              candidate.exited.then((res) => ({
                kind: "exited" as const,
                res,
              })),
              waitForDaemonReady({
                stack,
                computerId: enrolled.computerId,
                runtimes: ["antigravity", "codex"],
                daemon: candidate,
                minConnectionEpoch: {
                  tenantId: stack.tenantId,
                  ownerActorId: stack.ownerActorId,
                  afterEpoch: epochBeforeRotation,
                },
                timeoutMs: 12_000,
              }).then(() => ({ kind: "ready" as const })),
            ]);
            if (raceOutcome.kind === "ready") {
              return candidate;
            }
            if (candidate.getStderr().includes("already running")) {
              await new Promise((resolve) => setTimeout(resolve, 40));
              continue;
            }
            throw new Error(
              `Daemon #2 exited unexpectedly during takeover (code=${String(raceOutcome.res.exitCode)}): ${candidate.getStderr()}`,
            );
          }
          throw new Error("Timed out completing Daemon #2 takeover");
        })();

        const [postAgyMsg, postCodexMsg] = await Promise.all([
          stack.postHumanRoomMessage({
            roomId: agyAgent.directRoomId,
            text: "TURN_TOKEN=s2_post_agy First Antigravity resume turn during live rotation",
          }),
          stack.postHumanRoomMessage({
            roomId: codexAgent.directRoomId,
            text: "TURN_TOKEN=s2_post_codex First Codex resume turn during live rotation",
          }),
        ]);

        const [daemon1Exit, daemon2] = await Promise.all([
          daemon1GracefulPromise,
          daemon2TakeoverPromise,
        ]);

        // Strictly assert Daemon #1 exited cleanly with ZERO forced SIGKILL!
        expect(daemon1Exit.exitCode).toBe(0);
        expect(daemon1Exit.signal).toBeNull();

        await waitUntil(
          () => readyCount > readyCountBeforeRotation,
          "Daemon #2 ready callback",
        );
        const epochAfterRotation =
          stack.gateway.servingOwnerConnectionEpoch(
            enrolled.computerId,
            stack.tenantId,
            stack.ownerActorId,
          ) ?? 0;
        expect(epochAfterRotation).toBeGreaterThan(epochBeforeRotation);

        // Wait for both post-rotation resume runs to complete and verify exact DB replies.
        const [postAgyRun, postCodexRun] = await Promise.all([
          stack.waitForRunForSourceMessage({
            contextKey: agyContextKey,
            sourceMessageId: postAgyMsg.messageId,
            daemonStderr: daemon2.getStderr,
          }),
          stack.waitForRunForSourceMessage({
            contextKey: codexContextKey,
            sourceMessageId: postCodexMsg.messageId,
            daemonStderr: daemon2.getStderr,
          }),
        ]);
        expect(postAgyRun.status, JSON.stringify(postAgyRun.terminal)).toBe(
          "succeeded",
        );
        expect(postCodexRun.status, JSON.stringify(postCodexRun.terminal)).toBe(
          "succeeded",
        );
        expect(postAgyRun.replyMessageIds).toHaveLength(1);
        expect(postCodexRun.replyMessageIds).toHaveLength(1);

        const postAgyReply = await stack.getMessageViaApi(
          agyAgent.directRoomId,
          postAgyRun.replyMessageIds[0]!,
        );
        const postCodexReply = await stack.getMessageViaApi(
          codexAgent.directRoomId,
          postCodexRun.replyMessageIds[0]!,
        );
        expect(postAgyReply.body).toContain("mode=resume");
        expect(postAgyReply.body).toContain("token=s2_post_agy");
        expect(postAgyReply.body).toContain(
          `session=${agySessionBefore.threadId}`,
        );
        expect(postAgyReply.body).toContain("S2_PRE_AGY");
        expect(postCodexReply.body).toContain("mode=resume");
        expect(postCodexReply.body).toContain("token=s2_post_codex");
        expect(postCodexReply.body).toContain(
          `thread=${codexSessionBefore.threadId}`,
        );
        expect(postCodexReply.body).toContain("S2_PRE_CODEX");

        // Verify original sessions preserved (0 post-rotation rebuilds, P1-2)
        // and legacy Context Views adopted.
        expect((await stack.getPersistedSession(agyContextKey)).threadId).toBe(
          agySessionBefore.threadId,
        );
        expect(
          (await stack.getPersistedSession(codexContextKey)).threadId,
        ).toBe(codexSessionBefore.threadId);
        const agyS2View = readContextViewDbRow(stateDir, agyContextKey);
        const codexS2View = readContextViewDbRow(stateDir, codexContextKey);
        expect(agyS2View?.instanceId).toBe(upgradedInstanceId);
        expect(codexS2View?.instanceId).toBe(upgradedInstanceId);

        const agyS2Visible = readVisibleBindingsDb(stateDir, agyContextKey);
        const codexS2Visible = readVisibleBindingsDb(stateDir, codexContextKey);
        const agyS2EffectiveWorkspace =
          agyS2Visible?.visibleFolder ?? agyS2View!.workspacePath;
        const codexS2EffectiveWorkspace =
          codexS2Visible?.visibleFolder ?? codexS2View!.workspacePath;

        const agyS2RuntimeHome = computeRuntimeHomeDir({
          stateDir,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          agentId: agyAgent.agentId,
          executionContextKey: agyContextKey,
          providerType: "antigravity",
        });
        const codexS2RuntimeHome = computeRuntimeHomeDir({
          stateDir,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          agentId: codexAgent.agentId,
          executionContextKey: codexContextKey,
          providerType: "codex",
        });
        expect(
          existsSync(
            path.join(
              agyS2EffectiveWorkspace,
              "playground",
              "e2e-runtime-records.jsonl",
            ),
          ),
          `expected runtime records in effective workspace ${agyS2EffectiveWorkspace}`,
        ).toBe(true);
        expect(
          existsSync(
            path.join(
              codexS2EffectiveWorkspace,
              "playground",
              "e2e-runtime-records.jsonl",
            ),
          ),
          `expected runtime records in effective workspace ${codexS2EffectiveWorkspace}`,
        ).toBe(true);
        const agyS2Records = readRuntimeRecords(
          agyS2EffectiveWorkspace,
          path.join(
            agyS2RuntimeHome,
            "gemini",
            "antigravity-cli",
            "brain",
            "e2e-runtime-records.jsonl",
          ),
        );
        const codexS2Records = readRuntimeRecords(
          codexS2EffectiveWorkspace,
          path.join(codexS2RuntimeHome, "e2e-runtime-records.jsonl"),
        );
        expect(
          agyS2Records.filter((r) => r.method === "session/new"),
          `agyS2Records=${JSON.stringify(agyS2Records)}`,
        ).toHaveLength(1);
        expect(
          agyS2Records.some(
            (r) =>
              r.method === "session/resume" &&
              r.sessionId === agySessionBefore.threadId,
          ),
          `agyS2Records=${JSON.stringify(agyS2Records)}`,
        ).toBe(true);
        const agyPostRec = agyS2Records.find(
          (r) => r.method === "session/prompt" && r.turnToken === "s2_post_agy",
        );
        expect(agyPostRec?.sessionMode).toBe("resume");
        expect(agyPostRec?.sessionId).toBe(agySessionBefore.threadId);

        expect(
          codexS2Records.filter((r) => r.method === "thread/start"),
          `codexS2Records=${JSON.stringify(codexS2Records)}`,
        ).toHaveLength(1);
        expect(
          codexS2Records.some(
            (r) =>
              r.method === "thread/resume" &&
              r.sessionId === codexSessionBefore.threadId,
          ),
        ).toBe(true);
        const codexPostRec = codexS2Records.find(
          (r) => r.method === "turn/start" && r.turnToken === "s2_post_codex",
        );
        expect(codexPostRec?.sessionMode).toBe("resume");
        expect(codexPostRec?.sessionId).toBe(codexSessionBefore.threadId);

        expect(daemon2.getStderr()).not.toContain("CONTEXT_VIEW_FAILED");
        expect(daemon2.getStderr()).not.toContain("context_conflict");

        const d2Exit = await daemon2.stopGracefully();
        expect(d2Exit.exitCode).toBe(0);
        expect(d2Exit.signal).toBeNull();
      } finally {
        unsubscribeReady();
      }
    }, 150_000);

    // =========================================================================
    // Scenario 3a (P1-3): Visible assistant workspace folder binding and
    // per-assistant override switching after upgrade WITH strong assertions on
    // original session ID continuity, inherited session context, preserved
    // workspace files, and PostgreSQL persisted replies.
    // =========================================================================
    it("Scenario 3a: preserves original session IDs, session context, workspace files, and DB replies across visible folder binding and override switching", async () => {
      const root = await makeTempDir("linger-upgrade-s3a-");
      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace");
      const defaultVisibleRoot = path.join(root, "VisibleDefaultRoot");
      const customFolderA = path.join(root, "CustomFolderA");
      const customFolderB = path.join(root, "CustomFolderB");
      await Promise.all([
        mkdir(defaultVisibleRoot, { recursive: true, mode: 0o700 }),
        mkdir(customFolderA, { recursive: true, mode: 0o700 }),
        mkdir(customFolderB, { recursive: true, mode: 0o700 }),
      ]);

      const grantId = "grant-upgrade-s3a";
      const activeInstanceId = "default-v0120s3visible";
      const fakeAgyPath = path.join(root, "fake-antigravity");
      await writeFile(
        fakeAgyPath,
        fakeAntigravityExecutable(process.execPath),
        { mode: 0o700 },
      );

      const stack = await RealUpgradeResumeStack.start({
        cluster: pgCluster,
        binaries,
        label: "s3a_visible",
        rootDir: root,
      });
      stacks.push(stack);
      const enrolled = await stack.enrollLocalComputer("S3a Visible Mac");

      // Bootstrap computer diagnostics with pre-upgrade daemon to create real Agents.
      const preDaemon = await spawnRealDaemon({
        binaries,
        root,
        binarySubdir: "daemon-s3a-pre",
        stateDir,
        homeDir,
        workspaceDir,
        computerId: enrolled.computerId,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        gatewayToken: enrolled.gatewayToken,
        runtimePaths: { antigravity: fakeAgyPath },
        enabledRuntimes: ["antigravity"],
      });
      await waitForDaemonReady({
        stack,
        computerId: enrolled.computerId,
        runtimes: ["antigravity"],
        daemon: preDaemon,
      });

      const agentA = await stack.createLocalAgent({
        name: "CustomFolderAgent",
        instructions: "Keep context across visible folder override switches.",
        runtimeType: "antigravity",
        model: "agy-default",
        computerId: enrolled.computerId,
        workspaceGrantId: grantId,
        openDirectRoom: true,
      });
      const agentD = await stack.createLocalAgent({
        name: "DefaultRootAgent",
        instructions: "Use the default visible workspace root.",
        runtimeType: "antigravity",
        model: "agy-default",
        computerId: enrolled.computerId,
        workspaceGrantId: grantId,
        openDirectRoom: true,
      });

      const legacyRoomId = agentA.directRoomId;
      const { roomId: roomAId } = await stack.createRoom("VisibleRoomA");
      await stack.addRoomMember(roomAId, agentA.actorId);
      const { roomId: roomBId } = await stack.createRoom("VisibleRoomB");
      await stack.addRoomMember(roomBId, agentA.actorId);
      const defaultRoomId = agentD.directRoomId;

      const legacyCtxKey = JSON.stringify([
        "meta",
        agentA.agentId,
        "room",
        legacyRoomId,
      ]);
      const roomACtxKey = JSON.stringify([
        "meta",
        agentA.agentId,
        "room",
        roomAId,
      ]);
      const roomBCtxKey = JSON.stringify([
        "meta",
        agentA.agentId,
        "room",
        roomBId,
      ]);
      const defaultCtxKey = JSON.stringify([
        "meta",
        agentD.agentId,
        "room",
        defaultRoomId,
      ]);
      const legacySessionId = "agy-sess-s3a-legacy";

      await preDaemon.stopGracefully();
      await rm(path.join(stateDir, "context-views.sqlite"), { force: true });
      await rm(path.join(stateDir, "context-views"), {
        recursive: true,
        force: true,
      });
      await rm(path.join(stateDir, "runtime-homes"), {
        recursive: true,
        force: true,
      });

      await stack.seedPreUpgradeRoomHistoryAndSession({
        roomId: legacyRoomId,
        agentId: agentA.agentId,
        agentActorId: agentA.actorId,
        executionContextKey: legacyCtxKey,
        sessionId: legacySessionId,
        configurationRevision: agentA.configurationRevision,
        profileRevision: agentA.profileRevision,
        priorQuestion: "Legacy S3a prompt",
        priorReply: "Legacy S3a reply",
      });
      await seedLegacyDaemonContextViews({
        stateDir,
        layout: "v0.11.0-no-instance-column",
        rows: [
          {
            tenantId: stack.tenantId,
            runnerId: enrolled.computerId,
            agentId: agentA.agentId,
            workspaceGrantId: grantId,
            executionContextKey: legacyCtxKey,
            runtimeInstanceId: "v0110-s3a-legacy",
            viewDigest: "c".repeat(64),
            legacyNoteContent: "S3A_LEGACY_UNBOUND_FILE_INTACT",
          },
        ],
      });
      await seedLegacyRuntimeHome({
        stateDir,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        agentId: agentA.agentId,
        executionContextKey: legacyCtxKey,
        providerType: "antigravity",
        sessionId: legacySessionId,
        legacyHistoryFact: "S3A_LEGACY_RH_FACT",
      });

      await stack.restartTeamHubAndNodeServices();

      // Boot upgraded daemon with default root + override CustomFolderA for agentA.
      const daemon1 = await spawnRealDaemon({
        binaries,
        root,
        binarySubdir: "daemon-s3a-folderA",
        stateDir,
        homeDir,
        workspaceDir,
        computerId: enrolled.computerId,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        gatewayToken: enrolled.gatewayToken,
        runtimePaths: { antigravity: fakeAgyPath },
        enabledRuntimes: ["antigravity"],
        assistantWorkspacesInstanceId: activeInstanceId,
        defaultAssistantWorkspaceRoot: defaultVisibleRoot,
        assistantWorkspaceOverrides: { [agentA.agentId]: customFolderA },
      });
      await waitForDaemonReady({
        stack,
        computerId: enrolled.computerId,
        runtimes: ["antigravity"],
        daemon: daemon1,
      });

      // Turn 1 across Legacy Room, Room A (CustomFolderA), and Agent D (default root).
      const legacyMsg1 = await stack.postHumanRoomMessage({
        roomId: legacyRoomId,
        text: "TURN_TOKEN=s3a_leg1 RECORD_FACT=S3A_LEG_T1 Resume legacy room under override A",
      });
      const roomAMsg1 = await stack.postHumanRoomMessage({
        roomId: roomAId,
        mentionActorId: agentA.actorId,
        mentionDisplayName: "CustomFolderAgent",
        text: "TURN_TOKEN=s3a_roomA1 RECORD_FACT=S3A_ROOMA_T1 Start Room A bound to CustomFolderA",
      });
      const defMsg1 = await stack.postHumanRoomMessage({
        roomId: defaultRoomId,
        text: "TURN_TOKEN=s3a_def1 RECORD_FACT=S3A_DEF_T1 Start default-root assistant",
      });

      const [legacyRun1, roomARun1, defRun1] = await Promise.all([
        stack.waitForRunForSourceMessage({
          contextKey: legacyCtxKey,
          sourceMessageId: legacyMsg1.messageId,
          daemonStderr: daemon1.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: roomACtxKey,
          sourceMessageId: roomAMsg1.messageId,
          daemonStderr: daemon1.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: defaultCtxKey,
          sourceMessageId: defMsg1.messageId,
          daemonStderr: daemon1.getStderr,
        }),
      ]);
      expect(legacyRun1.status, JSON.stringify(legacyRun1.terminal)).toBe(
        "succeeded",
      );
      expect(roomARun1.status, JSON.stringify(roomARun1.terminal)).toBe(
        "succeeded",
      );
      expect(defRun1.status, JSON.stringify(defRun1.terminal)).toBe(
        "succeeded",
      );

      for (const run of [legacyRun1, roomARun1, defRun1]) {
        expect(run.replyMessageIds).toHaveLength(1);
      }
      const roomASessionBeforeSwitch =
        await stack.getPersistedSession(roomACtxKey);
      const defSessionBeforeSwitch =
        await stack.getPersistedSession(defaultCtxKey);
      expect(roomASessionBeforeSwitch.threadId).toBeTruthy();
      expect(defSessionBeforeSwitch.threadId).toBeTruthy();

      expect(readVisibleBindingsDb(stateDir, legacyCtxKey)).toBeNull();
      expect(readVisibleBindingsDb(stateDir, roomACtxKey)?.visibleFolder).toBe(
        customFolderA,
      );
      const defBinding = readVisibleBindingsDb(stateDir, defaultCtxKey);
      expect(defBinding?.visibleFolder.startsWith(defaultVisibleRoot)).toBe(
        true,
      );

      // Switch agentA's override from CustomFolderA -> CustomFolderB across graceful restart!
      const d1Exit = await daemon1.stopGracefully();
      expect(d1Exit.exitCode).toBe(0);
      expect(d1Exit.signal).toBeNull();

      const daemon2 = await spawnRealDaemon({
        binaries,
        root,
        binarySubdir: "daemon-s3a-folderB",
        stateDir,
        homeDir,
        workspaceDir,
        computerId: enrolled.computerId,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        gatewayToken: enrolled.gatewayToken,
        runtimePaths: { antigravity: fakeAgyPath },
        enabledRuntimes: ["antigravity"],
        assistantWorkspacesInstanceId: activeInstanceId,
        defaultAssistantWorkspaceRoot: defaultVisibleRoot,
        assistantWorkspaceOverrides: { [agentA.agentId]: customFolderB },
      });
      await waitForDaemonReady({
        stack,
        computerId: enrolled.computerId,
        runtimes: ["antigravity"],
        daemon: daemon2,
      });

      // Turn 2 after folder override switch:
      //  - Legacy Room continues original session + Turn 1 context + legacy file!
      //  - Room A continues original session + Turn 1 context + stays bound to CustomFolderA!
      //  - Default-root Agent D continues original session + Turn 1 context!
      //  - New Room B binds under CustomFolderB!
      const legacyMsg2 = await stack.postHumanRoomMessage({
        roomId: legacyRoomId,
        text: "TURN_TOKEN=s3a_leg2 Continue legacy room after override switch",
      });
      const roomAMsg2 = await stack.postHumanRoomMessage({
        roomId: roomAId,
        mentionActorId: agentA.actorId,
        mentionDisplayName: "CustomFolderAgent",
        text: "TURN_TOKEN=s3a_roomA2 Continue Room A after override switch",
      });
      const defMsg2 = await stack.postHumanRoomMessage({
        roomId: defaultRoomId,
        text: "TURN_TOKEN=s3a_def2 Continue default-root agent after override switch",
      });
      const roomBMsg1 = await stack.postHumanRoomMessage({
        roomId: roomBId,
        mentionActorId: agentA.actorId,
        mentionDisplayName: "CustomFolderAgent",
        text: "TURN_TOKEN=s3a_roomB1 First turn in Room B bound to CustomFolderB",
      });

      const [legacyRun2, roomARun2, defRun2, roomBRun1] = await Promise.all([
        stack.waitForRunForSourceMessage({
          contextKey: legacyCtxKey,
          sourceMessageId: legacyMsg2.messageId,
          daemonStderr: daemon2.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: roomACtxKey,
          sourceMessageId: roomAMsg2.messageId,
          daemonStderr: daemon2.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: defaultCtxKey,
          sourceMessageId: defMsg2.messageId,
          daemonStderr: daemon2.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: roomBCtxKey,
          sourceMessageId: roomBMsg1.messageId,
          daemonStderr: daemon2.getStderr,
        }),
      ]);
      expect(legacyRun2.status, JSON.stringify(legacyRun2.terminal)).toBe(
        "succeeded",
      );
      expect(roomARun2.status, JSON.stringify(roomARun2.terminal)).toBe(
        "succeeded",
      );
      expect(defRun2.status, JSON.stringify(defRun2.terminal)).toBe(
        "succeeded",
      );
      expect(roomBRun1.status, JSON.stringify(roomBRun1.terminal)).toBe(
        "succeeded",
      );

      for (const run of [legacyRun2, roomARun2, defRun2, roomBRun1]) {
        expect(run.replyMessageIds).toHaveLength(1);
      }
      // Strong assertions on original session IDs, inherited context, files, and DB replies!
      const [legacyReply2, roomAReply2, defReply2, roomBReply1] =
        await Promise.all([
          stack.getMessageViaApi(legacyRoomId, legacyRun2.replyMessageIds[0]!),
          stack.getMessageViaApi(roomAId, roomARun2.replyMessageIds[0]!),
          stack.getMessageViaApi(defaultRoomId, defRun2.replyMessageIds[0]!),
          stack.getMessageViaApi(roomBId, roomBRun1.replyMessageIds[0]!),
        ]);

      expect(legacyReply2.body).toContain("mode=resume");
      expect(legacyReply2.body).toContain(`session=${legacySessionId}`);
      expect(legacyReply2.body).toContain("S3A_LEGACY_RH_FACT");
      expect(legacyReply2.body).toContain("S3A_LEG_T1");
      expect(legacyReply2.body).toContain("S3A_LEGACY_UNBOUND_FILE_INTACT");

      expect(roomAReply2.body).toContain("mode=resume");
      expect(roomAReply2.body).toContain(
        `session=${roomASessionBeforeSwitch.threadId}`,
      );
      expect(roomAReply2.body).toContain("S3A_ROOMA_T1");

      expect(defReply2.body).toContain("mode=resume");
      expect(defReply2.body).toContain(
        `session=${defSessionBeforeSwitch.threadId}`,
      );
      expect(defReply2.body).toContain("S3A_DEF_T1");

      expect(roomBReply1.body).toContain("token=s3a_roomB1");

      // Strict P1-2 runtime record assertions: 0 post-upgrade / post-switch session rebuilds!
      const legacyS3Records = readRuntimeRecords(
        readContextViewDbRow(stateDir, legacyCtxKey)!.workspacePath,
      );
      expect(legacyS3Records.some((r) => r.method === "session/new")).toBe(
        false,
      );
      const legacyPrompts = legacyS3Records.filter(
        (r) => r.method === "session/prompt",
      );
      expect(legacyPrompts.map((rec) => rec.turnToken)).toEqual([
        "s3a_leg1",
        "s3a_leg2",
      ]);
      for (const rec of legacyPrompts) {
        expect(rec.sessionMode).toBe("resume");
        expect(rec.sessionId).toBe(legacySessionId);
      }

      const roomAS3Records = readRuntimeRecords(customFolderA);
      expect(
        roomAS3Records.filter((r) => r.method === "session/new"),
      ).toHaveLength(1);
      const roomATurn2Rec = roomAS3Records.find(
        (r) => r.method === "session/prompt" && r.turnToken === "s3a_roomA2",
      );
      expect(roomATurn2Rec?.sessionMode).toBe("resume");
      expect(roomATurn2Rec?.sessionId).toBe(roomASessionBeforeSwitch.threadId);

      const defS3Records = readRuntimeRecords(defBinding!.visibleFolder);
      expect(
        defS3Records.filter((r) => r.method === "session/new"),
      ).toHaveLength(1);
      const defTurn2Rec = defS3Records.find(
        (r) => r.method === "session/prompt" && r.turnToken === "s3a_def2",
      );
      expect(defTurn2Rec?.sessionMode).toBe("resume");
      expect(defTurn2Rec?.sessionId).toBe(defSessionBeforeSwitch.threadId);

      // Verify persisted sessions in PostgreSQL kept exact original IDs!
      expect((await stack.getPersistedSession(legacyCtxKey)).threadId).toBe(
        legacySessionId,
      );
      expect((await stack.getPersistedSession(roomACtxKey)).threadId).toBe(
        roomASessionBeforeSwitch.threadId,
      );
      expect((await stack.getPersistedSession(defaultCtxKey)).threadId).toBe(
        defSessionBeforeSwitch.threadId,
      );

      // Verify visible folder bindings stayed pinned for Room A and switched for Room B!
      expect(readVisibleBindingsDb(stateDir, roomACtxKey)?.visibleFolder).toBe(
        customFolderA,
      );
      expect(readVisibleBindingsDb(stateDir, roomBCtxKey)?.visibleFolder).toBe(
        customFolderB,
      );
      expect(
        existsSync(
          path.join(customFolderA, "playground", "agy-turn-s3a_roomA1.txt"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          path.join(customFolderA, "playground", "agy-turn-s3a_roomA2.txt"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          path.join(customFolderB, "playground", "agy-turn-s3a_roomB1.txt"),
        ),
      ).toBe(true);
      expect(
        existsSync(
          path.join(
            defBinding!.visibleFolder,
            "playground",
            "agy-turn-s3a_def1.txt",
          ),
        ),
      ).toBe(true);

      const d2Exit = await daemon2.stopGracefully();
      expect(d2Exit.exitCode).toBe(0);
      expect(d2Exit.signal).toBeNull();
    }, 150_000);

    // =========================================================================
    // Scenario 3b: Real cross-instance fail-closed security negative boundary
    // against real TeamHub + PostgreSQL (non-empty foreign instance_id MUST be
    // rejected with CONTEXT_VIEW_FAILED / context_conflict, 0 replies, 0 spawns).
    // =========================================================================
    it("Scenario 3b: strictly fails closed with CONTEXT_VIEW_FAILED / context_conflict for a retained Context View belonging to a foreign non-empty instance", async () => {
      const root = await makeTempDir("linger-upgrade-s3b-");
      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace");
      const grantId = "grant-upgrade-s3b";
      const activeInstanceId = "default-v0120s3bactive";
      const foreignInstanceId = "other-home-foreign999";

      const fakeAgyPath = path.join(root, "fake-antigravity");
      await writeFile(
        fakeAgyPath,
        fakeAntigravityExecutable(process.execPath),
        { mode: 0o700 },
      );

      const stack = await RealUpgradeResumeStack.start({
        cluster: pgCluster,
        binaries,
        label: "s3b_foreign",
        rootDir: root,
      });
      stacks.push(stack);
      const enrolled = await stack.enrollLocalComputer("S3b Security Mac");

      const preDaemon = await spawnRealDaemon({
        binaries,
        root,
        binarySubdir: "daemon-s3b-pre",
        stateDir,
        homeDir,
        workspaceDir,
        computerId: enrolled.computerId,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        gatewayToken: enrolled.gatewayToken,
        runtimePaths: { antigravity: fakeAgyPath },
        enabledRuntimes: ["antigravity"],
      });
      await waitForDaemonReady({
        stack,
        computerId: enrolled.computerId,
        runtimes: ["antigravity"],
        daemon: preDaemon,
      });

      const foreignAgent = await stack.createLocalAgent({
        name: "ForeignInstanceAgent",
        instructions:
          "Must fail closed when Context View is owned by another instance.",
        runtimeType: "antigravity",
        model: "agy-default",
        computerId: enrolled.computerId,
        workspaceGrantId: grantId,
        openDirectRoom: true,
      });
      const foreignRoomId = foreignAgent.directRoomId;
      const foreignCtxKey = JSON.stringify([
        "meta",
        foreignAgent.agentId,
        "room",
        foreignRoomId,
      ]);

      await preDaemon.stopGracefully();
      await rm(path.join(stateDir, "context-views.sqlite"), { force: true });
      await rm(path.join(stateDir, "context-views"), {
        recursive: true,
        force: true,
      });

      await stack.seedPreUpgradeRoomHistoryAndSession({
        roomId: foreignRoomId,
        agentId: foreignAgent.agentId,
        agentActorId: foreignAgent.actorId,
        executionContextKey: foreignCtxKey,
        sessionId: "agy-sess-foreign-owned",
        configurationRevision: foreignAgent.configurationRevision,
        profileRevision: foreignAgent.profileRevision,
        priorQuestion: "Foreign instance prior prompt",
        priorReply: "Foreign instance prior reply",
      });
      await seedLegacyDaemonContextViews({
        stateDir,
        layout: "v0.12.0-empty-instance-rows",
        rows: [
          {
            tenantId: stack.tenantId,
            runnerId: enrolled.computerId,
            agentId: foreignAgent.agentId,
            workspaceGrantId: grantId,
            executionContextKey: foreignCtxKey,
            runtimeInstanceId: "v0120-foreign-rt",
            viewDigest: "f".repeat(64),
            instanceId: foreignInstanceId,
            legacyNoteContent: "FOREIGN_INSTANCE_SECRET_MUST_NOT_LEAK",
          },
        ],
      });

      await stack.restartTeamHubAndNodeServices();

      const daemon = await spawnRealDaemon({
        binaries,
        root,
        binarySubdir: "daemon-s3b-active",
        stateDir,
        homeDir,
        workspaceDir,
        computerId: enrolled.computerId,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        gatewayToken: enrolled.gatewayToken,
        runtimePaths: { antigravity: fakeAgyPath },
        enabledRuntimes: ["antigravity"],
        assistantWorkspacesInstanceId: activeInstanceId,
      });
      await waitForDaemonReady({
        stack,
        computerId: enrolled.computerId,
        runtimes: ["antigravity"],
        daemon,
      });

      const msg = await stack.postHumanRoomMessage({
        roomId: foreignRoomId,
        text: "TURN_TOKEN=s3b_foreign Must fail closed with context_conflict",
      });
      const run = await stack.waitForRunForSourceMessage({
        contextKey: foreignCtxKey,
        sourceMessageId: msg.messageId,
        daemonStderr: daemon.getStderr,
      });

      expect(run.status).toBe("failed");
      const detail = String(
        (run.terminal?.failure as { detail?: string } | undefined)?.detail ??
          "",
      );
      expect(detail).toContain("stage=context_view");
      expect(detail).toContain("CONTEXT_VIEW_FAILED");
      expect(detail).toContain("context_conflict");
      expect(daemon.getStderr()).toContain("belongs to another instance");

      // Foreign instance ownership stayed strictly untouched; 0 replies; 0 spawns.
      expect(readContextViewDbRow(stateDir, foreignCtxKey)?.instanceId).toBe(
        foreignInstanceId,
      );
      expect(run.replyMessageIds).toHaveLength(0);
      const foreignViewDir = readContextViewDbRow(
        stateDir,
        foreignCtxKey,
      )!.workspacePath;
      expect(readRuntimeRecords(foreignViewDir)).toHaveLength(0);

      const dExit = await daemon.stopGracefully();
      expect(dExit.exitCode).toBe(0);
      expect(dExit.signal).toBeNull();
    }, 120_000);

    // =========================================================================
    // Scenario 4 (P1-4 & P2-1, anti-regression #1999): Heterogeneous Runtime
    // coexistence & isolation with FAIL-CLOSED probe gate, ZERO 400ms magic
    // sleep, >=2 pre-readiness queued Antigravity messages AND strict separate
    // batched delivery order (Batch 1 -> Batch 2 -> Batch 3, 3 distinct runs
    // and 3 distinct persisted Room messages in monotonic room_seq order).
    // =========================================================================
    it("Scenario 4 (#1999): isolates ready Codex from gated Antigravity and delivers queued and batched Antigravity replies in strict 1 -> 2 -> 3 FIFO order", async () => {
      const root = await makeTempDir("linger-upgrade-s4-");
      const stateDir = path.join(root, "state");
      const homeDir = path.join(root, "home");
      const workspaceDir = path.join(root, "workspace");
      const grantId = "grant-upgrade-s4";
      const activeInstanceId = "default-v0120s4iso";
      const probeGateFile = path.join(root, "release-antigravity-probe.gate");
      const turn1StartedFileName = "s4-turn1-started.flag";
      const turn1ReleaseFile = path.join(root, "s4-turn1-release.flag");
      const turn2StartedFileName = "s4-turn2-started.flag";
      const turn2ReleaseFile = path.join(root, "s4-turn2-release.flag");

      const fakeCodexPath = path.join(root, "fake-codex-ready");
      const fakeAgyUngatedPath = path.join(root, "fake-agy-ungated");
      const fakeAgyGatedPath = path.join(root, "fake-agy-gated");
      await writeFile(
        fakeCodexPath,
        fakeCodexExecutable(process.execPath, {
          requireSeededRuntimeHome: true,
        }),
        { mode: 0o700 },
      );
      await writeFile(
        fakeAgyUngatedPath,
        fakeAntigravityExecutable(process.execPath),
        { mode: 0o700 },
      );
      await writeFile(
        fakeAgyGatedPath,
        fakeAntigravityExecutable(process.execPath, {
          probeGateFile,
          probeGateTimeoutMs: 45_000,
          requireSeededRuntimeHome: true,
          turnHolds: [
            {
              matchToken: "s4_fifo_1",
              startedFileName: turn1StartedFileName,
              releaseFile: turn1ReleaseFile,
              timeoutMs: 30_000,
            },
            {
              matchToken: "s4_batch_2",
              startedFileName: turn2StartedFileName,
              releaseFile: turn2ReleaseFile,
              timeoutMs: 30_000,
            },
          ],
        }),
        { mode: 0o700 },
      );

      const stack = await RealUpgradeResumeStack.start({
        cluster: pgCluster,
        binaries,
        label: "s4_hetero",
        rootDir: root,
      });
      stacks.push(stack);
      const enrolled = await stack.enrollLocalComputer("S4 Hetero Mac");

      // Pre-register both Agents cleanly while both runtimes are visible.
      const preDaemon = await spawnRealDaemon({
        binaries,
        root,
        binarySubdir: "daemon-s4-pre",
        stateDir,
        homeDir,
        workspaceDir,
        computerId: enrolled.computerId,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        grantId,
        gatewayWsUrl: stack.gatewayWsUrl,
        gatewayToken: enrolled.gatewayToken,
        runtimePaths: {
          codex: fakeCodexPath,
          antigravity: fakeAgyUngatedPath,
        },
        enabledRuntimes: ["codex", "antigravity"],
        preferredRuntime: "codex",
      });
      await waitForDaemonReady({
        stack,
        computerId: enrolled.computerId,
        runtimes: ["codex", "antigravity"],
        daemon: preDaemon,
      });

      const codexAgent = await stack.createLocalAgent({
        name: "HeteroCodex",
        instructions:
          "Resume Codex immediately while Antigravity is still backfilling.",
        runtimeType: "codex",
        model: "codex-default",
        computerId: enrolled.computerId,
        workspaceGrantId: grantId,
        openDirectRoom: true,
      });
      const agyAgent = await stack.createLocalAgent({
        name: "HeteroAgy",
        instructions:
          "Deliver queued messages in strict FIFO order once ready.",
        runtimeType: "antigravity",
        model: "agy-default",
        computerId: enrolled.computerId,
        workspaceGrantId: grantId,
        openDirectRoom: true,
      });

      const codexRoomId = codexAgent.directRoomId;
      const agyRoomId = agyAgent.directRoomId;
      const codexCtxKey = JSON.stringify([
        "meta",
        codexAgent.agentId,
        "room",
        codexRoomId,
      ]);
      const agyCtxKey = JSON.stringify([
        "meta",
        agyAgent.agentId,
        "room",
        agyRoomId,
      ]);
      const codexThreadId = "codex-thr-s4-retained";
      const agySessionId = "agy-sess-s4-retained";

      await preDaemon.stopGracefully();
      await rm(path.join(stateDir, "context-views.sqlite"), { force: true });
      await rm(path.join(stateDir, "context-views"), {
        recursive: true,
        force: true,
      });
      await rm(path.join(stateDir, "runtime-homes"), {
        recursive: true,
        force: true,
      });

      await stack.seedPreUpgradeRoomHistoryAndSession({
        roomId: codexRoomId,
        agentId: codexAgent.agentId,
        agentActorId: codexAgent.actorId,
        executionContextKey: codexCtxKey,
        sessionId: codexThreadId,
        configurationRevision: codexAgent.configurationRevision,
        profileRevision: codexAgent.profileRevision,
        priorQuestion: "S4 Codex prior",
        priorReply: "S4 Codex reply",
      });
      await stack.seedPreUpgradeRoomHistoryAndSession({
        roomId: agyRoomId,
        agentId: agyAgent.agentId,
        agentActorId: agyAgent.actorId,
        executionContextKey: agyCtxKey,
        sessionId: agySessionId,
        configurationRevision: agyAgent.configurationRevision,
        profileRevision: agyAgent.profileRevision,
        priorQuestion: "S4 Agy prior",
        priorReply: "S4 Agy reply",
      });
      await seedLegacyDaemonContextViews({
        stateDir,
        layout: "v0.11.0-no-instance-column",
        rows: [
          {
            tenantId: stack.tenantId,
            runnerId: enrolled.computerId,
            agentId: codexAgent.agentId,
            workspaceGrantId: grantId,
            executionContextKey: codexCtxKey,
            runtimeInstanceId: "v0110-s4-codex",
            viewDigest: "1".repeat(64),
            legacyNoteContent: "S4_CODEX_LEGACY_OK",
          },
          {
            tenantId: stack.tenantId,
            runnerId: enrolled.computerId,
            agentId: agyAgent.agentId,
            workspaceGrantId: grantId,
            executionContextKey: agyCtxKey,
            runtimeInstanceId: "v0110-s4-agy",
            viewDigest: "2".repeat(64),
            legacyNoteContent: "S4_AGY_LEGACY_OK",
          },
        ],
      });
      await seedLegacyRuntimeHome({
        stateDir,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        agentId: codexAgent.agentId,
        executionContextKey: codexCtxKey,
        providerType: "codex",
        sessionId: codexThreadId,
        legacyHistoryFact: "S4_CODEX_RH",
      });
      await seedLegacyRuntimeHome({
        stateDir,
        tenantId: stack.tenantId,
        ownerActorId: stack.ownerActorId,
        agentId: agyAgent.agentId,
        executionContextKey: agyCtxKey,
        providerType: "antigravity",
        sessionId: agySessionId,
        legacyHistoryFact: "S4_AGY_RH",
      });

      await stack.restartTeamHubAndNodeServices();

      const observedWarnings: Array<{
        readonly atMs: number;
        readonly line: string;
      }> = [];
      vi.stubEnv("AGENT_LOG_LEVEL", "warn");
      const warnSpy = vi
        .spyOn(console, "warn")
        .mockImplementation((...args) => {
          observedWarnings.push({
            atMs: Date.now(),
            line: args.map((arg) => String(arg)).join(" "),
          });
        });

      const barrierAbort = new AbortController();
      let unscopedBarrierReleasedAtMs: number | null = null;
      let agyBarrierReleasedAtMs: number | null = null;
      let unscopedBarrierPromise: Promise<void> = Promise.resolve();
      let agyBarrierPromise: Promise<void> = Promise.resolve();

      let codexOpStartedAtMs: number | null = null;
      let codexOpCompletedAtMs: number | null = null;
      let unscopedPendingAtCodexStart: boolean | null = null;
      let agyPendingAtCodexStart: boolean | null = null;
      let unscopedPendingAtCodexComplete: boolean | null = null;
      let agyPendingAtCodexComplete: boolean | null = null;
      let syncTimeoutBeforeCodexComplete: boolean | null = null;
      let placementUnavailableBeforeCodexComplete: boolean | null = null;
      let probeGateClosedAtCodexComplete: boolean | null = null;
      const origStartOp = stack.gateway.startOperation.bind(stack.gateway);
      const startOpSpy = vi
        .spyOn(stack.gateway, "startOperation")
        .mockImplementation(async (target) => {
          const op = await origStartOp(target);
          if (target.agentId === codexAgent.agentId) {
            codexOpStartedAtMs = Date.now();
            unscopedPendingAtCodexStart = unscopedBarrierReleasedAtMs === null;
            agyPendingAtCodexStart = agyBarrierReleasedAtMs === null;
            void op.result.then(
              () => {
                codexOpCompletedAtMs = Date.now();
                unscopedPendingAtCodexComplete =
                  unscopedBarrierReleasedAtMs === null;
                agyPendingAtCodexComplete = agyBarrierReleasedAtMs === null;
                syncTimeoutBeforeCodexComplete = observedWarnings.some((w) =>
                  w.line.includes(
                    "runner.connection.runtime_diagnostics_sync_timeout",
                  ),
                );
                placementUnavailableBeforeCodexComplete = observedWarnings.some(
                  (w) => w.line.includes("runner.placement.unavailable"),
                );
                probeGateClosedAtCodexComplete = !existsSync(probeGateFile);
              },
              () => undefined,
            );
          }
          return op;
        });

      let daemon!: SpawnedDaemon;
      try {
        // Boot upgraded daemon with Codex ready and Antigravity strictly gated.
        daemon = await spawnRealDaemon({
          binaries,
          root,
          binarySubdir: "daemon-s4-live",
          stateDir,
          homeDir,
          workspaceDir,
          computerId: enrolled.computerId,
          tenantId: stack.tenantId,
          ownerActorId: stack.ownerActorId,
          grantId,
          gatewayWsUrl: stack.gatewayWsUrl,
          gatewayToken: enrolled.gatewayToken,
          runtimePaths: {
            codex: fakeCodexPath,
            antigravity: fakeAgyGatedPath,
          },
          enabledRuntimes: ["codex", "antigravity"],
          preferredRuntime: "codex",
          assistantWorkspacesInstanceId: activeInstanceId,
        });

        // Step 1: Wait until Codex is ready while Antigravity is STILL gated & unready!
        await waitForDaemonReady({
          stack,
          computerId: enrolled.computerId,
          runtimes: ["codex"],
          daemon,
        });
        expect(
          stack.gateway.runtimeModels(enrolled.computerId, "antigravity") ?? [],
        ).toEqual([]);

        // Step 2: Verify ready Codex resumes immediately with ZERO blocking from gated Antigravity!
        // Regression guard (#2836): attach live unscoped and Antigravity barrier
        // observers BEFORE posting codexMsg, and capture barrier/timeout state
        // synchronously at Codex's exact operation start & completion events so
        // delayed post-completion readback polling can never false-fail even if
        // the 10s barrier later expires during readback.
        expect(existsSync(probeGateFile)).toBe(false);
        unscopedBarrierPromise = stack.gateway
          .awaitInitialRuntimeDiagnostics(
            enrolled.computerId,
            barrierAbort.signal,
          )
          .then(
            () => {
              unscopedBarrierReleasedAtMs = Date.now();
            },
            () => undefined,
          );
        agyBarrierPromise = stack.gateway
          .awaitInitialRuntimeDiagnostics(
            enrolled.computerId,
            barrierAbort.signal,
            "antigravity",
          )
          .then(
            () => {
              agyBarrierReleasedAtMs = Date.now();
            },
            () => undefined,
          );
        await stack.gateway.awaitInitialRuntimeDiagnostics(
          enrolled.computerId,
          AbortSignal.timeout(1_000),
          "codex",
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(unscopedBarrierReleasedAtMs).toBeNull();
        expect(agyBarrierReleasedAtMs).toBeNull();

        const codexMsg = await stack.postHumanRoomMessage({
          roomId: codexRoomId,
          text: "TURN_TOKEN=s4_codex_unblocked Resume Codex while Antigravity probe gate is closed",
        });
        const codexRun = await stack.waitForRunForSourceMessage({
          contextKey: codexCtxKey,
          sourceMessageId: codexMsg.messageId,
          daemonStderr: daemon.getStderr,
        });
        await vi.waitFor(() => expect(codexOpCompletedAtMs).not.toBeNull());
        expect(existsSync(probeGateFile)).toBe(false);
        expect(codexRun.status, JSON.stringify(codexRun.terminal)).toBe(
          "succeeded",
        );
        // Causal assertions captured synchronously at Codex start & completion:
        // under the old computer-wide 10s barrier, syncTimeout fires BEFORE
        // Codex can start/complete so every one of these fails deterministically.
        expect(codexOpStartedAtMs).not.toBeNull();
        expect(unscopedPendingAtCodexStart).toBe(true);
        expect(agyPendingAtCodexStart).toBe(true);
        expect(unscopedPendingAtCodexComplete).toBe(true);
        expect(agyPendingAtCodexComplete).toBe(true);
        expect(syncTimeoutBeforeCodexComplete).toBe(false);
        expect(placementUnavailableBeforeCodexComplete).toBe(false);
        expect(probeGateClosedAtCodexComplete).toBe(true);
        expect(
          unscopedBarrierReleasedAtMs === null ||
            unscopedBarrierReleasedAtMs >= codexOpCompletedAtMs!,
        ).toBe(true);
        expect(codexRun.replyMessageIds).toHaveLength(1);
        const codexReply = await stack.getMessageViaApi(
          codexRoomId,
          codexRun.replyMessageIds[0]!,
        );
        expect(codexReply.body).toContain("token=s4_codex_unblocked");
        expect(codexReply.body).toContain(`thread=${codexThreadId}`);
        // Confirm Antigravity was STILL unready when Codex finished!
        expect(
          stack.gateway.runtimeModels(enrolled.computerId, "antigravity") ?? [],
        ).toEqual([]);
      } finally {
        barrierAbort.abort();
        await Promise.all([unscopedBarrierPromise, agyBarrierPromise]);
        startOpSpy.mockRestore();
        warnSpy.mockRestore();
        vi.unstubAllEnvs();
      }

      // Step 3: While Antigravity gate is STILL CLOSED, send 2 sequential messages
      // and deterministically verify via PostgreSQL that BOTH are queued/pending
      // with ZERO premature drops, ZERO failures, and ZERO premature deliveries.
      const agyMsg1 = await stack.postHumanRoomMessage({
        roomId: agyRoomId,
        text: "TURN_TOKEN=s4_fifo_1 RECORD_FACT=S4_FIFO_1_DONE First queued Antigravity message",
      });
      const agyMsg2 = await stack.postHumanRoomMessage({
        roomId: agyRoomId,
        text: "TURN_TOKEN=s4_fifo_2 RECORD_FACT=S4_FIFO_2_DONE Second queued Antigravity message",
      });

      await waitUntil(async () => {
        const inputs = await stack.inspectInputsForSourceMessages({
          contextKey: agyCtxKey,
          sourceMessageIds: [agyMsg1.messageId, agyMsg2.messageId],
        });
        return inputs.length === 2;
      }, "both queued Antigravity messages persisted in agent_runtime_inputs");

      const queuedSnapshot = await stack.inspectInputsForSourceMessages({
        contextKey: agyCtxKey,
        sourceMessageIds: [agyMsg1.messageId, agyMsg2.messageId],
      });
      expect(queuedSnapshot).toHaveLength(2);
      for (const item of queuedSnapshot) {
        expect(item.runStatus).not.toBe("succeeded");
        expect(item.runStatus).not.toBe("failed");
      }
      expect(
        stack.gateway.runtimeModels(enrolled.computerId, "antigravity") ?? [],
      ).toEqual([]);

      // Step 4: Explicitly open the probe gate and wait deterministically for
      // live `runtime_diagnostics` to report Antigravity ready AND Run 1 to begin.
      await writeFile(probeGateFile, "released\n", { mode: 0o600 });
      await waitForDaemonReady({
        stack,
        computerId: enrolled.computerId,
        runtimes: ["codex", "antigravity"],
        daemon,
        timeoutMs: 30_000,
      });
      await waitUntil(
        () => {
          const row = readContextViewDbRow(stateDir, agyCtxKey);
          return Boolean(
            row &&
            existsSync(
              path.join(row.workspacePath, "playground", turn1StartedFileName),
            ),
          );
        },
        "Antigravity Run 1 started executing after gate release",
        30_000,
      );

      // Enqueue Batch 2 (`s4_batch_2`) while Batch 1 (`s4_fifo_1`, `s4_fifo_2`)
      // is actively executing, then release Batch 1 -> wait for Batch 2 to start
      // and hold -> enqueue Batch 3 (`s4_batch_3`) -> release Batch 2!
      // This proves BOTH pre-readiness multi-message queuing AND strict separate
      // batched delivery order `Batch 1 -> Batch 2 -> Batch 3` (P2-1) with ZERO
      // reordering or coalesced hiding between Batch 2 and Batch 3!
      const agyMsgBatch2 = await stack.postHumanRoomMessage({
        roomId: agyRoomId,
        text: "TURN_TOKEN=s4_batch_2 RECORD_FACT=S4_BATCH_2_DONE Separate Batch 2 queued behind active Batch 1",
      });
      await waitUntil(async () => {
        const inputs = await stack.inspectInputsForSourceMessages({
          contextKey: agyCtxKey,
          sourceMessageIds: [agyMsgBatch2.messageId],
        });
        return inputs.length === 1;
      }, "s4_batch_2 persisted in agent_runtime_inputs while Batch 1 is active");

      // Release Batch 1 and deterministically wait for Batch 2 to enter its hold!
      await writeFile(turn1ReleaseFile, "go\n", { mode: 0o600 });
      await waitUntil(
        () => {
          const row = readContextViewDbRow(stateDir, agyCtxKey);
          return Boolean(
            row &&
            existsSync(
              path.join(row.workspacePath, "playground", turn2StartedFileName),
            ),
          );
        },
        "Antigravity Batch 2 started executing after Batch 1 finished",
        30_000,
      );

      // Enqueue Batch 3 (`s4_batch_3`) while Batch 2 is actively held!
      const agyMsgBatch3 = await stack.postHumanRoomMessage({
        roomId: agyRoomId,
        text: "TURN_TOKEN=s4_batch_3 Separate Batch 3 queued behind active Batch 2",
      });
      await waitUntil(async () => {
        const inputs = await stack.inspectInputsForSourceMessages({
          contextKey: agyCtxKey,
          sourceMessageIds: [agyMsgBatch3.messageId],
        });
        return inputs.length === 1;
      }, "s4_batch_3 persisted in agent_runtime_inputs while Batch 2 is active");

      // Release Batch 2 and wait for ALL batches (1, 2, 3) to complete!
      await writeFile(turn2ReleaseFile, "go\n", { mode: 0o600 });

      const [agyRun1, agyRun2, agyRunBatch2, agyRunBatch3] = await Promise.all([
        stack.waitForRunForSourceMessage({
          contextKey: agyCtxKey,
          sourceMessageId: agyMsg1.messageId,
          timeoutMs: 45_000,
          daemonStderr: daemon.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: agyCtxKey,
          sourceMessageId: agyMsg2.messageId,
          timeoutMs: 45_000,
          daemonStderr: daemon.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: agyCtxKey,
          sourceMessageId: agyMsgBatch2.messageId,
          timeoutMs: 45_000,
          daemonStderr: daemon.getStderr,
        }),
        stack.waitForRunForSourceMessage({
          contextKey: agyCtxKey,
          sourceMessageId: agyMsgBatch3.messageId,
          timeoutMs: 45_000,
          daemonStderr: daemon.getStderr,
        }),
      ]);
      expect(agyRun1.status, JSON.stringify(agyRun1.terminal)).toBe(
        "succeeded",
      );
      expect(agyRun2.status, JSON.stringify(agyRun2.terminal)).toBe(
        "succeeded",
      );
      expect(agyRunBatch2.status, JSON.stringify(agyRunBatch2.terminal)).toBe(
        "succeeded",
      );
      expect(agyRunBatch3.status, JSON.stringify(agyRunBatch3.terminal)).toBe(
        "succeeded",
      );
      expect(agyRun1.replyMessageIds).toHaveLength(1);
      expect(agyRun2.replyMessageIds).toHaveLength(1);
      expect(agyRunBatch2.replyMessageIds).toHaveLength(1);
      expect(agyRunBatch3.replyMessageIds).toHaveLength(1);

      // Strictly assert 3 pairwise distinct runs & 3 pairwise distinct reply
      // messages across Batch 1 -> Batch 2 -> Batch 3 (P2-1: 2 -> 3 cannot be
      // reordered or merged)!
      expect(agyRunBatch2.runId).not.toBe(agyRun1.runId);
      expect(agyRunBatch2.runId).not.toBe(agyRun2.runId);
      expect(agyRunBatch3.runId).not.toBe(agyRun1.runId);
      expect(agyRunBatch3.runId).not.toBe(agyRun2.runId);
      expect(agyRunBatch3.runId).not.toBe(agyRunBatch2.runId);
      expect(agyRunBatch2.replyMessageIds[0]).not.toBe(
        agyRun1.replyMessageIds[0],
      );
      expect(agyRunBatch3.replyMessageIds[0]).not.toBe(
        agyRunBatch2.replyMessageIds[0],
      );

      const [agyReply1, agyReplyBatch2, agyReplyBatch3] = await Promise.all([
        stack.getMessageViaApi(agyRoomId, agyRun1.replyMessageIds[0]!),
        stack.getMessageViaApi(agyRoomId, agyRunBatch2.replyMessageIds[0]!),
        stack.getMessageViaApi(agyRoomId, agyRunBatch3.replyMessageIds[0]!),
      ]);
      // Pre-readiness queued messages s4_fifo_1 & s4_fifo_2 both delivered in exact FIFO order!
      const orderedReplies = [{ run: agyRun1, reply: agyReply1 }];
      if (agyRun1.runId === agyRun2.runId) {
        expect(agyRun2.replyMessageIds).toEqual(agyRun1.replyMessageIds);
        expect(agyReply1.body).toContain("tokens=s4_fifo_1,s4_fifo_2");
      } else {
        const agyReply2 = await stack.getMessageViaApi(
          agyRoomId,
          agyRun2.replyMessageIds[0]!,
        );
        expect(agyReply1.body).toContain("token=s4_fifo_1");
        expect(agyReply2.body).toContain("token=s4_fifo_2");
        expect(agyReply2.body).toContain("mode=resume");
        expect(agyReply2.body).toContain(`session=${agySessionId}`);
        orderedReplies.push({ run: agyRun2, reply: agyReply2 });
      }
      expect(agyReply1.body).toContain("mode=resume");
      expect(agyReply1.body).toContain(`session=${agySessionId}`);

      // Batch 2 MUST run strictly after Batch 1 (observing S4_FIFO_1_DONE & S4_FIFO_2_DONE)
      // and BEFORE Batch 3 (not yet having S4_BATCH_2_DONE in historyBefore).
      expect(agyReplyBatch2.body).toContain("mode=resume");
      expect(agyReplyBatch2.body).toContain("token=s4_batch_2");
      expect(agyReplyBatch2.body).toContain(`session=${agySessionId}`);
      expect(agyReplyBatch2.body).toContain("S4_FIFO_1_DONE");
      expect(agyReplyBatch2.body).toContain("S4_FIFO_2_DONE");
      expect(agyReplyBatch2.body).not.toContain("S4_BATCH_2_DONE");

      // Batch 3 MUST run strictly after Batch 2 (observing S4_FIFO_1_DONE, S4_FIFO_2_DONE,
      // AND S4_BATCH_2_DONE from native runtime-homes)!
      expect(agyReplyBatch3.body).toContain("mode=resume");
      expect(agyReplyBatch3.body).toContain("token=s4_batch_3");
      expect(agyReplyBatch3.body).toContain(`session=${agySessionId}`);
      expect(agyReplyBatch3.body).toContain("S4_FIFO_1_DONE");
      expect(agyReplyBatch3.body).toContain("S4_FIFO_2_DONE");
      expect(agyReplyBatch3.body).toContain("S4_BATCH_2_DONE");

      // A split first batch has two separate replies before Batch 2.
      orderedReplies.push(
        { run: agyRunBatch2, reply: agyReplyBatch2 },
        { run: agyRunBatch3, reply: agyReplyBatch3 },
      );
      const timeline = await stack.listRoomMessagesViaApi(agyRoomId);
      let previousIndex = -1;
      let previousSeq = -1;
      for (const { run, reply } of orderedReplies) {
        expect(reply.id).toBe(run.replyMessageIds[0]);
        const index = timeline.findIndex((m) => m.id === reply.id);
        expect(index).toBeGreaterThan(previousIndex);
        expect(reply.room_seq!).toBeGreaterThan(previousSeq);
        previousIndex = index;
        previousSeq = reply.room_seq!;
      }

      // Verify exact flattened FIFO token order across runtime execution records,
      // 0 session/new / thread/start rebuilds, and strict sessionMode === "resume" (P1-2)!
      const agyViewDir = readContextViewDbRow(
        stateDir,
        agyCtxKey,
      )!.workspacePath;
      const agyRecords = readRuntimeRecords(agyViewDir);
      const agyPromptRecs = agyRecords.filter(
        (r) => r.method === "session/prompt",
      );
      const agyPromptTokenSequence = agyPromptRecs.flatMap(
        (r) => r.turnTokens ?? (r.turnToken ? [r.turnToken] : []),
      );
      expect(agyPromptTokenSequence).toEqual([
        "s4_fifo_1",
        "s4_fifo_2",
        "s4_batch_2",
        "s4_batch_3",
      ]);
      expect(agyRecords.some((r) => r.method === "session/new")).toBe(false);
      for (const rec of agyPromptRecs) {
        expect(rec.sessionMode).toBe("resume");
        expect(rec.sessionId).toBe(agySessionId);
      }

      const codexViewDir = readContextViewDbRow(
        stateDir,
        codexCtxKey,
      )!.workspacePath;
      const codexRecords = readRuntimeRecords(codexViewDir);
      expect(codexRecords.some((r) => r.method === "thread/start")).toBe(false);
      const codexTurns = codexRecords.filter((r) => r.method === "turn/start");
      expect(codexTurns.map((rec) => rec.turnToken)).toEqual([
        "s4_codex_unblocked",
      ]);
      for (const rec of codexTurns) {
        expect(rec.sessionMode).toBe("resume");
        expect(rec.sessionId).toBe(codexThreadId);
      }

      const dExit = await daemon.stopGracefully();
      expect(dExit.exitCode).toBe(0);
      expect(dExit.signal).toBeNull();
    }, 150_000);
  },
);
