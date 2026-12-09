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

  it("enforces body limits, concurrent training 409 lock, jobId-scoped cancel, and rejects path/prototype injection", async () => {
    const rootDir = await makeTempDir();
    let releaseTraining: (() => void) | undefined;
    let markTrainingStarted: (() => void) | undefined;
    const trainingStarted = new Promise<void>((resolve) => {
      markTrainingStarted = resolve;
    });
    let abortedRunningJob = false;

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
        run(_spec, _callbacks, signal) {
          return new Promise((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                abortedRunningJob = true;
                resolve({ exitCode: null, signal: "SIGTERM" });
              },
              { once: true },
            );
            releaseTraining = () => resolve({ exitCode: 0, signal: null });
            markTrainingStarted?.();
          });
        },
      },
      logger: silentLogger(),
    });
    const sandbox = new BaseVsLoraSandbox({
      adapterRegistry,
      modelCaller: async () => ({ content: "ok", latencyMs: 10 }),
      logger: silentLogger(),
    });
    const app = createLoraForgeApp({
      idleGateMonitor,
      adapterRegistry,
      trainer,
      sandbox,
      forgeRootDir: rootDir,
      loadPersonalSources: async () => ({
        pocketNotes: [{ id: "p1", date: "2026-12-01", content: "Note" }],
      }),
    });

    // Oversized JSON body is rejected with 413.
    const hugeRes = await app.request(
      "/internal/v1/lora-forge/datasets/build",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          format: "sft",
          padding: "A".repeat(300 * 1024),
        }),
      },
    );
    expect(hugeRes.status).toBe(413);

    // Direct forgeRootDir as outputDir and out-of-range evalRatio are rejected.
    const rootOutRes = await app.request(
      "/internal/v1/lora-forge/datasets/build",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "sft", outputDir: rootDir }),
      },
    );
    expect(rootOutRes.status).toBe(400);

    const badEvalRes = await app.request(
      "/internal/v1/lora-forge/datasets/build",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "sft", evalRatio: 0.9 }),
      },
    );
    expect(badEvalRes.status).toBe(400);

    // Path traversal via baseModelId or adapterName must be rejected.
    const badModelRes = await app.request("/internal/v1/lora-forge/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        backend: "mlx",
        baseModelId: "../adapters/evil",
        datasetFormat: "sft",
      }),
    });
    expect(badModelRes.status).toBe(400);

    // Start first job and verify second concurrent job gets 409 Conflict.
    const firstJobPromise = app.request("/internal/v1/lora-forge/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        backend: "mlx",
        baseModelId: "qwen3-8b",
        datasetFormat: "sft",
      }),
    });
    await trainingStarted;

    const conflictRes = await app.request("/internal/v1/lora-forge/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        backend: "mlx",
        baseModelId: "qwen3-8b",
        datasetFormat: "sft",
      }),
    });
    expect(conflictRes.status).toBe(409);

    // Cancelling with a wrong jobId must NOT abort the active job.
    const wrongCancelRes = await app.request(
      "/internal/v1/lora-forge/jobs/job-does-not-match/cancel",
      { method: "POST" },
    );
    expect(wrongCancelRes.status).toBe(404);
    expect(abortedRunningJob).toBe(false);

    // Fetch active jobId via overview and cancel it properly.
    const overviewRes = await app.request("/internal/v1/lora-forge/overview");
    const overview = (await overviewRes.json()) as {
      activeJob: { jobId: string } | null;
    };
    expect(overview.activeJob?.jobId).toBeTruthy();

    const cancelRes = await app.request(
      `/internal/v1/lora-forge/jobs/${overview.activeJob!.jobId}/cancel`,
      { method: "POST" },
    );
    expect(cancelRes.status).toBe(200);
    expect(abortedRunningJob).toBe(true);

    releaseTraining?.();
    const firstJobRes = await firstJobPromise;
    expect(firstJobRes.status).toBe(200);

    // Prototype pollution key in adapter rollback and non-string prompts are rejected.
    const protoRollback = await app.request(
      "/internal/v1/lora-forge/adapters/rollback",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseModelId: "__proto__" }),
      },
    );
    expect(protoRollback.status).toBe(400);

    const badPrompts = await app.request(
      "/internal/v1/lora-forge/sandbox/run",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adapterId: "a1", prompts: ["ok", 123] }),
      },
    );
    expect(badPrompts.status).toBe(400);
  });

  it("honors body.sources checkboxes when building a personal dataset", async () => {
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
        async run() {
          return { exitCode: 0, signal: null };
        },
      },
      logger: silentLogger(),
    });
    const sandbox = new BaseVsLoraSandbox({
      adapterRegistry,
      modelCaller: async () => ({ content: "ok", latencyMs: 5 }),
      logger: silentLogger(),
    });

    const app = createLoraForgeApp({
      idleGateMonitor,
      adapterRegistry,
      trainer,
      sandbox,
      forgeRootDir: rootDir,
      loadPersonalSources: async () => ({
        wikiExcerpts: [
          {
            id: "wiki-alpha-1",
            title: "Project Alpha",
            content: "Alpha ships weekly milestones with strict telemetry.",
          },
        ],
        pocketNotes: [
          {
            id: "p1",
            date: "2026-12-01",
            content: "Prefer concise status updates.",
          },
        ],
      }),
    });

    const res = await app.request("/internal/v1/lora-forge/datasets/build", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        format: "sft",
        outputDir: path.join(rootDir, "datasets", "ds-filtered"),
        sources: {
          wiki: true,
          pocketNotes: false,
          myRules: false,
          blindBattles: false,
        },
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      sourceCounts: { wiki: number; pocket_note: number };
    };
    expect(body.sourceCounts.wiki).toBe(1);
    expect(body.sourceCounts.pocket_note).toBe(0);
  });
});
