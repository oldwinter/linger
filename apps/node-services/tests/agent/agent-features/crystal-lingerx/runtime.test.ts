// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CrystalObjects,
  CrystalStore,
} from "@linger/service-kit/crystal-store";
import { materialTag } from "@linger/service-kit/crystal-lingerx";
import { createTestRunnerGateway } from "../../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
} from "../../runner-gateway/runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "../../runner-gateway/runtime-diagnostics-fixture.js";
import { runtimeModelGateway } from "../../../../src/agent/runner-gateway/runtime-model-gateway.js";
import type {
  LocalModelsSnapshot,
  ModelInvoke,
} from "@linger/wire-contracts/runner-gateway/types";
import type { HttpRoute } from "../../../../src/http-host.js";
import {
  createRuntimeModelCall,
  resolveTarget,
  type ModelPlacement,
  type RuntimeModelGateway,
} from "../../../../src/runtime-model-call.js";
import { FAST_BACKGROUND_PRIORITY } from "../../../../src/model-tasks.js";
import type { FeatureContext } from "../../../../src/agent/agent-features/contracts.js";
import { createCrystalFeature } from "../../../../src/agent/agent-features/crystal-lingerx/feature.js";
import { crystalRuntime } from "../../../../src/agent/agent-features/crystal-lingerx/runtime.js";

const hot = "localmodels-lib-qwen/qwen3-8b:Q4_K_M";
const standby = "localmodels-lib-llama/llama-3-8b:Q4_K_M";
const owner = { tenantId: "tenant", ownerActorId: "human" };
const scope = { tenantId: owner.tenantId, accountId: owner.ownerActorId };
let root: string;
const calls = new Set<ReturnType<typeof createRuntimeModelCall>>();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "crystal-routing-"));
});
afterEach(() => {
  for (const model of calls) model.close();
  calls.clear();
  rmSync(root, { recursive: true, force: true });
});
function snapshot(computer: string): LocalModelsSnapshot {
  return {
    available: true,
    observed_at: "2026-12-26T10:00:00.000Z",
    tool_version: "1.0.0",
    standby_policy: "wake_on_demand",
    pools: [
      {
        id: "unified",
        kind: "unified",
        total_bytes: 32000000000,
        used_bytes: 0,
        holders: [],
      },
    ],
    models: [standby, hot].map((pi_model) => ({
      id: pi_model.split("/")[1]!,
      name: pi_model,
      quant: "Q4_K_M",
      description: "",
      context_tokens: 32768,
      vision: false,
      download_bytes: 4000000000,
      memory_bytes: 6000000000,
      fit: "unified",
      recommended: false,
      availability: { downloadable: true },
      pool: "unified",
      pi_model,
      state: computer === "pc" && pi_model === hot ? "loaded" : "idle",
    })),
  };
}

function harness(withOverride: boolean) {
  const invokeModel = vi.fn<RuntimeModelGateway["invokeModel"]>(async () => ({
    outcome: "completed",
    text: '["Orion"]',
    duration_ms: 2,
  }));
  const catalogs = [standby, hot].map((id, i) => ({
    id,
    runtimeModel: id,
    link: "api" as const,
    isDefault: i === 0,
  }));
  const gateway: RuntimeModelGateway = {
    invokeModel,
    supportsModelInvoke: () => true,
    runtimeModels: (_, type) =>
      type === "pi"
        ? catalogs
        : [{ id: "gpt-5.4", runtimeModel: "gpt-5.4", isDefault: true }],
    localModelsSnapshot: snapshot,
    acquireModelCall: async () => ({
      borrow: () => ({ release: vi.fn() }),
      suspend: vi.fn(),
      resume: async () => {},
      release: vi.fn(),
    }),
  };
  const placement: ModelPlacement = {
    ...owner,
    agentId: "agent",
    computerId: "pc",
    runtimeType: "pi",
    model: hot,
  };
  const placements = vi.fn(
    async (): Promise<ModelPlacement[]> => [
      {
        ...placement,
        workloadOverrides: withOverride
          ? {
              triage: {
                computerId: "cloud",
                runtimeType: "codex",
                model: "gpt-5.4",
              },
            }
          : {},
      },
    ],
  );
  const model = createRuntimeModelCall({
    gateway,
    placements,
    logger: { log: vi.fn() },
  });
  calls.add(model);
  const clerk = crystalRuntime(root, model, snapshot).deps.clerk(
    scope,
    "pc",
    "agent",
  );
  return { clerk, placements, invokeModel, gateway, placement };
}

