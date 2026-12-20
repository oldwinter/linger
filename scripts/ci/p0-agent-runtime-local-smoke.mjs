#!/usr/bin/env node
/**
 * Local pre-release P0 smoke runner for LingerX Agent Runtimes.
 *
 * 1. Runs the deterministic CI P0 gate (`scripts/ci/p0-agent-runtime-gate.sh`)
 *    unless `--skip-gate` is passed.
 * 2. On macOS, discovers locally installed real CLI binaries (`claude`, `pi`,
 *    `agy`, `codex`) and exercises each binary inside Linger's real generated
 *    Seatbelt profile using isolated temp directories and loopback mock model
 *    servers (zero paid API spend, zero writes to live Linger/LingerX state).
 *
 * Flags:
 *   --require-all  Fail if any of the four local CLI binaries is missing.
 *   --skip-gate    Skip the deterministic CI gate and run only real-binary probes.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const argv = new Set(process.argv.slice(2));
const requireAll = argv.has("--require-all");
const skipGate = argv.has("--skip-gate");

const out = (line) => process.stdout.write(`${line}\n`);
const errOut = (line) => process.stderr.write(`${line}\n`);

function findExecutable(envVar, candidates) {
  const explicit = (process.env[envVar] ?? "").trim();
  if (explicit) return existsSync(explicit) ? explicit : "";
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (existsSync(candidate)) return candidate;
      continue;
    }
    const probe = spawnSync("which", [candidate], { encoding: "utf8" });
    if (probe.status === 0) {
      const resolved = (probe.stdout ?? "").trim().split("\n")[0]?.trim();
      if (resolved && existsSync(resolved)) return resolved;
    }
  }
  return "";
}

function buildGoEnv() {
  const env = { ...process.env, CGO_ENABLED: "0" };
  if (env.GOROOT) {
    const check = spawnSync("go", ["env", "GOROOT"], {
      env: { ...env, GOROOT: undefined },
      encoding: "utf8",
    });
    const actual = (check.stdout ?? "").trim();
    if (check.status !== 0 || (actual && actual !== env.GOROOT)) {
      delete env.GOROOT;
    }
  }
  if (!env.GOTOOLCHAIN || env.GOTOOLCHAIN === "auto") {
    const goMod = readFileSync(
      path.join(repoRoot, "apps/teamhub/go.mod"),
      "utf8",
    );
    const match = /^toolchain\s+(\S+)/m.exec(goMod);
    if (match?.[1]) {
      env.GOTOOLCHAIN = match[1];
    }
  }
  return env;
}

async function startMockAnthropicServer() {
  let turn = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      if (process.env.LINGER_P0_SMOKE_DEBUG === "1") {
        errOut(`[mock-anthropic] ${req.method} ${req.url} len=${body.length}`);
      }
      if (req.url?.includes("/v1/messages")) {
        turn += 1;
        const hasToolResult = body.includes('"tool_result"');
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        const emit = (event, data) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        if (!hasToolResult && turn === 1) {
          emit("message_start", {
            type: "message_start",
            message: {
              id: "msg_smoke_1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [],
              stop_reason: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          });
          emit("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: {
              type: "tool_use",
              id: "toolu_smoke_1",
              name: "Bash",
              input: {},
            },
          });
          emit("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify({
                command: "echo claude-p0-real-ok",
              }),
            },
          });
          emit("content_block_stop", { type: "content_block_stop", index: 0 });
          emit("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 12 },
          });
          emit("message_stop", { type: "message_stop" });
        } else {
          emit("message_start", {
            type: "message_start",
            message: {
              id: "msg_smoke_2",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-6",
              content: [],
              stop_reason: null,
              usage: { input_tokens: 20, output_tokens: 1 },
            },
          });
          emit("content_block_start", {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          });
          emit("content_block_delta", {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "smoke complete" },
          });
          emit("content_block_stop", { type: "content_block_stop", index: 0 });
          emit("message_delta", {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 4 },
          });
          emit("message_stop", { type: "message_stop" });
        }
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function startMockOpenAIServer() {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.includes("/chat/completions")) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        const chunk1 = {
          id: "chatcmpl-p0-smoke",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "p0-smoke-model",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "pi-p0-real-ok" },
              finish_reason: null,
            },
          ],
        };
        const chunk2 = {
          id: "chatcmpl-p0-smoke",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "p0-smoke-model",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function main() {
  if (!skipGate) {
    out("==> Running deterministic P0 Agent Runtime Gate");
    const gate = spawnSync(
      "bash",
      [path.join(repoRoot, "scripts/ci/p0-agent-runtime-gate.sh")],
      { cwd: repoRoot, stdio: "inherit" },
    );
    if (gate.status !== 0) {
      process.exit(gate.status ?? 1);
    }
  }

  if (process.platform !== "darwin") {
    out(
      `==> Real-binary macOS Seatbelt smoke skipped on ${process.platform} (deterministic P0 gate passed)`,
    );
    return;
  }

  const home = os.homedir();
  const binaries = {
    claude: findExecutable("LINGER_SMOKE_CLAUDE_BIN", [
      "claude",
      path.join(home, ".local/bin/claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ]),
    pi: findExecutable("LINGER_SMOKE_PI_BIN", [
      path.join(home, ".lingerx/runtime/bundled-pi/bin/pi"),
      path.join(home, ".linger/runtime/bundled-pi/bin/pi"),
      "pi",
    ]),
    antigravity: findExecutable("LINGER_SMOKE_AGY_BIN", [
      "agy",
      "/usr/local/bin/agy",
      "/opt/homebrew/bin/agy",
      path.join(home, ".local/bin/agy"),
    ]),
    codex: findExecutable("LINGER_SMOKE_CODEX_BIN", [
      "codex",
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      path.join(home, ".local/bin/codex"),
    ]),
  };

  out(
    "==> Discovered local real CLI binaries (read-only, zero paid API calls):",
  );
  for (const [name, bin] of Object.entries(binaries)) {
    out(`    ${name.padEnd(12)} ${bin || "(not installed)"}`);
  }

  const anthropic = await startMockAnthropicServer();
  const openai = await startMockOpenAIServer();
  const specDir = mkdtempSync(path.join(os.tmpdir(), "linger-p0-local-smoke-"));
  const specFile = path.join(specDir, "spec.json");

  try {
    writeFileSync(
      specFile,
      JSON.stringify({
        claude_bin: binaries.claude,
        pi_bin: binaries.pi,
        antigravity_bin: binaries.antigravity,
        codex_bin: binaries.codex,
        anthropic_base_url: anthropic.baseUrl,
        openai_base_url: openai.baseUrl,
        require_all: requireAll,
      }),
      "utf8",
    );

    out(
      "==> Running real local CLI binaries inside Linger macOS Seatbelt profiles",
    );
    const status = await new Promise((resolve, reject) => {
      const child = spawn(
        "go",
        [
          "test",
          "-tags=linger_p0_local_smoke",
          "-trimpath",
          "-count=1",
          "-v",
          "./internal/provider",
          "-run",
          "^TestP0LocalRealBinarySmoke$",
        ],
        {
          cwd: path.join(repoRoot, "apps/computer/local-daemon"),
          env: {
            ...buildGoEnv(),
            LINGER_P0_LOCAL_SMOKE_SPEC: specFile,
          },
          stdio: "inherit",
        },
      );
      child.on("error", reject);
      child.on("close", (code) => resolve(code ?? 1));
    });
    if (status !== 0) {
      errOut("==> Local real-binary P0 Seatbelt smoke FAILED");
      process.exit(status);
    }
    out("==> Local real-binary P0 Seatbelt smoke PASSED");
  } finally {
    rmSync(specDir, { recursive: true, force: true });
    await Promise.all([anthropic.close(), openai.close()]);
  }
}

main().catch((error) => {
  errOut(`p0-agent-runtime-local-smoke failed: ${String(error)}`);
  process.exit(1);
});
