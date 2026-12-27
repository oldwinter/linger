import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type {
  ModelInvoke,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import { CURRENT_RUNNER_CAPABILITIES } from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

let ephemeralChat: typeof import("../../../src/ephemeral-chat-lingerx.js").ephemeralChat;
let resetNodeAirgapForTest: typeof import("../../../src/airgap-runtime.js").resetNodeAirgapForTest;
let setNodeAirgapEnabled: typeof import("../../../src/airgap-runtime.js").setNodeAirgapEnabled;
let setNodeAirgapSyncState: typeof import("../../../src/airgap-runtime.js").setNodeAirgapSyncState;
let createModelCallLog: typeof import("../../../src/model-call-log.js").createModelCallLog;

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("../../../src/model-call-log.js", () => ({
    createModelCallLog: vi.fn(() => {
      throw new Error("No prompt log allowed");
    }),
  }));
  ({ ephemeralChat } = await import("../../../src/ephemeral-chat-lingerx.js"));
  ({ resetNodeAirgapForTest, setNodeAirgapEnabled, setNodeAirgapSyncState } =
    await import("../../../src/airgap-runtime.js"));
  ({ createModelCallLog } = await import("../../../src/model-call-log.js"));
});

afterAll(() => {
  vi.doUnmock("../../../src/model-call-log.js");
  vi.resetModules();
});
const local = "localmodels-lib-qwen4/qwen4",
  cloud = "localmodels-byok/grok";
const placement = {
  tenant_id: "tenant-acme",
  owner_actor_id: "human-alice",
  agent_id: "agent-reviewer",
  computer_id: "runner-local",
};
const messages = [
  { role: "user", content: "first" },
  { role: "assistant", content: "reply" },
  { role: "user", content: "follow-up" },
];
const fail = (status: number, code: string) => new Response(code, { status });
const request = (model = local, local_only = model === local) => ({
  ...placement,
  chat: { model, local_only, messages },
});
const signal = () => new AbortController().signal;
afterEach(() => resetNodeAirgapForTest());

async function connect(daemonVersion = "0.87.0") {
  const usage = vi.fn();
  const gateway = createTestRunnerGateway({ onModelInvokeUsage: usage });
  const peer = new RecordingPeer();
  const diagnostics = runtimeDiagnostics({ ready: ["pi"], link: "api" }).map(
    (d) =>
      d.type === "pi"
        ? {
            ...d,
            models: [local, cloud].map((id) => ({
              id,
              label: id,
              allowed_reasoning_effort: [],
              is_default: id === local,
              link: "api",
            })),
          }
        : d,
  ) as RunnerHello["runtime_diagnostics"];
  const connection = await acceptReadyConnection(
    gateway,
    peer,
    {
      ...hello(),
      runtimes: ["pi"],
      daemon_version: daemonVersion,
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runtime_diagnostics: diagnostics,
    },
    defaultAgentPlacement({ runtime: { type: "pi", model: local } }),
  );
  const commands = () =>
    peer.sent.filter(
      (e): e is ModelInvoke =>
        e.type === "execute" && e.kind === "model_invoke",
    );
  return { connection, gateway, peer, commands, usage };
}

it("hides the catalog from daemons without streamed model deltas", async () => {
  const { gateway, connection } = await connect("0.75.0");
  try {
    const catalog = await ephemeralChat(
      gateway,
      placement,
      signal(),
      fail,
    ).json();
    expect(catalog.items).toEqual([]);
  } finally {
    connection.disconnect();
  }
});

it("streams a one-shot Pi conversation offline without a session, workspace, model log or persisted usage", async () => {
  const { gateway, commands, connection, usage } = await connect();
  try {
    setNodeAirgapEnabled(true);
    const catalog = await ephemeralChat(
      gateway,
      placement,
      signal(),
      fail,
    ).json();
    expect(catalog.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: local, local: true }),
        expect.objectContaining({ id: cloud, local: false }),
      ]),
    );
    const response = ephemeralChat(gateway, request(), signal(), fail);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(commands()).toHaveLength(1));
    const cmd = commands()[0]!;
    expect(cmd).toMatchObject({
      model: local,
      runtime_type: "pi",
      stream_deltas: true,
      mode: "text",
      tenant_id: placement.tenant_id,
      owner_actor_id: placement.owner_actor_id,
    });
    expect(cmd.input).toContain(JSON.stringify(messages));
    for (const key of [
      "session_key",
      "workspace_files",
      "instructions",
      "context_key",
    ])
      expect(cmd).not.toHaveProperty(key);
    const ids = {
      command_id: cmd.command_id,
      runner_id: "runner-local",
      invoke_id: cmd.invoke_id,
    };
    await connection.receive({
      type: "model_invoke.delta",
      ...ids,
      seq: 1,
      delta: "part",
    });
    const reader = response
      .body!.pipeThrough(new TextDecoderStream())
      .getReader();
    expect((await reader.read()).value).toBe('{"delta":"part"}\n');
    await connection.receive({
      type: "executed",
      kind: "model_invoke",
      ...ids,
      outcome: "completed",
      text: "partial",
      duration_ms: 42,
      usage: { input_tokens: 2, cached_input_tokens: 0, output_tokens: 3 },
    });
    expect((await reader.read()).value).toBe('{"done":"partial"}\n');
    expect((await reader.read()).done).toBe(true);
    expect(usage).not.toHaveBeenCalled();
    expect(createModelCallLog).not.toHaveBeenCalled();
  } finally {
    connection.disconnect();
  }
});

it("rejects stale or falsely local choices and cancels a cloud turn when airgap activates", async () => {
  const { gateway, commands, connection, peer } = await connect();
  try {
    setNodeAirgapSyncState("pending");
    expect(ephemeralChat(gateway, request(cloud), signal(), fail).status).toBe(
      403,
    );
    setNodeAirgapSyncState("synced");
    setNodeAirgapEnabled(true);
    expect(ephemeralChat(gateway, request(cloud), signal(), fail).status).toBe(
      403,
    );
    expect(
      ephemeralChat(gateway, request(cloud, true), signal(), fail).status,
    ).toBe(400);
    expect(
      ephemeralChat(gateway, request("pi-default"), signal(), fail).status,
    ).toBe(400);
    expect(commands()).toHaveLength(0);
    setNodeAirgapEnabled(false);
    const response = ephemeralChat(gateway, request(cloud), signal(), fail);
    await vi.waitFor(() => expect(commands()).toHaveLength(1));
    expect(commands()[0]?.model).toBe(cloud);
    setNodeAirgapEnabled(true);
    await expect(response.text()).rejects.toThrow("interrupted");
    await vi.waitFor(() =>
      expect(
        peer.sent.some(
          (e) => e.type === "cancel" && e.target === "model_invoke",
        ),
      ).toBe(true),
    );
  } finally {
    connection.disconnect();
  }
});