it.each([true, false])(
  "runs actual triage routing on the loaded Pi model only (cloud override %s)",
  async (override) => {
    const { clerk, placements, invokeModel, gateway, placement } =
      harness(override);
    expect(resolveTarget(gateway, placement).wireModel).toBe(hot);
    await expect(clerk("extract", "private Orion")).resolves.toBe('["Orion"]');
    expect(placements).not.toHaveBeenCalled();
    expect(invokeModel).toHaveBeenCalledTimes(1);
    expect(invokeModel).toHaveBeenCalledWith(
      "pc",
      expect.objectContaining({
        model: hot,
        runtimeType: "pi",
        requireBoundLocalModel: true,
        requireLoadedPi: true,
        queue: expect.objectContaining({ priority: FAST_BACKGROUND_PRIORITY }),
      }),
    );
  },
);
it("refuses a standby rebound if the hot model disappears after snapshot selection", async () => {
  const { gateway, invokeModel, clerk } = harness(true);
  gateway.localModelsSnapshot = () => snapshot("offline");
  await expect(clerk("task", "secret")).rejects.toThrow();
  expect(invokeModel).not.toHaveBeenCalled();
});

async function manual(passiveEnabled = true) {
  const store = new CrystalStore(root, scope);
  const api = new CrystalObjects(store);
  const { id, tag } = await store.locked(() => {
    api.putConfig({ passiveEnabled });
    const { id } = api.createSeed("Orion");
    api.addMaterial(id, { note: "Constellation" });
    return { id, tag: materialTag(api.get(id).materials[0]!) };
  });
  const text = vi.fn(async () => ({
    model: hot,
    output: JSON.stringify({
      identity: { value: "Star group", sources: [tag] },
    }),
  }));
  const online = vi.fn((s: typeof scope) =>
    s.accountId === owner.ownerActorId && s.tenantId === owner.tenantId
      ? ["remote", "pc"]
      : [],
  );
  const runtime = crystalRuntime(root, { text }, snapshot, undefined, online);
  let route!: HttpRoute;
  runtime.mount(
    {
      mount: (r) => {
        route = r;
        return vi.fn();
      },
    },
    "host",
  );
  async function bind(agentId: string, computerId: string) {
    const context = {
      ref: { kind: "meta", agentId, roomId: "room" },
      identity: { sponsor: { actorId: scope.accountId } },
      tenantId: scope.tenantId,
      runtime: { placement: { computerId } },
    } as unknown as FeatureContext;
    const hooks = createCrystalFeature(runtime.deps).context!.create(context);
    return hooks.onContextBound!(context, {} as never);
  }
  const post = async (s = scope) =>
    await route.fetch(
      new Request("http://localhost/internal/v1/crystal/prefill", {
        method: "POST",
        headers: { authorization: "Bearer host" },
        body: JSON.stringify({ ...s, id }),
      }),
    );
  async function check() {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      offline: false,
      fields: { identity: { value: "Star group", sources: [tag] } },
    });
  }
  return { text, bind, post, check, online };
}
it("allows manual prefill with passive extraction disabled", async () => {
  const { bind, check } = await manual(false);
  const binding = await bind("local", "pc");
  await check();
  await binding?.stop();
});
it("prefills before binding any room using only the owner's online hot computers", async () => {
  const { check, text, post, online } = await manual();
  await check();
  expect(online).toHaveBeenCalledWith(scope);
  expect(text).toHaveBeenCalledWith(
    expect.objectContaining({
      placement: expect.objectContaining({
        ...owner,
        computerId: "pc",
        model: hot,
      }),
    }),
  );
  expect((await post({ ...scope, tenantId: "other" })).status).toBe(404);
  expect(text).toHaveBeenCalledOnce();
});
it("keeps simultaneous rooms and ignores later cold placements, then retires disposed entries", async () => {
  const { bind, check, text, online, post } = await manual();
  const first = await bind("local", "pc");
  const second = await bind("local", "pc");
  const remote = await bind("remote", "remote");
  await first?.stop();
  await check();
  expect(text).toHaveBeenLastCalledWith(
    expect.objectContaining({
      placement: expect.objectContaining({ agentId: "local" }),
    }),
  );
  await second?.stop();
  await check();
  expect(text).toHaveBeenLastCalledWith(
    expect.objectContaining({
      placement: expect.objectContaining({ agentId: "crystal-prefill" }),
    }),
  );
  online.mockReturnValue(["remote"]);
  expect((await post()).status).toBe(404);
  expect(text).toHaveBeenCalledTimes(2);
  await remote?.stop();
});

