package workspace

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestDSHBridgeModuleNodeBehavior(t *testing.T) {
	t.Parallel()

	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node is not installed in PATH")
	}
	if !DSHBridgeAvailable() {
		t.Fatal("DSHBridgeAvailable() = false, want true")
	}

	tmpDir := t.TempDir()
	bridgePath, err := WriteDSHBridgeModule(tmpDir)
	if err != nil {
		t.Fatalf("WriteDSHBridgeModule: %v", err)
	}

	runnerScript := `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(process.argv[2]).href);
assert.equal(mod.name, "lingerx-dsh-bridge");
assert.equal(mod.BRIDGE_PACKAGE_NAME, "@lingerx/dsh-bridge");

function createFakeStream() {
  const writes = [];
  const stream = {
    write(chunk, encoding, cb) {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      writes.push(text);
      const done = typeof encoding === "function" ? encoding : cb;
      if (typeof done === "function") done();
      return true;
    },
  };
  return {
    stream,
    lines() {
      return writes.join("").split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
    },
    raw() {
      return writes.join("");
    },
  };
}

function createFakeCordisCtx() {
  const listeners = new Map();
  const guards = [];
  const effects = [];
  return {
    listeners,
    guards,
    effects,
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    get(key) {
      if (key === "tools") {
        return {
          addGuard(fn) {
            guards.push(fn);
            return () => {
              const idx = guards.indexOf(fn);
              if (idx >= 0) guards.splice(idx, 1);
            };
          },
        };
      }
      return undefined;
    },
    effect(fn) {
      effects.push(fn());
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    },
    async preExecute(exec) {
      const list = listeners.get("tools/pre-execute") ?? [];
      let index = 0;
      const next = async () => {
        if (index >= list.length) return { kind: "allow" };
        const fn = list[index++];
        return fn(exec, next);
      };
      return next();
    },
  };
}

// 1. Token-by-token streaming + strict idempotent commit deduplication.
{
  const sink = createFakeStream();
  const ctx = createFakeCordisCtx();
  mod.apply(ctx, { streamDeltas: true, readOnlySweep: false, stdoutStream: sink.stream });

  const session = { id: "sess-1", header: { id: "sess-1" } };
  const agent = { id: "sess-1", session };
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "start", attemptId: "sess-1:1", revision: 1, turn: 1, step: 1 },
  });
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "chunk", attemptId: "sess-1:1", revision: 2, index: 0, chunk: { type: "reasoning-delta", index: 0, text: "Think " } },
  });
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "chunk", attemptId: "sess-1:1", revision: 3, index: 1, chunk: { type: "reasoning-delta", index: 0, text: "fast." } },
  });
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "chunk", attemptId: "sess-1:1", revision: 4, index: 2, chunk: { type: "text-delta", index: 1, text: "Hel" } },
  });
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "chunk", attemptId: "sess-1:1", revision: 5, index: 3, chunk: { type: "text-delta", index: 1, text: "lo!" } },
  });

  // dsh-agent-loop commits assistant/message before emitting end frame.
  ctx.emit("session/event", session, {
    type: "assistant/message",
    data: { turn: 1, step: 1, message: { id: "msg-1", content: [{ type: "reasoning", text: "Think fast." }, { type: "text", text: "Hello!" }] } },
  });
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "end", attemptId: "sess-1:1", revision: 6, index: 4, outcome: { kind: "committed", eventType: "assistant/message", seq: 2 } },
  });

  // dsh-acp subsequently writes committed updates + usage_update via stdout.
  sink.stream.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "sess-1", update: { sessionUpdate: "agent_thought_chunk", messageId: "msg-1", content: { type: "text", text: "Think fast." } } },
  }) + "\n");
  sink.stream.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", messageId: "msg-1", content: { type: "text", text: "Hello!" } } },
  }) + "\n");
  sink.stream.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "sess-1", update: { sessionUpdate: "usage_update", used: 42, size: 128000 } },
  }) + "\n");

  const frames = sink.lines();
  const texts = frames
    .filter((f) => f.params?.update?.sessionUpdate === "agent_message_chunk")
    .map((f) => f.params.update.content.text);
  const thoughts = frames
    .filter((f) => f.params?.update?.sessionUpdate === "agent_thought_chunk")
    .map((f) => f.params.update.content.text);
  const usages = frames.filter((f) => f.params?.update?.sessionUpdate === "usage_update");

  assert.deepEqual(thoughts, ["Think ", "fast."]);
  assert.deepEqual(texts, ["Hel", "lo!"]);
  assert.equal(usages.length, 1);
  assert.equal(usages[0].params.update.used, 42);
  // Every emitted stdout line must be valid JSON-RPC (no stray text).
  assert.equal(frames.every((f) => f.jsonrpc === "2.0"), true);
}

// 2. Tail delta preservation when committed text extends streamed prefix.
{
  const sink = createFakeStream();
  const ctx = createFakeCordisCtx();
  mod.apply(ctx, { streamDeltas: true, stdoutStream: sink.stream });

  const session = { id: "sess-tail", header: { id: "sess-tail" } };
  const agent = { id: "sess-tail", session };
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "start", attemptId: "sess-tail:1", turn: 1, step: 1 },
  });
  ctx.emit("agent/assistant-stream", {
    agent,
    frame: { type: "chunk", attemptId: "sess-tail:1", chunk: { type: "text-delta", text: "Hello" } },
  });
  ctx.emit("session/event", session, {
    type: "assistant/message",
    data: { turn: 1, step: 1, message: { id: "msg-tail", content: [{ type: "text", text: "Hello world" }] } },
  });
  sink.stream.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "sess-tail", update: { sessionUpdate: "agent_message_chunk", messageId: "msg-tail", content: { type: "text", text: "Hello world" } } },
  }) + "\n");

  const texts = sink.lines()
    .filter((f) => f.params?.update?.sessionUpdate === "agent_message_chunk")
    .map((f) => f.params.update.content.text);
  assert.deepEqual(texts, ["Hello", " world"]);
}

// 3. Incompatible future dsh event signature gracefully falls back to committed output.
{
  const sink = createFakeStream();
  const ctx = createFakeCordisCtx();
  mod.apply(ctx, { streamDeltas: true, stdoutStream: sink.stream });

  const session = { id: "sess-compat", header: { id: "sess-compat" } };
  ctx.emit("agent/assistant-stream", { unexpectedV2Payload: true, nested: null });
  ctx.emit("agent/assistant-stream", { agent: { id: "sess-compat" }, frame: { kind: "v2-delta", body: "ignored" } });
  ctx.emit("session/event", session, {
    type: "assistant/message",
    data: { turn: 1, step: 1, message: { id: "msg-compat", content: [{ type: "text", text: "Fallback committed text" }] } },
  });
  sink.stream.write(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "sess-compat", update: { sessionUpdate: "agent_message_chunk", messageId: "msg-compat", content: { type: "text", text: "Fallback committed text" } } },
  }) + "\n");

  const texts = sink.lines()
    .filter((f) => f.params?.update?.sessionUpdate === "agent_message_chunk")
    .map((f) => f.params.update.content.text);
  assert.deepEqual(texts, ["Fallback committed text"]);
}

// 4. Hard read-only tools/pre-execute & monotonic addGuard policy enforcement.
{
  const sink = createFakeStream();
  const ctx = createFakeCordisCtx();
  mod.apply(ctx, { streamDeltas: false, readOnlySweep: true, blockPluginManager: true, stdoutStream: sink.stream });

  const deniedCases = [
    [{ name: "write", arguments: { path: "a.txt" } }, "READ_ONLY_SWEEP_WRITE_DENIED"],
    [{ name: "edit", arguments: { path: "a.txt" } }, "READ_ONLY_SWEEP_WRITE_DENIED"],
    [{ name: "apply_patch", arguments: {} }, "READ_ONLY_SWEEP_WRITE_DENIED"],
    [{ name: "str_replace_editor", arguments: { command: "str_replace" } }, "READ_ONLY_SWEEP_WRITE_DENIED"],
    [{ name: "bash", arguments: { command: "rm -rf /" } }, "READ_ONLY_SWEEP_EXEC_DENIED"],
    [{ name: "pwsh", arguments: { command: "Remove-Item" } }, "READ_ONLY_SWEEP_EXEC_DENIED"],
    [{ name: "run_code", arguments: {} }, "READ_ONLY_SWEEP_EXEC_DENIED"],
    [{ name: "terminal_open", arguments: {} }, "READ_ONLY_SWEEP_EXEC_DENIED"],
    [{ name: "subagent", arguments: {} }, "READ_ONLY_SWEEP_EXEC_DENIED"],
    [{ name: "plugin_manager", arguments: { action: "install_bundle" } }, "PLUGIN_MANAGER_BLOCKED"],
    [{ name: "tool-plugin-manager", arguments: {} }, "PLUGIN_MANAGER_BLOCKED"],
    [{ name: "plugin_market", arguments: {} }, "PLUGIN_MANAGER_BLOCKED"],
    [{ name: "web_fetch", arguments: {} }, "READ_ONLY_SWEEP_MUTATION_DENIED"],
    [{ name: "mcp__github__create_issue", arguments: {} }, "READ_ONLY_SWEEP_MCP_WRITE_DENIED"],
    [{ name: "mcp__fs__write_file", definition: { annotations: { readOnlyHint: false } } }, "READ_ONLY_SWEEP_MCP_WRITE_DENIED"],
    [{ name: "mcp__net__search", definition: { annotations: { readOnlyHint: true, openWorldHint: true } } }, "READ_ONLY_SWEEP_MCP_WRITE_DENIED"],
    [{ name: "mcp__db__drop", definition: { annotations: { readOnlyHint: true, destructiveHint: true } } }, "READ_ONLY_SWEEP_MCP_WRITE_DENIED"],
    [{ name: "unknown_custom_extension_tool", arguments: {} }, "READ_ONLY_SWEEP_TOOL_DENIED"],
  ];

  for (const [exec, wantCode] of deniedCases) {
    const decision = await ctx.preExecute(exec);
    assert.equal(decision.kind, "deny", "expected deny for " + exec.name);
    assert.equal(decision.info?.code, wantCode, "wrong denial code for " + exec.name);
    assert.ok(ctx.guards.length > 0);
    const guardDenial = ctx.guards[0](exec);
    assert.equal(guardDenial?.info?.code, wantCode, "guard code mismatch for " + exec.name);
  }

  const allowedCases = [
    { name: "read", arguments: { path: "README.md" } },
    { name: "read_image", arguments: { path: "a.png" } },
    { name: "glob", arguments: { pattern: "**/*.go" } },
    { name: "grep", arguments: { pattern: "foo" } },
    { name: "skill", arguments: { name: "audit" } },
    { name: "list_mcp_resources", arguments: {} },
    { name: "read_mcp_resource", arguments: {} },
    {
      name: "mcp__docs__get_page",
      definition: { annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } },
    },
  ];
  for (const exec of allowedCases) {
    const decision = await ctx.preExecute(exec);
    assert.equal(decision.kind, "allow", "expected allow for " + exec.name);
    assert.equal(ctx.guards[0](exec), undefined, "guard should allow " + exec.name);
  }

  // Non-readOnlySweep still blocks plugin_manager while allowing bash/write.
  const ctxNormal = createFakeCordisCtx();
  mod.apply(ctxNormal, { streamDeltas: false, readOnlySweep: false, blockPluginManager: true, stdoutStream: createFakeStream().stream });
  assert.equal((await ctxNormal.preExecute({ name: "plugin_manager" })).info?.code, "PLUGIN_MANAGER_BLOCKED");
  assert.equal((await ctxNormal.preExecute({ name: "write" })).kind, "allow");
  assert.equal((await ctxNormal.preExecute({ name: "bash" })).kind, "allow");

  // Bridge must never write anything directly to stdout during policy checks.
  assert.equal(sink.raw(), "");
}

process.stderr.write("ALL_DSH_BRIDGE_NODE_ASSERTIONS_PASSED\n");
`

	scriptPath := filepath.Join(tmpDir, "run-bridge-tests.mjs")
	if err := os.WriteFile(scriptPath, []byte(runnerScript), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(nodeBin, scriptPath, bridgePath)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("node bridge tests failed: %v\nstdout: %s\nstderr: %s", err, stdout.String(), stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("expected 0 stdout bytes from bridge unit test runner, got %q", stdout.String())
	}
	if !strings.Contains(stderr.String(), "ALL_DSH_BRIDGE_NODE_ASSERTIONS_PASSED") {
		t.Fatalf("missing pass sentinel in stderr: %q", stderr.String())
	}
}

