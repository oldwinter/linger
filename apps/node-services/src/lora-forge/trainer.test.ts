import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { LoraAdapterRegistry } from "./adapter-registry.js";
import { IdleGateMonitor, type HostTelemetrySnapshot } from "./idle-gate.js";
import {
  buildTrainingCommandSpec,
  LoraTrainer,
  parseTrainingProgressLine,
  type LocalProcessRunner,
  type LoraTrainingJobConfig,
  type TrainingProgressSnapshot,
} from "./trainer.js";

const GIB = 1024 ** 3;
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-lora-trainer-"));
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

function healthyTelemetry(
  overrides?: Partial<HostTelemetrySnapshot>,
): HostTelemetrySnapshot {
  return {
    powerSource: "ac",
    activeInferenceSlots: 0,
    activeUserSessions: 0,
    userIdleSeconds: 1200,
    thermalState: "nominal",
    gpuTempCelsius: 48,
    freeMemoryBytes: 10 * GIB,
    totalMemoryBytes: 24 * GIB,
    observedAt: "2026-12-02T03:00:00Z",
    ...overrides,
  };
}

function makeJobConfig(
  rootDir: string,
  overrides?: Partial<LoraTrainingJobConfig>,
): LoraTrainingJobConfig {
  return {
    adapterName: "Nightly Personal Memory",
    backend: "mlx",
    baseModelId: "qwen3-8b-4bit",
    baseModelPath: path.join(rootDir, "models", "qwen3-8b-4bit"),
    datasetDir: path.join(rootDir, "datasets", "ds1"),
    outputAdapterDir: path.join(rootDir, "adapters", "v1"),
    allowedRootDir: rootDir,
    datasetFormat: "sft",
    datasetProvenance: {
      datasetId: "ds1",
      format: "sft",
      trainCount: 80,
      evalCount: 10,
      totalRedactions: 4,
      manifestSha256: "abc123",
    },
    hyperparameters: {
      maxSteps: 100,
      batchSize: 2,
      learningRate: 1e-5,
      loraLayers: 16,
      loraRank: 16,
      loraAlpha: 32,
    },
    ...overrides,
  };
}

describe("buildTrainingCommandSpec and parseTrainingProgressLine", () => {
  it("builds validated Apple Silicon MLX and NVIDIA Unsloth/PEFT command specs", async () => {
    const rootDir = await makeTempDir();

    const mlxSpec = buildTrainingCommandSpec(
      makeJobConfig(rootDir, { backend: "mlx" }),
    );
    expect(mlxSpec.executable).toBe("python3");
    expect(mlxSpec.args.slice(0, 2)).toEqual(["-m", "mlx_lm.lora"]);
    expect(mlxSpec.args).toContain("--train");
    expect(mlxSpec.args).toContain("--iters");
    expect(mlxSpec.env.HF_HUB_OFFLINE).toBe("1");

    const peftSpec = buildTrainingCommandSpec(
      makeJobConfig(rootDir, {
        backend: "unsloth_peft",
        datasetFormat: "dpo",
      }),
    );
    expect(peftSpec.args.slice(0, 2)).toEqual(["-m", "unsloth_peft_runner"]);
    expect(peftSpec.args).toContain("--mode");
    expect(peftSpec.args).toContain("dpo");
    expect(peftSpec.args).toContain("--local-files-only");
  });

  it("rejects remote URLs, path traversal, and invalid hyperparameters", async () => {
    const rootDir = await makeTempDir();

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, {
          baseModelPath: "https://huggingface.co/org/model",
        }),
      ),
    ).toThrow(/remote URL/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, {
          outputAdapterDir: `${rootDir}/../outside`,
        }),
      ),
    ).toThrow(/traversal/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, {
          outputAdapterDir: path.join(rootDir, "..", "outside"),
        }),
      ),
    ).toThrow(/escapes allowed root/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, {
          hyperparameters: { learningRate: 5 },
        }),
      ),
    ).toThrow(/learningRate/i);
  });

  it("parses MLX and Unsloth/PEFT structured progress lines accurately", () => {
    const mlxTrain = parseTrainingProgressLine(
      "Iter 40: Train loss 1.423, Learning Rate 1.000e-05, It/sec 2.000, Tokens/sec 412.5",
      "mlx",
      100,
    );
    expect(mlxTrain).toMatchObject({
      step: 40,
      totalSteps: 100,
      progressPercent: 40,
      loss: 1.423,
      tokensPerSec: 412.5,
      etaSeconds: 30,
    });

    const mlxVal = parseTrainingProgressLine(
      "Iter 40: Val loss 1.310",
      "mlx",
      100,
      mlxTrain ?? undefined,
    );
    expect(mlxVal?.valLoss).toBe(1.31);
    expect(mlxVal?.loss).toBe(1.423);

    const peftJson = parseTrainingProgressLine(
      JSON.stringify({
        step: 50,
        total_steps: 200,
        loss: 0.94,
        val_loss: 0.89,
        eta_seconds: 95,
      }),
      "unsloth_peft",
      200,
    );
    expect(peftJson).toMatchObject({
      step: 50,
      totalSteps: 200,
      progressPercent: 25,
      loss: 0.94,
      valLoss: 0.89,
      etaSeconds: 95,
    });

    const peftKv = parseTrainingProgressLine(
      "Step 75/150 | loss=0.812 | eta=42s",
      "unsloth_peft",
      150,
    );
    expect(peftKv).toMatchObject({
      step: 75,
      totalSteps: 150,
      progressPercent: 50,
      loss: 0.812,
      etaSeconds: 42,
    });
  });
});