it("sends only a hot, non-waking Pi command on a ready runner owned by the current tenant and actor", async () => {
  const gateway = createTestRunnerGateway();
  const peer = new RecordingPeer();
  const diagnostics = runtimeDiagnostics({ ready: ["pi"], link: "api" });
  for (const diagnostic of diagnostics) {
    if (diagnostic.type !== "pi") continue;
    diagnostic.models = [standby, hot].map((id, i) => ({
      id,
      label: id,
      allowed_reasoning_effort: [],
      is_default: i === 0,
      link: "api" as const,
    }));
  }
  const connection = await acceptReadyConnection(
    gateway,
    peer,
    { ...hello(), runtimes: ["pi"], runtime_diagnostics: diagnostics },
    defaultAgentPlacement({
      agentId: "agent-another-me",
      runtime: { type: "pi" },
    }),
  );
  const placements = vi.fn(async () => []);
  const model = createRuntimeModelCall({
    gateway: runtimeModelGateway(gateway),
    placements,
  });
  try {
    const accountId = "actor-alice",
      tenantId = "tenant-acme",
      computerId = "runner-local";
    await connection.receive({
      type: "runner.local_models",
      protocol_version: "2",
      runner_id: computerId,
      sent_at: "2026-12-26T10:00:00.000Z",
      revision: 1,
      local_models: snapshot("pc"),
    });
    expect(gateway.onlineOwnerPiComputers(tenantId, accountId)).toEqual([
      computerId,
    ]);
    expect(gateway.onlineOwnerPiComputers(tenantId, "other")).toEqual([]);
    expect(gateway.onlineOwnerPiComputers("other", accountId)).toEqual([]);
    const deps = crystalRuntime(
      root,
      model,
      (id) => gateway.localModelsSnapshot(id),
      undefined,
      (s) => gateway.onlineOwnerPiComputers(s.tenantId, s.accountId),
    ).deps;
    const commands = () =>
      peer.sent.filter(
        (m): m is ModelInvoke =>
          m.type === "execute" && m.kind === "model_invoke",
      );
    const call = deps.clerk(
      { accountId, tenantId },
      computerId,
      "agent-another-me",
    );
    const pending = call("extract", "Orion");
    await vi.waitFor(() => expect(commands()).toHaveLength(1));
    const command = commands()[0]!;
    expect(command).toMatchObject({
      model: hot,
      runtime_type: "pi",
      wake_local_model: false,
    });
    expect(placements).not.toHaveBeenCalled();
    await connection.receive({
      type: "executed",
      kind: "model_invoke",
      runner_id: computerId,
      command_id: command.command_id,
      invoke_id: command.invoke_id,
      outcome: "completed",
      text: "[]",
      model: hot,
      duration_ms: 1,
    });
    await expect(pending).resolves.toBe("[]");
    await connection.receive({
      type: "runner.local_models",
      protocol_version: "2",
      runner_id: computerId,
      sent_at: "2026-12-26T10:00:01.000Z",
      revision: 2,
      local_models: snapshot("cold"),
    });
    await expect(call("extract", "Orion")).resolves.toBeUndefined();
    expect(commands()).toHaveLength(1);
  } finally {
    model.close();
    connection.disconnect();
    gateway.close();
  }
});
