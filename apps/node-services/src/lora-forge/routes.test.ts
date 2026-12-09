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

    // Start first job: returns 202 Accepted immediately while running in background.
    const firstJobRes = await app.request("/internal/v1/lora-forge/jobs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        backend: "mlx",
        baseModelId: "qwen3-8b",
        datasetFormat: "sft",
      }),
    });
    expect(firstJobRes.status).toBe(202);
    const startedBody = (await firstJobRes.json()) as {
      jobId: string;
      status: string;
    };
    expect(startedBody.status).toBe("running");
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
    expect(overview.activeJob?.jobId).toBe(startedBody.jobId);

    const cancelRes = await app.request(
      `/internal/v1/lora-forge/jobs/${overview.activeJob!.jobId}/cancel`,
      { method: "POST" },
    );
    expect(cancelRes.status).toBe(200);
    expect(abortedRunningJob).toBe(true);

    releaseTraining?.();
    const deadline = Date.now() + 2_000;
    while (trainer.getActiveJobCount() > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(trainer.getActiveJobCount()).toBe(0);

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

  it("detaches async training from HTTP request aborts, auto-discovers oMLX baseModelPath, and persists latestDataset across restarts", async () => {
    const tempBase = await makeTempDir();
    const forgeRoot = path.join(tempBase, "forge");
    const homeDir = path.join(tempBase, "home");
    const omlxModelDir = path.join(
      homeDir,
      ".omlx",
      "models",
      "mlx-community",
      "Qwen3-8B-4bit",
    );
    await fs.mkdir(forgeRoot, { recursive: true });
    await fs.mkdir(omlxModelDir, { recursive: true });
    await fs.writeFile(path.join(omlxModelDir, "config.json"), "{}", "utf8");
    const realOmlxModelDir = await fs.realpath(omlxModelDir);

    let capturedModelArg = "";
    let capturedDataArg = "";
    let finishJob!: () => void;
    let markStarted!: () => void;
    const jobStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const makeServices = () => {
      const idleGateMonitor = new IdleGateMonitor({
        telemetryProvider: () => ({
          powerSource: "ac",
          activeInferenceSlots: 0,
          activeUserSessions: 0,
          userIdleSeconds: 900,
          thermalState: "nominal",
          gpuTempCelsius: 45,
          freeMemoryBytes: 12 * GIB,
          totalMemoryBytes: 24 * GIB,
          observedAt: "2026-12-09T03:00:00Z",
        }),
        logger: silentLogger(),
      });
      const adapterRegistry = new LoraAdapterRegistry({
        registryPath: path.join(forgeRoot, "registry.json"),
        allowedRootDir: forgeRoot,
        logger: silentLogger(),
      });
      const trainer = new LoraTrainer({
        idleGateMonitor,
        adapterRegistry,
        processRunner: {
          run(spec, callbacks, signal) {
            const modelFlagIdx = spec.args.indexOf("--model");
            capturedModelArg =
              modelFlagIdx >= 0 ? (spec.args[modelFlagIdx + 1] ?? "") : "";
            const dataFlagIdx = spec.args.indexOf("--data");
            capturedDataArg =
              dataFlagIdx >= 0 ? (spec.args[dataFlagIdx + 1] ?? "") : "";
            markStarted();
            return new Promise((resolve) => {
              if (signal.aborted) {
                resolve({ exitCode: null, signal: "SIGTERM" });
                return;
              }
              signal.addEventListener(
                "abort",
                () => resolve({ exitCode: null, signal: "SIGTERM" }),
                { once: true },
              );
              finishJob = () => {
                callbacks.onStdoutLine(
                  "Iter 20: Train loss 0.72, Learning Rate 1.0e-5, It/sec 2.0",
                );
                resolve({ exitCode: 0, signal: null });
              };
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
      return { idleGateMonitor, adapterRegistry, trainer, sandbox };
    };

    // Instance 1 builds and atomically persists latestDataset.
    const services1 = makeServices();
    const app1 = createLoraForgeApp({
      ...services1,
      forgeRootDir: forgeRoot,
      homeDir,
      environment: {},
      loadPersonalSources: async () => ({
        wikiExcerpts: [
          {
            id: "w1",
            title: "Local Notes",
            content: "Keep responses concise and grounded.",
          },
        ],
      }),
    });

    const dsRes = await app1.request("/internal/v1/lora-forge/datasets/build", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "sft" }),
    });
    expect(dsRes.status).toBe(201);
    const builtDataset = (await dsRes.json()) as {
      datasetId: string;
      trainPath: string;
    };

    const metaStat = await fs.stat(path.join(forgeRoot, "latest-dataset.json"));
    expect(metaStat.isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect(metaStat.mode & 0o777).toBe(0o600);
    }

    // Instance 2 reloads persisted latestDataset on startup and runs async job.
    const services2 = makeServices();
    const app2 = createLoraForgeApp({
      ...services2,
      forgeRootDir: forgeRoot,
      homeDir,
      environment: {},
    });

    const reloadedOverview = await app2.request(
      "/internal/v1/lora-forge/overview",
    );
    expect(reloadedOverview.status).toBe(200);
    const overviewData = (await reloadedOverview.json()) as {
      latestDataset: { datasetId: string } | null;
    };
    expect(overviewData.latestDataset?.datasetId).toBe(builtDataset.datasetId);

    // Send POST /jobs with a client AbortController and abort it right after 202.
    const reqAbort = new AbortController();
    const startRes = await app2.fetch(
      new Request("http://127.0.0.1/internal/v1/lora-forge/jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          backend: "mlx",
          baseModelId: "mlx-community--Qwen3-8B-4bit",
          datasetFormat: "sft",
        }),
        signal: reqAbort.signal,
      }),
    );
    expect(startRes.status).toBe(202);
    const started = (await startRes.json()) as {
      jobId: string;
      status: string;
      baseModelPath: string;
    };
    expect(started.status).toBe("running");
    expect(started.baseModelPath).toBe(realOmlxModelDir);

    await jobStarted;
    // Simulating a proxy timeout aborting the original HTTP request must NOT kill training.
    reqAbort.abort(new Error("Upstream proxy 120s timeout"));
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(capturedModelArg).toBe(realOmlxModelDir);
    expect(capturedDataArg).toBe(path.dirname(builtDataset.trainPath));

    finishJob();
    const waitDeadline = Date.now() + 2_000;
    let finalJob: { status: string; step: number; adapterId?: string } | null =
      null;
    while (Date.now() < waitDeadline) {
      const poll = await app2.request(
        `/internal/v1/lora-forge/jobs/${started.jobId}`,
      );
      if (poll.status === 200) {
        finalJob = (await poll.json()) as {
          status: string;
          step: number;
          adapterId?: string;
        };
        if (finalJob.status !== "running") break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(finalJob?.status).toBe("completed");
    expect(finalJob?.step).toBe(20);
    expect(finalJob?.adapterId).toBeTruthy();

    // Registered adapter persists baseModelPath & adapterPath cleanly.
    const adapters = await services2.adapterRegistry.listAdapters();
    expect(adapters).toHaveLength(1);
    expect(adapters[0]?.baseModelPath).toBe(realOmlxModelDir);
    expect(adapters[0]?.adapterPath).toBe(adapters[0]?.weightsPath);

    // Corrupt latest-dataset.json on restart is ignored gracefully.
    await fs.writeFile(
      path.join(forgeRoot, "latest-dataset.json"),
      "{not-valid-json",
      "utf8",
    );
    const app3 = createLoraForgeApp({
      ...makeServices(),
      forgeRootDir: forgeRoot,
      homeDir,
      environment: {},
    });
    const corruptOverview = (await (
      await app3.request("/internal/v1/lora-forge/overview")
    ).json()) as { latestDataset: unknown };
    expect(corruptOverview.latestDataset).toBeNull();
  });

  it("rejects adapter activation when the artifact directory is swapped with an escaping symlink", async () => {
    const forgeRoot = await makeTempDir();
    const outsideDir = await makeTempDir();
    const idleGateMonitor = new IdleGateMonitor({
      telemetryProvider: () => ({
        powerSource: "ac",
        activeInferenceSlots: 0,
        activeUserSessions: 0,
        userIdleSeconds: 600,
        thermalState: "nominal",
        freeMemoryBytes: 12 * GIB,
        totalMemoryBytes: 24 * GIB,
        observedAt: "2026-12-09T03:00:00Z",
      }),
      logger: silentLogger(),
    });
    const adapterRegistry = new LoraAdapterRegistry({
      registryPath: path.join(forgeRoot, "registry.json"),
      allowedRootDir: forgeRoot,
      logger: silentLogger(),
    });
    const adapterDir = path.join(forgeRoot, "adapters", "swap-test");
    await fs.mkdir(adapterDir, { recursive: true });
    const adapter = await adapterRegistry.registerAdapter({
      name: "Swap Test",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      weightsPath: adapterDir,
      datasetProvenance: {
        datasetId: "ds1",
        format: "sft",
        trainCount: 2,
        evalCount: 0,
        totalRedactions: 0,
        manifestSha256: "abc",
      },
      finalTrainLoss: 0.8,
      totalSteps: 10,
    });

    // Replace adapter directory with a symlink escaping forgeRootDir before activation.
    await fs.rm(adapterDir, { recursive: true, force: true });
    await fs.symlink(outsideDir, adapterDir);

    const app = createLoraForgeApp({
      idleGateMonitor,
      adapterRegistry,
      trainer: new LoraTrainer({
        idleGateMonitor,
        adapterRegistry,
        logger: silentLogger(),
      }),
      sandbox: new BaseVsLoraSandbox({
        adapterRegistry,
        modelCaller: async () => ({ content: "ok", latencyMs: 5 }),
        logger: silentLogger(),
      }),
      forgeRootDir: forgeRoot,
    });

    const activateRes = await app.request(
      `/internal/v1/lora-forge/adapters/${adapter.id}/activate`,
      { method: "POST" },
    );
    expect(activateRes.status).toBe(400);
    expect(await adapterRegistry.getActiveAdapter("qwen3-8b")).toBeNull();
  });
});
