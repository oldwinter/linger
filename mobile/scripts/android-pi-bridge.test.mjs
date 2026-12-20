import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import {
  createPiBridgeServer,
  isLoopbackHost,
  resolveScopedCwd,
  timingSafeTokenEqual,
  translatePiRpcLine,
} from "./android-pi-bridge.mjs";

function createFakePiChild(handler) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.commands = [];
  child.kill = (sig) => {
    child.killed = true;
    child.emit("exit", 0, sig || "SIGTERM");
    return true;
  };

  let buf = "";
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", (chunk) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const cmd = JSON.parse(line);
        child.commands.push(cmd);
        handler(cmd, child);
      }
      idx = buf.indexOf("\n");
    }
  });
  return child;
}

function parseSseFrames(raw) {
  const frames = [];
  for (const block of raw.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "message";
    let data = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice("event:".length).trim();
      if (line.startsWith("data:")) data += line.slice("data:".length).trim();
    }
    frames.push({ event, data: data ? JSON.parse(data) : null });
  }
  return frames;
}

describe("android-pi-bridge", () => {
  it("enforces strict loopback host binding and constant-time token checks", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("192.168.1.50"), false);
    assert.equal(isLoopbackHost("example.com"), false);

    assert.throws(
      () => createPiBridgeServer({ host: "0.0.0.0", port: 0 }),
      /non-loopback/i,
    );

    assert.equal(
      timingSafeTokenEqual("secret-token-123", "secret-token-123"),
      true,
    );
    assert.equal(
      timingSafeTokenEqual("secret-token-124", "secret-token-123"),
      false,
    );
    assert.equal(timingSafeTokenEqual("", "secret-token-123"), false);
  });

  it("blocks cwd traversal outside the workspace root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "linger-pi-cwd-"));
    const sub = path.join(root, "notes");
    fs.mkdirSync(sub);
    try {
      assert.equal(resolveScopedCwd(root, ""), fs.realpathSync(root));
      assert.equal(resolveScopedCwd(root, "notes"), fs.realpathSync(sub));
      assert.throws(() => resolveScopedCwd(root, "../"), /escapes/i);
      assert.throws(() => resolveScopedCwd(root, "/etc"), /escapes/i);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("translates Pi RPC JSONL events into normalized bridge SSE events", () => {
    assert.deepEqual(
      translatePiRpcLine(
        JSON.stringify({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "Hello " },
        }),
      ),
      [{ event: "delta", data: { text: "Hello " } }],
    );

    const toolStart = translatePiRpcLine(
      JSON.stringify({
        type: "tool_execution_start",
        toolCallId: "tc_1",
        toolName: "read",
        args: { path: "README.md" },
      }),
    );
    assert.equal(toolStart.length, 1);
    assert.equal(toolStart[0].event, "tool_start");
    assert.equal(toolStart[0].data.name, "read");
    assert.match(String(toolStart[0].data.args_preview), /README\.md/);

    const toolEnd = translatePiRpcLine(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "tc_1",
        toolName: "read",
        isError: false,
        result: { lines: 42 },
      }),
    );
    assert.equal(toolEnd[0].event, "tool_end");
    assert.equal(toolEnd[0].data.ok, true);
  });

  it("authenticates requests, streams deltas + tool events, and supports abort and session delete", async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "linger-pi-ws-"));
    const sessionsDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-pi-sess-"),
    );
    const spawned = [];

    const bridge = createPiBridgeServer({
      host: "127.0.0.1",
      port: 0,
      token: "test-pi-token-9876",
      cwd: workspace,
      sessionsDir,
      probePi: () => ({ available: true, version: "1.5.2" }),
      spawnPi: (opts) => {
        const child = createFakePiChild((cmd, proc) => {
          if (cmd.type === "prompt" && cmd.message === "slow-task") {
            proc.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
            proc.stdout.write(
              `${JSON.stringify({
                type: "message_update",
                assistantMessageEvent: {
                  type: "text_delta",
                  delta: "Working...",
                },
              })}\n`,
            );
            return;
          }
          if (cmd.type === "abort") {
            proc.stdout.write(
              `${JSON.stringify({ type: "agent_end", aborted: true, reason: "user_abort" })}\n`,
            );
            return;
          }
          if (cmd.type === "prompt") {
            proc.stdout.write(`${JSON.stringify({ type: "agent_start" })}\n`);
            proc.stdout.write(
              `${JSON.stringify({
                type: "tool_execution_start",
                toolCallId: "tc_bash_1",
                toolName: "bash",
                args: { command: "ls -la" },
              })}\n`,
            );
            proc.stdout.write(
              `${JSON.stringify({
                type: "tool_execution_end",
                toolCallId: "tc_bash_1",
                toolName: "bash",
                isError: false,
                result: "notes.md",
              })}\n`,
            );
            proc.stdout.write(
              `${JSON.stringify({
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "Found " },
              })}\n`,
            );
            proc.stdout.write(
              `${JSON.stringify({
                type: "message_update",
                assistantMessageEvent: {
                  type: "text_delta",
                  delta: "notes.md",
                },
              })}\n`,
            );
            proc.stdout.write(
              `${JSON.stringify({ type: "agent_end", aborted: false })}\n`,
            );
          }
        });
        spawned.push({ opts, child });
        return child;
      },
    });

    try {
      const info = await bridge.start();
      const headers = {
        Authorization: `Bearer ${info.token}`,
        "Content-Type": "application/json",
      };

      // 1. Missing token rejected with 401.
      const unauth = await fetch(`${info.url}/health`);
      assert.equal(unauth.status, 401);

      // 2. Authenticated health check succeeds.
      const healthRes = await fetch(`${info.url}/health`, { headers });
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.pi_available, true);
      assert.equal(health.pi_version, "1.5.2");

      // 3. Streaming chat emits tool_start, tool_end, delta, done.
      const chatRes = await fetch(`${info.url}/v1/pi/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          session_id: "local_chat_1",
          message: "list files",
        }),
      });
      assert.equal(chatRes.status, 200);
      const sseText = await chatRes.text();
      const frames = parseSseFrames(sseText);
      const events = frames.map((f) => f.event);
      assert.ok(events.includes("tool_start"));
      assert.ok(events.includes("tool_end"));
      assert.ok(events.includes("delta"));
      const doneFrame = frames.find((f) => f.event === "done");
      assert.ok(doneFrame);
      assert.equal(doneFrame.data.text, "Found notes.md");
      assert.equal(doneFrame.data.aborted, false);

      // 4. Resident session is reused for follow-up turn & supports abort.
      const slowPromise = fetch(`${info.url}/v1/pi/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          session_id: "local_chat_1",
          message: "slow-task",
        }),
      });
      await new Promise((r) => setTimeout(r, 40));
      const abortRes = await fetch(`${info.url}/v1/pi/abort`, {
        method: "POST",
        headers,
        body: JSON.stringify({ session_id: "local_chat_1" }),
      });
      assert.equal(abortRes.status, 200);
      const slowFrames = parseSseFrames(await (await slowPromise).text());
      const abortedDone = slowFrames.find((f) => f.event === "done");
      assert.ok(abortedDone);
      assert.equal(abortedDone.data.aborted, true);
      assert.equal(spawned.length, 1);

      // 5. Deleting the session terminates the resident Pi subprocess.
      const delRes = await fetch(`${info.url}/v1/pi/sessions/local_chat_1`, {
        method: "DELETE",
        headers,
      });
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).removed, true);
      assert.equal(spawned[0].child.killed, true);
    } finally {
      await bridge.close();
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});