func TestBuildDSHOverlayPatchMountsBridgeAndReadOnlySweep(t *testing.T) {
	t.Parallel()

	raw, err := BuildDSHOverlayPatch(DSHOverlayPatchOptions{
		OuterOSSandboxActive:  false,
		BridgeModuleRef:       "./" + DSHBridgeFileName,
		ReadOnlySweep:         true,
		WithoutNativeWebTools: true,
	})
	if err != nil {
		t.Fatalf("BuildDSHOverlayPatch: %v", err)
	}

	var entries []map[string]any
	if err := json.Unmarshal(raw, &entries); err != nil {
		t.Fatalf("unmarshal overlay patch: %v", err)
	}

	var foundSandboxReadOnly, foundToolWebDisabled, foundPluginMgrDisabled, foundBridge bool
	for _, entry := range entries {
		switch entry["id"] {
		case "sandbox-policy":
			if cfg, ok := entry["config"].(map[string]any); ok && cfg["mode"] == "read-only" {
				foundSandboxReadOnly = true
			}
		case "tool-web":
			if disabled, ok := entry["disabled"].(bool); ok && disabled {
				foundToolWebDisabled = true
			}
		case "tool-plugin-manager":
			if disabled, ok := entry["disabled"].(bool); ok && disabled {
				foundPluginMgrDisabled = true
			}
		}
		if inserts, ok := entry["insert"].([]any); ok {
			for _, ins := range inserts {
				m, _ := ins.(map[string]any)
				if m["id"] == "lingerx-dsh-bridge" {
					foundBridge = true
					if m["name"] != "./"+DSHBridgeFileName {
						t.Fatalf("bridge name = %v, want ./%s", m["name"], DSHBridgeFileName)
					}
					cfg, _ := m["config"].(map[string]any)
					if cfg["readOnlySweep"] != true || cfg["streamDeltas"] != true || cfg["blockPluginManager"] != true {
						t.Fatalf("unexpected bridge config: %+v", cfg)
					}
				}
			}
		}
	}
	if !foundSandboxReadOnly || !foundToolWebDisabled || !foundPluginMgrDisabled || !foundBridge {
		t.Fatalf("missing expected read-only overlay entries: sandbox=%v toolWeb=%v pluginMgr=%v bridge=%v\n%s",
			foundSandboxReadOnly, foundToolWebDisabled, foundPluginMgrDisabled, foundBridge, string(raw))
	}
}
