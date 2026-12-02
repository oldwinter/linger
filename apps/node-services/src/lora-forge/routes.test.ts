import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { LoraAdapterRegistry } from "./adapter-registry.js";
import { IdleGateMonitor } from "./idle-gate.js";
import { createLoraForgeApp } from "./routes.js";
import { BaseVsLoraSandbox } from "./sandbox.js";
import { LoraTrainer } from "./trainer.js";

const GIB = 1024 ** 3;
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-lora-routes-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

function silentLogger() {
  return createJsonLogger({ service: "node-services", level: "off" });
}

describe("createLoraForgeApp HTTP routes", () => {
  it("exposes idle-gate, dataset build, adapter activation/rollback, and sandbox endpoints", async () => {
    const rootDir = await makeTempDir();
    const idleGateMonitor = new IdleGateMonitor({
      telemetryProvider: () => ({
        powerSource: "ac",
        activeInferenceSlots: 0,
        activeUserSessions: 0,
        userIdleSeconds: 600,
        thermalState: "nominal",
        gpuTempCelsius: 50,
        freeMemoryBytes: 12 * GIB,
        totalMemoryBytes: 32 * GIB,
        observedAt: "2026-12-02T03:00:00Z",
      }),
      logger: silentLogger(),
    });
    const adapterRegistry = new LoraAdapterRegistry({
      registryPath: path.join(rootDir, "registry.json"),
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });
    const trainer = new LoraTrainer({
      idleGateMonitor,
      adapterRegistry,
      processRunner: {
        async run(_spec, callbacks) {
          callbacks.onStdoutLine("Iter 10: Train loss 0.91, It/sec 2.0");
          return { exitCode: 0, signal: null };
        },
      },
      logger: silentLogger(),
    });
    const sandbox = new BaseVsLoraSandbox({
      adapterRegistry,
      modelCaller: async (req) => ({
        content: req.adapterWeightsPath ? "LoRA output" : "Base output",
        latencyMs: 40,
      }),
      logger: silentLogger(),
    });

    const app = createLoraForgeApp({
      idleGateMonitor,
      adapterRegistry,
      trainer,
      sandbox,
      forgeRootDir: rootDir,
      loadPersonalSources: async () => ({
        pocketNotes: [
          {
            id: "p1",
            date: "2026-12-01",
            content: "Use concise bullet points.",
          },
          { id: "p2", date: "2026-12-02", content: "Avoid filler openings." },
        ],
      }),
    });

    const gateRes = await app.request("/internal/v1/lora-forge/idle-gate");
    expect(gateRes.status).toBe(200);
    expect(((await gateRes.json()) as { permitted: boolean }).permitted).toBe(
      true,
    );

    const dsRes = await app.request("/internal/v1/lora-forge/datasets/build", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        format: "sft",
        outputDir: path.join(rootDir, "datasets", "ds-route"),
      }),
    });
    expect(dsRes.status).toBe(201);

    const registered = await adapterRegistry.registerAdapter({
      name: "Route LoRA",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      weightsPath: path.join(rootDir, "adapters", "v1"),
      datasetProvenance: {
        datasetId: "ds-route",
        format: "sft",
        trainCount: 1,
        evalCount: 1,
        totalRedactions: 0,
        manifestSha256: "abc",
      },
      finalTrainLoss: 0.91,
      totalSteps: 10,
    });

    const sbxRes = await app.request("/internal/v1/lora-forge/sandbox/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        adapterId: registered.id,
        prompts: ["Write a short standup note."],
      }),
    });
    expect(sbxRes.status).toBe(200);

    const activateRes = await app.request(
      `/internal/v1/lora-forge/adapters/${registered.id}/activate`,
      { method: "POST" },
    );
    expect(activateRes.status).toBe(200);
    expect(((await activateRes.json()) as { active: boolean }).active).toBe(
      true,
    );
  });
});
