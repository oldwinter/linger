import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { composeContextFeatures } from "../../../src/agent/agent-features/compose.js";
import type { FeatureContext } from "../../../src/agent/agent-features/contracts.js";
import { createRoomReplyGuardFeature } from "../../../src/agent/agent-features/room-reply-guard/index.js";
import type { ExecutionContextKey } from "../../../src/agent/executor/context-ref.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type { Message } from "../../../src/agent/executor/types.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import {
  createTeamHubAgentCliCredentialIssuer,
  type AgentCliCredentialIssuer,
} from "../../../src/agent/runner-gateway/agent-cli-credential-issuer.js";
import { createComputerDaemonIdentityVerifier } from "../../../src/agent/runner-gateway/daemon-identity-verifier.js";
import { RemoteRuntimeProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";
import { RunnerGateway } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { attachRunnerGatewayWebSocket } from "../../../src/agent/runner-gateway/runner-gateway-websocket.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";
import { testRunnerPlacement } from "../test-support/local-computer-registry.js";
import { createTestRunnerCredentialAuthority } from "../test-support/runner-credential-authority.js";
import {
  createTestRunnerGateway,
  testRegistryOf,
} from "../test-support/runner-gateway.js";

const execFileAsync = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

let buildRoot: string | undefined;
let builds:
  | Promise<{ readonly daemon: string; readonly cli: string }>
  | undefined;

afterAll(async () => {
  await builds?.catch(() => undefined);
  if (buildRoot) {
    const dir = buildRoot;
    buildRoot = undefined;
    await rm(dir, { recursive: true, force: true });
  }
});

const buildOnce = (): Promise<{
  readonly daemon: string;
  readonly cli: string;
}> =>
  (builds ??= (async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-p0-e2e-build-"));
    buildRoot = root;
    const daemon = path.join(root, "linger-computer-daemon");
    const cli = path.join(root, "cli");
    const goEnv: NodeJS.ProcessEnv = { ...process.env, CGO_ENABLED: "0" };
    // Avoid host GOROOT/PATH toolchain mismatch when Go downloads or switches toolchains.
    delete goEnv.GOROOT;
    const results = await Promise.allSettled([
      execFileAsync(
        "go",
        [
          "build",
          "-trimpath",
          "-tags=linger_daemon_fixture",
          "-o",
          daemon,
          "./cmd/linger-computer-daemon",
        ],
        {
          cwd: path.resolve(process.cwd(), "../computer/local-daemon"),
          env: goEnv,
          timeout: 90_000,
        },
      ),
      execFileAsync(
        process.execPath,
        [
          path.resolve(process.cwd(), "../teamhub-cli/scripts/build-cli.mjs"),
          "--outdir",
          cli,
        ],
        { timeout: 30_000 },
      ),
    ]);
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) throw failed.reason;
    return { daemon, cli };
  })());

const processTest =
  process.env.LINGER_GO_LOCAL_DAEMON_TEST === "1" ? it : it.skip;

type BuiltinRuntime = "antigravity" | "claude" | "codex" | "pi";

interface CommittedRoomMessage {
  readonly roomId: string;
  readonly inboxId: string;
  readonly text: string;
  readonly continuing: boolean;
  readonly runId?: string;
}

const runnerToken = (
  computerId: string,
  tenantId: string,
  ownerActorId: string,
): string => {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      runner_id: computerId,
      tenant_owners: [{ tenant_id: tenantId, owner_actor_id: ownerActorId }],
    }),
  ).toString("base64url");
  return `sr1.${payload}.p0-test-signature`;
};

const createPlacingGateway = (
  options: Parameters<typeof createTestRunnerGateway>[0] = {},
): RunnerGateway => {
  const gateway = createTestRunnerGateway(options);
  const ensure = gateway.ensureReadyLocalAgentRunner.bind(gateway);
  gateway.ensureReadyLocalAgentRunner = (request) => {
    testRegistryOf(gateway).place(
      request.placement.computerId,
      testRunnerPlacement({
        agentId: request.agentId,
        tenantId: request.placement.tenantId,
        ownerActorId: request.placement.ownerActorId,
        runtimeType: request.placement.runtimeType,
        model: request.modelId,
        ...(request.reasoningEffort
          ? { reasoningEffort: request.reasoningEffort }
          : {}),
        workspaceGrantId: request.placement.workspaceGrantId,
        assignmentRevision: request.placement.assignmentRevision,
      }),
    );
    return ensure(request);
  };
  return gateway;
};

const createSilentLogger = (): {
  readonly logger: AgentLogger;
  readonly entries: Array<{
    readonly level: string;
    readonly event: string;
    readonly fields?: unknown;
  }>;
} => {
  const entries: Array<{
    readonly level: string;
    readonly event: string;
    readonly fields?: unknown;
  }> = [];
  const logger: AgentLogger = {
    log: (level, event, fields) => {
      entries.push({ level, event, fields });
    },
    child: () => logger,
  };
  return { logger, entries };
};

const makeHumanMentionMessage = (
  id: string,
  roomId: string,
  text: string,
): Message =>
  ({
    messageId: id,
    rawMessage: text,
    segments: [{ type: "text", content: text }],
    acceptedNotification: {
      inboxId: `room:${roomId}`,
      messages: [
        {
          id,
          body: text,
          mentioned: true,
          authorType: "user",
          messageKind: "conversation",
        },
      ],
    },
  }) as unknown as Message;