describe("LoraTrainer", () => {
  it("refuses to launch when pre-flight idle gate fails", async () => {
    const rootDir = await makeTempDir();
    let runnerInvoked = false;
    const fakeRunner: LocalProcessRunner = {
      async run() {
        runnerInvoked = true;
        return { exitCode: 0, signal: null };
      },
    };

    const trainer = new LoraTrainer({
      idleGateMonitor: new IdleGateMonitor({
        telemetryProvider: () =>
          healthyTelemetry({ powerSource: "battery", batteryPercent: 55 }),
        logger: silentLogger(),
      }),
      adapterRegistry: new LoraAdapterRegistry({
        registryPath: path.join(rootDir, "registry.json"),
        allowedRootDir: rootDir,
        logger: silentLogger(),
      }),
      processRunner: fakeRunner,
      logger: silentLogger(),
    });

    const result = await trainer.runTrainingJob(makeJobConfig(rootDir));
    expect(result.status).toBe("blocked_by_idle_gate");
    expect(runnerInvoked).toBe(false);
    expect(result.preflightGate.permitted).toBe(false);
  });

  it("streams structured progress and registers a new inactive LoRA version on completion", async () => {
    const rootDir = await makeTempDir();
    const registry = new LoraAdapterRegistry({
      registryPath: path.join(rootDir, "registry.json"),
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });

    const fakeRunner: LocalProcessRunner = {
      async run(_spec, callbacks) {
        callbacks.onStdoutLine(
          "Iter 50: Train loss 1.250, Learning Rate 1.000e-05, It/sec 2.500, Tokens/sec 390.0",
        );
        callbacks.onStdoutLine("Iter 50: Val loss 1.180");
        callbacks.onStdoutLine(
          "Iter 100: Train loss 0.842, Learning Rate 1.000e-05, It/sec 2.500, Tokens/sec 405.0",
        );
        return { exitCode: 0, signal: null };
      },
    };

    const trainer = new LoraTrainer({
      idleGateMonitor: new IdleGateMonitor({
        telemetryProvider: () => healthyTelemetry(),
        pollIntervalMs: 500,
        logger: silentLogger(),
      }),
      adapterRegistry: registry,
      processRunner: fakeRunner,
      logger: silentLogger(),
    });

    const progressEvents: TrainingProgressSnapshot[] = [];
    const result = await trainer.runTrainingJob(makeJobConfig(rootDir), {
      onProgress: (snapshot) => progressEvents.push(snapshot),
    });

    expect(result.status).toBe("completed");
    expect(progressEvents).toHaveLength(3);
    expect(result.lastProgress?.step).toBe(100);
    expect(result.lastProgress?.loss).toBe(0.842);
    expect(result.registeredAdapter).toBeDefined();
    expect(result.registeredAdapter?.active).toBe(false);
    expect(result.registeredAdapter?.version).toBe(1);
    expect(result.registeredAdapter?.finalTrainLoss).toBe(0.842);
    expect(result.registeredAdapter?.finalEvalLoss).toBe(1.18);
  });

  it("cleanly pauses training if the user returns or thermals trip mid-run", async () => {
    const rootDir = await makeTempDir();
    let telemetry = healthyTelemetry();

    const fakeRunner: LocalProcessRunner = {
      run(_spec, callbacks, signal) {
        return new Promise((resolve) => {
          callbacks.onStdoutLine(
            "Iter 20: Train loss 1.610, Learning Rate 1.000e-05, It/sec 2.000",
          );
          // Simulate user starting interactive chat mid-training.
          telemetry = healthyTelemetry({ activeInferenceSlots: 1 });
          signal.addEventListener(
            "abort",
            () => {
              resolve({ exitCode: null, signal: "SIGTERM" });
            },
            { once: true },
          );
        });
      },
    };

    const registry = new LoraAdapterRegistry({
      registryPath: path.join(rootDir, "registry.json"),
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });

    const trainer = new LoraTrainer({
      idleGateMonitor: new IdleGateMonitor({
        telemetryProvider: () => telemetry,
        pollIntervalMs: 50,
        logger: silentLogger(),
      }),
      adapterRegistry: registry,
      processRunner: fakeRunner,
      logger: silentLogger(),
    });

    const result = await trainer.runTrainingJob(makeJobConfig(rootDir));
    expect(result.status).toBe("paused_by_idle_gate");
    expect(result.tripGate?.permitted).toBe(false);
    expect(result.registeredAdapter).toBeUndefined();
    expect(await registry.listAdapters()).toHaveLength(0);
  });
});