const makeMetaFeatureContext = (
  agentId: string,
  roomId: string,
  tenantId: string,
): FeatureContext => {
  const controller = new AbortController();
  return {
    ref: { kind: "meta", agentId, roomId },
    configurationRevision: "rev-p0",
    runtime: {},
    identity: {
      agentId,
      actorId: `actor-${agentId}`,
      agentType: "employee",
    } as unknown as FeatureContext["identity"],
    tenantId,
    actorId: `actor-${agentId}`,
    agentName: "P0 Agent",
    agent: { name: "P0 Agent", instructions: "" },
    roomKind: "direct",
    capabilities: [],
    signal: controller.signal,
    activeRunId: () => undefined,
    steer: async () => ({ status: "skipped", reason: "test" }),
    followUp: async () => ({ status: "skipped", reason: "test" }),
  };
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
 * Drains master while holding slave open until after `p.poll()` reports exit
 * (eliminating the macOS XNU `ptsclose()`/`ttywait()` `t_outq` flush race),
 * then closes slave and drains to genuine EOF/EIO under a unified monotonic
 * deadline with independent safe fd cleanup.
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
 * Generates an executable Node script simulating Antigravity ACP.
 * Modes:
 * - "reply": binds localhost TCP, runs `teamhub message send` inside a real
 *   macOS/POSIX PTY (catching Seatbelt PTY regressions), and emits ACP events.
 * - "no-reply": finishes with private assistant text only (triggers reply_not_sent).
 * - "hang": holds the turn open until cancelled.
 */
const fakeAntigravityScript = (
  nodeBin: string,
  mode: "reply" | "no-reply" | "hang",
  replyText: string,
): string => `#!/bin/sh
exec ${JSON.stringify(nodeBin)} -e '
const fs = require("node:fs");
const net = require("node:net");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
if (args[0] === "--version") {
  process.stdout.write("1.6.1\\n");
  process.exit(0);
}
const mode = ${JSON.stringify(mode)};
const replyText = ${JSON.stringify(replyText)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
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
let cancelled = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Fake", version: "1.6.1" },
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
    send({ jsonrpc: "2.0", id: req.id, result: sessionResult("agy-p0-" + seq) });
    return;
  }
  if (req.method === "session/resume" || req.method === "session/load") {
    send({ jsonrpc: "2.0", id: req.id, result: sessionResult(req.params?.sessionId || "agy-p0-1") });
    return;
  }
  if (req.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: req.id, result: { configOptions: sessionResult("agy-p0-1").configOptions } });
    return;
  }
  if (req.method === "session/cancel") {
    cancelled = true;
    if (req.id !== undefined) send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "session/prompt") {
    const sid = req.params?.sessionId || "agy-p0-1";
    if (mode === "hang") {
      const timer = setInterval(() => {
        if (cancelled) {
          clearInterval(timer);
          send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "cancelled" } });
        }
      }, 25);
      return;
    }
    if (mode === "no-reply") {
      const promptText = JSON.stringify(req.params?.prompt || "");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking through the request." },
          },
        },
      });
      if (promptText.includes("SIMULATE_PTY_ERROR")) {
        const callId = "agy-call-pty-fail";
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
              rawInput: { CommandLine: "teamhub message send --content hi" },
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
              status: "completed",
              rawOutput: {
                error: "Command failed to run: failed to create PTY: operation not permitted.",
              },
              content: [],
            },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Private scratch text never posted to Room." },
          },
        },
      });
      send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      return;
    }
    // 1. Verify localhost TCP bind works inside OS sandbox (guards #1858/#1866).
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      srv.close(() => {
        // 2. Run teamhub message send inside a real PTY (guards macOS Seatbelt PTY regression).
        const cmdLine = "teamhub message send --content " + JSON.stringify(replyText);
        const pyRunner = ${JSON.stringify(PTY_TEAMHUB_SEND_PY_RUNNER)};
        const run = spawnSync("python3", ["-c", pyRunner, replyText], { encoding: "utf8", timeout: 20000 });
        const exitCode = run.error ? 1 : (run.status ?? 1);
        const callId = "agy-call-send-1";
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
              rawInput: { CommandLine: cmdLine },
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
              content: { type: "text", text: "Done." },
            },
          },
        });
        send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      });
    });
    srv.on("error", (err) => {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "listen tcp 127.0.0.1:0: bind: " + err.message } });
    });
  }
});
' -- "$@"
`;

/**
 * Generates an executable Node script simulating Claude Code stream-json.
 * Modes:
 * - "reply": verifies CLAUDE_CODE_TMPDIR is writable via mkdir/rmdir (catching
 *   the /private/tmp/claude-501 EPERM regression), executes real `teamhub message send`,
 *   and emits Bash tool_use + tool_result + result.
 * - "undelivered": emits Bash tool_use for `teamhub message send` with is_error=true
 *   (reproducing `claude · reply_undelivered`).
 */
const fakeClaudeScript = (
  nodeBin: string,
  mode: "reply" | "undelivered",
  replyText: string,
): string => `#!/bin/sh
exec ${JSON.stringify(nodeBin)} -e '
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
if (args[0] === "--version") {
  process.stdout.write("2.1.353 (Claude Code)\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true }) + "\\n");
  process.exit(0);
}
let sessionId = "";
for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--session-id" || args[i] === "--resume") && args[i + 1]) {
    sessionId = args[i + 1];
  }
}
const mode = ${JSON.stringify(mode)};
const replyText = ${JSON.stringify(replyText)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "control_request") {
    const reqId = msg.request_id || "linger-catalog";
    const body = reqId.includes("catalog")
      ? { models: [{ value: "claude-default", displayName: "Claude default" }] }
      : {};
    send({ type: "control_response", response: { subtype: "success", request_id: reqId, response: body } });
    if (!sessionId) process.exit(0);
    return;
  }
  if (msg.type === "user") {
    const turnId = msg.uuid || "turn-claude-p0";
    send({ type: "system", subtype: "init", session_id: sessionId });
    send({ type: "user", isReplay: true, uuid: turnId, session_id: sessionId });
    const cmdLine = "teamhub message send --content " + JSON.stringify(replyText);
    const toolId = "toolu_p0_send";
    send({
      type: "assistant",
      message: {
        id: "msg-claude-tool",
        content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: cmdLine } }],
      },
    });
    if (mode === "undelivered") {
      send({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolId, is_error: true, content: "EPERM: operation not permitted, mkdir /private/tmp/claude-501/workspace" }],
        },
      });
      send({
        type: "assistant",
        message: { id: "msg-claude-end", content: [{ type: "text", text: "Shell blocked by EPERM." }] },
      });
      send({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "Shell blocked by EPERM." });
      return;
    }
    // Verify CLAUDE_CODE_TMPDIR is set and writable inside the OS sandbox.
    const claudeTmp = process.env.CLAUDE_CODE_TMPDIR;
    if (!claudeTmp) {
      send({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, is_error: true, content: "CLAUDE_CODE_TMPDIR is unset" }] },
      });
      send({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "missing CLAUDE_CODE_TMPDIR" });
      return;
    }
    const probeDir = path.join(claudeTmp, "claude-501-p0-probe");
    let isErr = false;
    let outText = "";
    try {
      fs.mkdirSync(probeDir);
      fs.rmdirSync(probeDir);
      const run = spawnSync("teamhub", ["message", "send", "--content", replyText], { encoding: "utf8", timeout: 20000 });
      isErr = Boolean(run.error) || run.status !== 0;
      outText = (run.stdout || "") + (run.stderr || "") + (run.error ? String(run.error) : "");
    } catch (err) {
      isErr = true;
      outText = String(err);
    }
    send({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, is_error: isErr, content: outText || "sent" }] },
    });
    send({
      type: "assistant",
      message: { id: "msg-claude-done", content: [{ type: "text", text: "Done." }] },
    });
    send({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: "Done." });
  }
});
' -- "$@"
`;

/**
 * Generates an executable Node script simulating Pi 1.5.2 RPC.
 * Modes:
 * - "reply": creates and removes auth.json.lock, settings.json.lock, and
 *   trust.json.lock inside PI_CODING_AGENT_DIR (catching Incident 3 EPERM),
 *   executes real `teamhub message send`, and emits Pi RPC events.
 * - "lock-eperm": rejects `prompt` with the exact Pi 1.5.2 Credential store lock
 *   failure message (reproducing `pi 1.5.2 · execution_failed`).
 */
const fakePiScript = (
  nodeBin: string,
  mode: "reply" | "lock-eperm",
  replyText: string,
): string => `#!/bin/sh
exec ${JSON.stringify(nodeBin)} -e '
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
if (args[0] === "--version") {
  process.stdout.write("1.5.2\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "check") {
  process.stdout.write(JSON.stringify({ status: "ready" }) + "\\n");
  process.exit(0);
}
let sessionId = "";
let sessionDir = "";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--session-id" && args[i + 1]) {
    sessionId = args[i + 1];
  }
  if (args[i] === "--session-dir" && args[i + 1]) {
    sessionDir = args[i + 1];
  }
}
const mode = ${JSON.stringify(mode)};
const replyText = ${JSON.stringify(replyText)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === "get_state") {
    send({
      type: "response",
      id: req.id,
      command: "get_state",
      success: true,
      data: {
        sessionId,
        isStreaming: false,
        isCompacting: false,
        pendingMessageCount: 0,
        model: { provider: "localmodels-byok", id: "p0-model", name: "P0 Model" },
        thinkingLevel: "off",
      },
    });
    return;
  }
  if (req.type === "get_available_models") {
    send({
      type: "response",
      id: req.id,
      command: "get_available_models",
      success: true,
      data: {
        models: [{ provider: "localmodels-byok", id: "p0-model", name: "P0 Model" }],
      },
    });
    return;
  }
  if (req.type === "set_model" || req.type === "set_thinking_level" || req.type === "abort") {
    send({ type: "response", id: req.id, command: req.type, success: true, data: {} });
    return;
  }
  if (req.type === "prompt") {
    if (mode === "lock-eperm") {
      send({
        type: "response",
        id: req.id,
        command: "prompt",
        success: false,
        error: "Credential store read failed for localmodels-byok: EPERM: operation not permitted, mkdir auth.json.lock",
      });
      return;
    }
    // Verify PI_CODING_AGENT_DIR supports proper-lockfile mkdir/rmdir under Seatbelt.
    const agentDir = process.env.PI_CODING_AGENT_DIR;
    if (!agentDir) {
      send({ type: "response", id: req.id, command: "prompt", success: false, error: "PI_CODING_AGENT_DIR is unset" });
      return;
    }
    try {
      for (const lockName of ["trust.json.lock", "settings.json.lock", "auth.json.lock"]) {
        const lockPath = path.join(agentDir, lockName);
        fs.mkdirSync(lockPath);
        fs.rmdirSync(lockPath);
      }
    } catch (err) {
      send({ type: "response", id: req.id, command: "prompt", success: false, error: "Credential store read failed: " + String(err) });
      return;
    }
    send({ type: "response", id: req.id, command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    const cmdLine = "teamhub message send --content " + JSON.stringify(replyText);
    send({
      type: "tool_execution_start",
      toolCallId: "pi-call-1",
      toolName: "bash",
      args: { command: cmdLine },
    });
    const run = spawnSync("teamhub", ["message", "send", "--content", replyText], { encoding: "utf8", timeout: 20000 });
    const isError = Boolean(run.error) || run.status !== 0;
    send({
      type: "tool_execution_end",
      toolCallId: "pi-call-1",
      toolName: "bash",
      isError,
      result: { content: [{ type: "text", text: (run.stdout || "") + (run.stderr || "") }] },
    });
    if (sessionDir && sessionId) {
      fs.writeFileSync(
        path.join(sessionDir, "fixture_" + sessionId + ".jsonl"),
        JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd() }) + "\\n",
        { mode: 0o600 },
      );
    }
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        stopReason: "stop",
      },
    });
    send({ type: "turn_end" });
    send({ type: "agent_end" });
    send({ type: "agent_settled", aborted: false });
  }
});
' -- "$@"
`;

/**
 * Generates an executable Node script simulating Codex app-server.
 * Runs `teamhub message send` via a real PTY and emits Codex JSON-RPC turn events.
 */
const fakeCodexScript = (
  nodeBin: string,
  replyText: string,
): string => `#!/bin/sh
exec ${JSON.stringify(nodeBin)} -e '
const readline = require("node:readline");
const { spawnSync } = require("node:child_process");

const args = process.argv.slice(1);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.179.0\\n");
  process.exit(0);
}
const replyText = ${JSON.stringify(replyText)};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { userAgent: "codex-p0" } });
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
    send({ jsonrpc: "2.0", id: req.id, result: { data: [{ id: "codex-default", model: "codex-default", displayName: "Codex default", isDefault: true }] } });
    return;
  }
  if (req.method === "account/read") {
    send({ jsonrpc: "2.0", id: req.id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } });
    return;
  }
  if (req.method === "thread/start" || req.method === "thread/resume") {
    send({ jsonrpc: "2.0", id: req.id, result: { thread: { id: req.params?.threadId || "thread-codex-p0" } } });
    return;
  }
  if (req.method === "thread/name/set") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "thread/backgroundTerminals/list") {
    send({ jsonrpc: "2.0", id: req.id, result: { terminals: [] } });
    return;
  }
  if (req.method === "turn/start") {
    const threadId = req.params?.threadId || "thread-codex-p0";
    const turnId = "turn-codex-p0";
    send({ jsonrpc: "2.0", id: req.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId } } });
    const cmdLine = "teamhub message send --content " + JSON.stringify(replyText);
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId, turnId, item: { type: "commandExecution", id: "cmd-codex-1", command: cmdLine } },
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
          id: "cmd-codex-1",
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
        item: { type: "agentMessage", id: "msg-codex-1", text: "Done.", phase: "final_answer" },
      },
    });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  }
});
' -- "$@"
`;

interface HarnessOptions {
  readonly runtimes: Partial<Record<BuiltinRuntime, string>>;
  readonly enabledRuntimes: readonly BuiltinRuntime[];
}

const openP0DaemonHarness = async (options: HarnessOptions) => {
  const { daemon: builtDaemon, cli: builtCli } = await buildOnce();
  const root = await mkdtemp(path.join(os.tmpdir(), "linger-p0-e2e-"));
  const binary = path.join(root, "bin", "linger-computer-daemon");
  const state = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  const managedPiDir = path.join(
    state,
    "model-source",
    "pi-home",
    ".pi",
    "agent",
  );
  const daemonRef: { child?: ChildProcess } = {};

  cleanups.push(async () => {
    const running = daemonRef.child;
    if (running && running.exitCode === null && running.signalCode === null) {
      running.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            running.kill("SIGKILL");
          } catch {
            // Already exited.
          }
          resolve();
        }, 5_000);
        running.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await rm(root, { recursive: true, force: true });
  });

  await Promise.all([
    mkdir(path.dirname(binary), { recursive: true }),
    mkdir(path.join(root, "runtime", "bin"), { recursive: true }),
    mkdir(state, { mode: 0o700 }),
    mkdir(workspace, { mode: 0o700 }),
    mkdir(managedPiDir, { recursive: true, mode: 0o700 }),
    mkdir(path.join(root, ".codex"), { recursive: true, mode: 0o700 }),
  ]);
  await Promise.all([
    copyFile(builtDaemon, binary),
    cp(builtCli, path.join(root, "cli"), { recursive: true }),
    symlink(process.execPath, path.join(root, "runtime", "bin", "node")),
    writeFile(path.join(root, "security"), "#!/bin/sh\nexit 44\n", {
      mode: 0o700,
    }),
    writeFile(
      path.join(managedPiDir, "models.json"),
      JSON.stringify({
        providers: {
          "localmodels-byok": {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            apiKey: "fixture-key",
            models: [{ id: "p0-model", name: "P0 Model" }],
          },
        },
      }),
      { mode: 0o600 },
    ),
    writeFile(
      path.join(managedPiDir, "settings.json"),
      JSON.stringify({ defaultProvider: "localmodels-byok" }),
      { mode: 0o600 },
    ),
    writeFile(path.join(managedPiDir, "auth.json"), "{}\n", { mode: 0o600 }),
    writeFile(
      path.join(root, ".codex", "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "fixture-codex-key" }),
      { mode: 0o600 },
    ),
  ]);
  await writeFile(
    path.join(root, "cli", "teamhub"),
    '#!/bin/sh\ncli_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$cli_dir/../runtime/bin/node" --use-env-proxy "$cli_dir/teamhub.js" "$@"\n',
    { mode: 0o700 },
  );

  const runtimePaths: Record<string, string> = {};
  for (const [runtime, script] of Object.entries(options.runtimes)) {
    const scriptPath = path.join(root, `fake-${runtime}`);
    await writeFile(scriptPath, script, { mode: 0o700 });
    runtimePaths[runtime] = scriptPath;
  }

  const computerId = "computer-p0-e2e";
  const tenantId = "tenant-p0-e2e";
  const ownerActorId = "actor-p0-human";
  const grantId = "grant-p0-e2e";
  const token = runnerToken(computerId, tenantId, ownerActorId);

  const committedMessages: CommittedRoomMessage[] = [];
  let messageSeq = 0;

  const cliIssuerRef: { current?: AgentCliCredentialIssuer } = {};
  const cliIssuer: AgentCliCredentialIssuer = {
    profile: (identity) => {
      if (!cliIssuerRef.current) throw new Error("TeamHub fixture not bound");
      return cliIssuerRef.current.profile(identity);
    },
    issue: (identity, placement) => {
      if (!cliIssuerRef.current) throw new Error("TeamHub fixture not bound");
      return cliIssuerRef.current.issue(identity, placement);
    },
  };

  const gatewayRef: { current?: RunnerGateway } = {};
  const contextContentServer = createServer((request, response) => {
    void (async () => {
      const match = /^\/v1\/context-content\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(
        new URL(request.url!, "http://127.0.0.1").pathname,
      );
      const content = gatewayRef.current?.contextViewContent;
      if (!match || !content) {
        response.writeHead(404).end();
        return;
      }
      const result = await content.handle(
        match[1]!,
        match[2]!,
        match[3]!,
        new Request(`http://127.0.0.1${request.url}`, {
          method: request.method,
        }),
      );
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  await new Promise<void>((resolve) =>
    contextContentServer.listen(0, "127.0.0.1", resolve),
  );
  cleanups.push(() => {
    contextContentServer.closeAllConnections();
    return new Promise<void>((resolve) =>
      contextContentServer.close(() => resolve()),
    );
  });
  const contentPort = (contextContentServer.address() as AddressInfo).port;

  const gateway = createPlacingGateway({
    contextContent: {
      publicOrigin: `http://127.0.0.1:${contentPort}`,
      signingKey: "p0-e2e-agent-runtime-context-content-signing-key-32b",
    },
    agentCliCredentialIssuer: cliIssuer,
    computerDaemonIdentityVerifier: createComputerDaemonIdentityVerifier(),
  });
  gatewayRef.current = gateway;

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url!, "http://127.0.0.1");
      let rawBody = "";
      for await (const chunk of request) rawBody += String(chunk);

      const credMatch =
        /^\/internal\/agents\/([^/]+)\/access-credentials$/.exec(url.pathname);
      if (request.method === "POST" && credMatch?.[1]) {
        const agentId = credMatch[1];
        response.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            credential_id: `cred_${agentId}`,
            agent_id: agentId,
            tenant_id: tenantId,
            access_token: `th_agent_${"p".repeat(43)}`,
            expires_at: new Date(Date.now() + 48 * 3600_000).toISOString(),
          }),
        );
        return;
      }
      if (
        request.method === "POST" &&
        url.pathname === "/internal/v1/agent-run-tokens/exchange"
      ) {
        const reqBody = JSON.parse(rawBody) as {
          agent_id?: string;
          run_id?: string;
          context_kind?: string;
          context_id?: string;
        };
        const expectedTenant =
          typeof request.headers["x-teamhub-expected-tenant-id"] === "string"
            ? request.headers["x-teamhub-expected-tenant-id"]
            : tenantId;
        const expectedAgent =
          typeof request.headers["x-teamhub-expected-agent-id"] === "string"
            ? request.headers["x-teamhub-expected-agent-id"]
            : (reqBody.agent_id ?? "agent_p0");
        const safeRunSig = (reqBody.run_id ?? "p0").replace(
          /[^A-Za-z0-9_-]/g,
          "_",
        );
        response.writeHead(201, { "content-type": "application/json" }).end(
          JSON.stringify({
            jti: `rtok_${safeRunSig}`,
            access_token: `th_run_eyJqdGkiOiJydG9rX3AwIn0.sig_${safeRunSig}`,
            run_id: reqBody.run_id ?? "run_p0",
            tenant_id: expectedTenant,
            agent_id: expectedAgent,
            context_kind: reqBody.context_kind ?? "room",
            context_id: reqBody.context_id ?? "room_p0",
            policy_mode: "default",
            external_non_owner: false,
            assignment_revision: 1,
            expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          }),
        );
        return;
      }
      if (
        request.method === "POST" &&
        /^\/internal\/agents\/[^/]+\/run-tokens\/revoke$/.test(url.pathname)
      ) {
        response.writeHead(204).end();
        return;
      }
      if (
        request.method === "POST" &&
        url.pathname === "/api/agent/v1/messages/commit"
      ) {
        const metadata = parseMultipartMetadata(
          rawBody,
          request.headers["content-type"] ?? "",
        );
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
              : undefined;
        messageSeq += 1;
        committedMessages.push({ roomId, inboxId, text, continuing, runId });
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            accepted: true,
            target: { type: "room", id: roomId },
            inbox_id: inboxId,
            message_id: `msg_p0_${messageSeq}`,
            resources: [],
            duplicate_request: false,
          }),
        );
        return;
      }
      response.writeHead(404).end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sessionErrors: unknown[] = [];
  const wsHandle = attachRunnerGatewayWebSocket({
    server,
    gateway,
    credentialAuthenticators: [
      createTestRunnerCredentialAuthority([
        {
          runnerId: computerId,
          token,
          credentialGeneration: 0,
          tenantOwners: [{ tenantId, ownerActorId }],
        },
      ]),
    ],
    onSessionError: (error) => sessionErrors.push(error),
  });
  cleanups.push(async () => {
    await wsHandle.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const port = (server.address() as AddressInfo).port;
  cliIssuerRef.current = createTeamHubAgentCliCredentialIssuer({
    baseUrl: `http://127.0.0.1:${port}`,
    serviceToken: "fixture-service-token",
  });

  const credentialFile = path.join(root, "runner-token");
  const configFile = path.join(root, "computer.json");
  await Promise.all([
    writeFile(credentialFile, token, { mode: 0o600 }),
    writeFile(
      configFile,
      JSON.stringify({
        runner_id: computerId,
        display_name: "P0 E2E Computer",
        gateway: {
          url: `ws://127.0.0.1:${port}/v1/runner-gateway`,
          token_file: credentialFile,
        },
        state_directory: state,
        enabled_runtimes: [...options.enabledRuntimes],
        runtime_paths: runtimePaths,
        workspace_grants: [
          {
            grant_id: grantId,
            tenant_id: tenantId,
            root_path: workspace,
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      }),
      { mode: 0o600 },
    ),
  ]);

  let stderr = "";
  const daemonChild = spawn(binary, ["--config", configFile], {
    detached: true,
    env: {
      PATH: [
        root,
        path.dirname(process.execPath),
        "/usr/local/bin",
        "/opt/homebrew/bin",
        "/usr/bin",
        "/bin",
      ].join(path.delimiter),
      HOME: root,
      PI_CODING_AGENT_DIR: managedPiDir,
      LINGER_CLI_NODE_PATH: process.execPath,
      LINGER_DAEMON_LAUNCH_NONCE: "p0-e2e-launch",
    },
  });
  daemonChild.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  daemonRef.child = daemonChild;

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (daemonChild.exitCode !== null || sessionErrors.length > 0) {
      throw new Error(
        `Daemon exited early (${daemonChild.exitCode}): ${sessionErrors.map(String).join("; ")}\n${stderr}`,
      );
    }
    if (gateway.isLocalComputerExecutionReady(computerId)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!gateway.isLocalComputerExecutionReady(computerId)) {
    throw new Error(`Daemon never became online:\n${stderr}`);
  }

  const executeRoomTurn = async (params: {
    readonly runtimeType: BuiltinRuntime;
    readonly modelId: string;
    readonly agentId: string;
    readonly roomId: string;
    readonly prompt: string;
    readonly cancelAfterStartedMs?: number;
  }) => {
    const executionContextKey = JSON.stringify([
      "meta",
      params.agentId,
      "room",
      params.roomId,
    ]) as ExecutionContextKey;
    const runtimeInstanceId = `rt-${params.agentId}-${params.roomId}`;

    await gateway.ensureReadyLocalAgentRunner({
      placement: {
        type: "local",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: params.runtimeType,
        workspaceGrantId: grantId,
        assignmentRevision: 1,
      },
      modelId: params.modelId,
      agentId: params.agentId,
    });

    const viewRoot = await mkdtemp(path.join(os.tmpdir(), "p0-view-src-"));
    cleanups.push(() => rm(viewRoot, { recursive: true, force: true }));
    await mkdir(path.join(viewRoot, "playground"));
    const snapshot = await gateway.contextViewContent!.snapshot({
      computerId,
      plan: {
        ref: { kind: "meta", agentId: params.agentId, roomId: params.roomId },
        contextKey: executionContextKey,
        mappings: [
          {
            kind: "playground",
            sourcePath: path.join(viewRoot, "playground"),
            targetPath: "/workspace/playground",
            access: "read_write",
          },
        ],
      },
      runtimeInstanceId,
      skills: [],
      signal: new AbortController().signal,
    });
    cleanups.push(async () => snapshot.release());

    await gateway.ensureAgentCliCredential({
      computerId,
      tenantId,
      agentId: params.agentId,
      runnerRevision: 1,
      workspaceGrantId: grantId,
      signal: new AbortController().signal,
    });

    const contextViewRef = { view_digest: snapshot.viewDigest };
    const baseProvider = new RemoteRuntimeProvider({
      dispatcher: gateway,
      target: {
        tenantId,
        ownerActorId,
        runnerId: computerId,
        agentId: params.agentId,
        workspaceGrantId: grantId,
        executionContextKey,
        runtimeInstanceId,
        contextViewRef,
      },
      runtime: { type: params.runtimeType, model: params.modelId },
      contextRunResources: {
        currentContextViewRef: () => contextViewRef,
        resolve: async () => ({ mcp_servers: [] }),
      },
    });
    cleanups.push(() => baseProvider.close());

    const provider = new Proxy(baseProvider, {
      get(target, prop, receiver) {
        if (prop === "startRun") {
          return (
            runtimeSession: Parameters<RemoteRuntimeProvider["startRun"]>[0],
            input: Parameters<RemoteRuntimeProvider["startRun"]>[1],
            spec?: Parameters<RemoteRuntimeProvider["startRun"]>[2],
          ) =>
            target.startRun(
              runtimeSession,
              {
                ...input,
                cliRunContext: {
                  run_id:
                    spec?.runContext?.executionRunRef ?? `run-${params.roomId}`,
                  scope: { kind: "room", id: params.roomId },
                },
              },
              spec,
            );
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const session = await provider.createSession({
      workingDirectory: workspace,
      baseInstructions: "Always reply via teamhub message send.",
      threadName: `P0 ${params.runtimeType}`,
      sandboxMode: "workspace-write",
      resources: { mcpServers: [] },
    });

    const hasVisibleReply = () =>
      committedMessages.some(
        (m) => m.roomId === params.roomId && !m.continuing && m.text.length > 0,
      );

    const composed = composeContextFeatures({
      context: makeMetaFeatureContext(params.agentId, params.roomId, tenantId),
      features: [
        createRoomReplyGuardFeature({
          readReplyStatus: async () => ({ replied: hasVisibleReply() }),
        }),
      ],
    });
    const stateStore = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: params.agentId, roomId: params.roomId },
    });
    stateStore.hasLocalRunReplied = () => hasVisibleReply();
    const { logger } = createSilentLogger();

    let resolveTerminal!: () => void;
    const terminalReached = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    let resolveStarted!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const observedEvents: unknown[] = [];
    const loop = new RunLoop({
      logger,
      executionContextRef: {
        kind: "meta",
        agentId: params.agentId,
        roomId: params.roomId,
      },
      provider,
      runtimeName: params.runtimeType,
      runtimeSession: session,
      state: stateStore,
      prepareInput: (m) => m,
      onRunEvent: (event) => {
        observedEvents.push(event);
        if (event.type === "run.started") resolveStarted();
        return [];
      },
      onRunTerminal: () => {
        resolveTerminal();
      },
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = stateStore.enqueueTrustedTurn([
      makeHumanMentionMessage(
        `msg-in-${params.roomId}`,
        params.roomId,
        params.prompt,
      ),
    ]);
    let drained = false;
    cleanups.push(async () => {
      if (!drained) {
        drained = true;
        await loop.drain({ cancelActive: true }).catch(() => undefined);
      }
      stateStore.close();
    });
    loop.start();

    if (params.cancelAfterStartedMs !== undefined) {
      await Promise.race([
        runStarted,
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ]);
      await new Promise((resolve) =>
        setTimeout(resolve, params.cancelAfterStartedMs),
      );
      drained = true;
      await loop.drain({ cancelActive: true });
    } else {
      await Promise.race([
        terminalReached,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out waiting for ${params.runtimeType} terminal: messages=${JSON.stringify(committedMessages)} events=${JSON.stringify(observedEvents)} stderr=${stderr}`,
                ),
              ),
            15_000,
          ),
        ),
      ]);
      drained = true;
      await loop.drain({ cancelActive: false });
    }
    const runRecord = stateStore.getLocalRun(runId);
    return {
      runId,
      runRecord,
      messages: committedMessages.filter((m) => m.roomId === params.roomId),
      events: observedEvents,
      stderr,
    };
  };

  return { executeRoomTurn, committedMessages, getStderr: () => stderr };
};

describe("P0 Agent Runtime & Room Reply Delivery E2E Contracts", () => {
  processTest(
    "delivers Room replies end-to-end across all four built-in backends (Antigravity, Claude, Codex, Pi) under real OS sandbox",
    async () => {
      const harness = await openP0DaemonHarness({
        enabledRuntimes: ["antigravity", "claude", "codex", "pi"],
        runtimes: {
          antigravity: fakeAntigravityScript(
            process.execPath,
            "reply",
            "antigravity p0 reply ok",
          ),
          claude: fakeClaudeScript(
            process.execPath,
            "reply",
            "claude p0 reply ok",
          ),
          codex: fakeCodexScript(process.execPath, "codex p0 reply ok"),
          pi: fakePiScript(process.execPath, "reply", "pi p0 reply ok"),
        },
      });

      const matrix: ReadonlyArray<{
        readonly runtimeType: BuiltinRuntime;
        readonly modelId: string;
        readonly wantReply: string;
      }> = [
        {
          runtimeType: "antigravity",
          modelId: "gemini-4-neon",
          wantReply: "antigravity p0 reply ok",
        },
        {
          runtimeType: "claude",
          modelId: "claude-default",
          wantReply: "claude p0 reply ok",
        },
        {
          runtimeType: "codex",
          modelId: "codex-default",
          wantReply: "codex p0 reply ok",
        },
        {
          runtimeType: "pi",
          modelId: "localmodels-byok/p0-model",
          wantReply: "pi p0 reply ok",
        },
      ];

      for (const item of matrix) {
        const result = await harness.executeRoomTurn({
          runtimeType: item.runtimeType,
          modelId: item.modelId,
          agentId: `agent-p0-${item.runtimeType}`,
          roomId: `room-p0-${item.runtimeType}`,
          prompt: `@P0 ping ${item.runtimeType}`,
        });
        expect(
          result.runRecord?.status,
          `${item.runtimeType} failed: ${JSON.stringify(result.runRecord)} events=${JSON.stringify(result.events)} stderr=${result.stderr}`,
        ).toBe("succeeded");
        expect(
          result.messages.map((m) => m.text),
          `${item.runtimeType} did not commit Room message`,
        ).toEqual([item.wantReply]);
      }
    },
    120_000,
  );

  processTest(
    "classifies reply_not_sent, reply_undelivered, and pi execution_failed accurately and isolates concurrent cancellation",
    async () => {
      const harness = await openP0DaemonHarness({
        enabledRuntimes: ["antigravity", "claude", "pi"],
        runtimes: {
          antigravity: fakeAntigravityScript(
            process.execPath,
            "no-reply",
            "unused",
          ),
          claude: fakeClaudeScript(process.execPath, "undelivered", "unused"),
          pi: fakePiScript(process.execPath, "lock-eperm", "unused"),
        },
      });

      const agy = await harness.executeRoomTurn({
        runtimeType: "antigravity",
        modelId: "gemini-4-neon",
        agentId: "agent-p0-agy-noreply",
        roomId: "room-p0-agy-noreply",
        prompt: "@P0 test silent turn",
      });
      expect(agy.runRecord?.status).toBe("failed");
      expect(
        agy.runRecord?.terminal,
        `agy terminal=${JSON.stringify(agy.runRecord)} stderr=${agy.stderr}`,
      ).toMatchObject({
        type: "failed",
        failure: { code: "reply_not_sent", runtime_type: "antigravity" },
      });
      expect(agy.messages).toEqual([]);

      const agyPtyError = await harness.executeRoomTurn({
        runtimeType: "antigravity",
        modelId: "gemini-4-neon",
        agentId: "agent-p0-agy-ptyerr",
        roomId: "room-p0-agy-ptyerr",
        prompt: "@P0 SIMULATE_PTY_ERROR",
      });
      expect(agyPtyError.runRecord?.status).toBe("failed");
      expect(agyPtyError.runRecord?.terminal).toMatchObject({
        type: "failed",
        failure: { code: "reply_undelivered", runtime_type: "antigravity" },
      });
      expect(agyPtyError.messages).toEqual([]);

      const claude = await harness.executeRoomTurn({
        runtimeType: "claude",
        modelId: "claude-default",
        agentId: "agent-p0-claude-eperm",
        roomId: "room-p0-claude-eperm",
        prompt: "@P0 test undelivered write",
      });
      expect(claude.runRecord?.status).toBe("failed");
      expect(claude.runRecord?.terminal).toMatchObject({
        type: "failed",
        failure: { code: "reply_undelivered", runtime_type: "claude" },
      });
      expect(claude.messages).toEqual([]);

      const pi = await harness.executeRoomTurn({
        runtimeType: "pi",
        modelId: "localmodels-byok/p0-model",
        agentId: "agent-p0-pi-lock",
        roomId: "room-p0-pi-lock",
        prompt: "@P0 test credential lock EPERM",
      });
      expect(pi.runRecord?.status).toBe("failed");
      expect(pi.runRecord?.terminal).toMatchObject({
        type: "failed",
        failure: { code: "execution_failed", runtime_type: "pi" },
      });
    },
    120_000,
  );

  processTest(
    "completes Room A reply cleanly while concurrently cancelling Room B without cross-Room leakage",
    async () => {
      const harness = await openP0DaemonHarness({
        enabledRuntimes: ["antigravity", "claude"],
        runtimes: {
          antigravity: fakeAntigravityScript(
            process.execPath,
            "hang",
            "never-sent",
          ),
          claude: fakeClaudeScript(
            process.execPath,
            "reply",
            "room-a concurrent reply ok",
          ),
        },
      });

      const [roomA, roomB] = await Promise.all([
        harness.executeRoomTurn({
          runtimeType: "claude",
          modelId: "claude-default",
          agentId: "agent-p0-concurrent-a",
          roomId: "room-p0-concurrent-a",
          prompt: "@P0 run room A",
        }),
        harness.executeRoomTurn({
          runtimeType: "antigravity",
          modelId: "gemini-4-neon",
          agentId: "agent-p0-concurrent-b",
          roomId: "room-p0-concurrent-b",
          prompt: "@P0 hang room B",
          cancelAfterStartedMs: 600,
        }),
      ]);

      expect(roomA.runRecord?.status).toBe("succeeded");
      expect(roomA.messages.map((m) => m.text)).toEqual([
        "room-a concurrent reply ok",
      ]);
      expect(roomB.runRecord?.status).not.toBe("succeeded");
      expect(roomB.messages).toEqual([]);
    },
    120_000,
  );
});
