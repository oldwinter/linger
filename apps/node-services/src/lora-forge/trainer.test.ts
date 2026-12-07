import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { LoraAdapterRegistry } from "./adapter-registry.js";
import { IdleGateMonitor, type HostTelemetrySnapshot } from "./idle-gate.js";
import {
  buildSanitizedChildEnv,
  buildTrainingCommandSpec,
  createNodeProcessRunner,
  LoraTrainer,
  LoraTrainerBusyError,
  parseTrainingProgressLine,
  type LocalProcessRunner,
  type LoraTrainingJobConfig,
  type TrainingProgressSnapshot,
} from "./trainer.js";
import { assertLoopbackForgeUrl, validateLocalForgePath } from "./types.js";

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
    expect(mlxSpec.args).toContain("--grad-checkpoint");
    expect(mlxSpec.env.HF_HUB_OFFLINE).toBe("1");

    const mlxNoCheckpoint = buildTrainingCommandSpec(
      makeJobConfig(rootDir, {
        backend: "mlx",
        hyperparameters: { gradCheckpoint: false },
      }),
    );
    expect(mlxNoCheckpoint.args).not.toContain("--grad-checkpoint");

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

  it("enforces single-job concurrency mutex and rejects symlink escapes before launching", async () => {
    const rootDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const symlinkAdapters = path.join(rootDir, "symlink-adapters");
    await fs.symlink(outsideDir, symlinkAdapters);

    let releaseFirstRun: (() => void) | undefined;
    let markRunnerStarted: (() => void) | undefined;
    const runnerStarted = new Promise<void>((resolve) => {
      markRunnerStarted = resolve;
    });
    let runnerCalls = 0;
    const blockingRunner: LocalProcessRunner = {
      run() {
        runnerCalls += 1;
        return new Promise((resolve) => {
          releaseFirstRun = () => resolve({ exitCode: 0, signal: null });
          markRunnerStarted?.();
        });
      },
    };

    const trainer = new LoraTrainer({
      idleGateMonitor: new IdleGateMonitor({
        telemetryProvider: () => healthyTelemetry(),
        pollIntervalMs: 500,
        logger: silentLogger(),
      }),
      adapterRegistry: new LoraAdapterRegistry({
        registryPath: path.join(rootDir, "registry.json"),
        allowedRootDir: rootDir,
        logger: silentLogger(),
      }),
      processRunner: blockingRunner,
      logger: silentLogger(),
    });

    // Symlink escaping allowedRootDir must be blocked before launching any process.
    await expect(
      trainer.runTrainingJob(
        makeJobConfig(rootDir, {
          outputAdapterDir: path.join(symlinkAdapters, "escaped-v1"),
        }),
      ),
    ).rejects.toThrow(/symbolic link/i);
    expect(runnerCalls).toBe(0);

    // First job acquires the concurrency lock; concurrent second job is rejected.
    const firstPromise = trainer.runTrainingJob(makeJobConfig(rootDir));
    await expect(
      trainer.runTrainingJob(
        makeJobConfig(rootDir, {
          outputAdapterDir: path.join(rootDir, "adapters", "v2"),
        }),
      ),
    ).rejects.toBeInstanceOf(LoraTrainerBusyError);
    expect(trainer.getActiveJobCount()).toBe(1);

    await runnerStarted;
    releaseFirstRun?.();
    const firstResult = await firstPromise;
    expect(firstResult.status).toBe("completed");
    expect(trainer.getActiveJobCount()).toBe(0);
    expect(runnerCalls).toBe(1);
  });
});

describe("lora-forge security hardening: option injection, env isolation, subprocess limits, loopback URL", () => {
  it("blocks option injection, non-python executables, UNC paths, Windows reserved names, and prototype keys", async () => {
    const rootDir = await makeTempDir();

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, { pythonExecutable: "/bin/sh" }),
      ),
    ).toThrow(/Python interpreter/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, { pythonExecutable: "-c" }),
      ),
    ).toThrow(/Invalid python executable/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, { pythonExecutable: "../python3" }),
      ),
    ).toThrow(/Invalid python executable/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, { baseModelId: "--evil-flag" }),
      ),
    ).toThrow(/must not start with/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, { baseModelId: "__proto__" }),
      ),
    ).toThrow(/reserved property/i);

    expect(() =>
      buildTrainingCommandSpec(
        makeJobConfig(rootDir, {
          datasetFormat: "--inject" as unknown as "sft",
        }),
      ),
    ).toThrow(/Unsupported LoRA dataset format/i);

    expect(() => validateLocalForgePath("-flag", "baseModelPath")).toThrow(
      /must not start with/i,
    );
    expect(() =>
      validateLocalForgePath("\\\\fileserver\\share\\model", "baseModelPath"),
    ).toThrow(/UNC/i);
    expect(() =>
      validateLocalForgePath(
        path.join(rootDir, "CON.txt"),
        "outputAdapterDir",
        rootDir,
      ),
    ).toThrow(/reserved Windows device name/i);
    expect(() =>
      validateLocalForgePath("C:relative\\path", "baseModelPath"),
    ).toThrow(/drive-relative/i);

    expect(() =>
      assertLoopbackForgeUrl("http://user:pass@127.0.0.1:8080"),
    ).toThrow(/credentials/i);
    expect(() =>
      assertLoopbackForgeUrl("http://127.0.0.1:8080/v1?token=abc"),
    ).toThrow(/query/i);
    expect(() => assertLoopbackForgeUrl("http://0.0.0.0:8080")).toThrow(
      /non-loopback/i,
    );
    expect(() =>
      assertLoopbackForgeUrl("http://[::ffff:127.0.0.1]:8080"),
    ).toThrow(/non-loopback/i);
  });

  it("strips host secrets and loader hooks from child process environment", () => {
    const fakeEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/home",
      TMPDIR: "/tmp",
      LINGER_SECRET_SEED: "synthetic-seed-value",
      OPENAI_API_KEY: "synthetic-key-value",
      DATABASE_URL: "postgres://user:pass@localhost/db",
      PYTHONPATH: "/tmp/hijack",
      LD_PRELOAD: "/tmp/evil.so",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      NODE_OPTIONS: "--require=/tmp/evil.js",
    };
    const childEnv = buildSanitizedChildEnv(
      { HF_HUB_OFFLINE: "1", PYTHONNOUSERSITE: "1" },
      fakeEnv,
    );
    expect(childEnv.PATH).toBe("/usr/bin:/bin");
    expect(childEnv.HF_HUB_OFFLINE).toBe("1");
    expect(childEnv.PYTHONNOUSERSITE).toBe("1");
    expect(childEnv.LINGER_SECRET_SEED).toBeUndefined();
    expect(childEnv.OPENAI_API_KEY).toBeUndefined();
    expect(childEnv.DATABASE_URL).toBeUndefined();
    expect(childEnv.PYTHONPATH).toBeUndefined();
    expect(childEnv.LD_PRELOAD).toBeUndefined();
    expect(childEnv.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(childEnv.NODE_OPTIONS).toBeUndefined();
  });

  it("bounds child stdout/stderr memory, enforces timeout, and escalates SIGTERM to SIGKILL", async () => {
    const rootDir = await makeTempDir();
    const lines: string[] = [];
    const outputRunner = createNodeProcessRunner({
      maxLineBytes: 256,
      maxOutputBytes: 4096,
      maxDurationMs: 10_000,
      killGraceMs: 200,
      baseEnv: {
        PATH: process.env.PATH,
        SYNTHETIC_SECRET_TOKEN: "should-never-appear",
      },
    });

    // Verify bounded output & secret exclusion with a short-lived node script.
    const outLines: string[] = [];
    const okResult = await outputRunner.run(
      {
        backend: "mlx",
        executable: process.execPath,
        args: [
          "-e",
          "console.log('SECRET=' + (process.env.SYNTHETIC_SECRET_TOKEN || 'MISSING')); console.log('X'.repeat(2000));",
        ],
        cwd: rootDir,
        env: { HF_HUB_OFFLINE: "1" },
      },
      {
        onStdoutLine: (line) => outLines.push(line),
        onStderrLine: (line) => lines.push(line),
      },
      new AbortController().signal,
    );
    expect(okResult.exitCode).toBe(0);
    expect(outLines[0]).toBe("SECRET=MISSING");
    expect((outLines[1] ?? "").length).toBeLessThanOrEqual(256);

    // Verify timeout + SIGKILL escalation when a process ignores SIGTERM.
    const timeoutRunner = createNodeProcessRunner({
      maxLineBytes: 256,
      maxOutputBytes: 4096,
      maxDurationMs: 400,
      killGraceMs: 120,
      baseEnv: { PATH: process.env.PATH },
    });
    await expect(
      timeoutRunner.run(
        {
          backend: "mlx",
          executable: process.execPath,
          args: [
            "-e",
            "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
          ],
          cwd: rootDir,
          env: {},
        },
        {
          onStdoutLine: () => {},
          onStderrLine: () => {},
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow(/timed out/i);
  });

  it("rejects non-finite metrics and avoids ReDoS in parseTrainingProgressLine", () => {
    expect(
      parseTrainingProgressLine(
        JSON.stringify({ step: 10, loss: Number.NaN }),
        "unsloth_peft",
        100,
      ),
    ).toBeNull();
    expect(
      parseTrainingProgressLine("Iter 5: Train loss NaN", "mlx", 100),
    ).toBeNull();

    const start = performance.now();
    const hugeAdversarial = `Step 1/10 ${"loss= ".repeat(20_000)} eta=5s`;
    parseTrainingProgressLine(hugeAdversarial, "unsloth_peft", 10);
    expect(performance.now() - start).toBeLessThan(100);
  });

  it("stops active training jobs and SIGKILLs SIGTERM-ignoring process groups on trainer.stop()", async () => {
    const rootDir = await makeTempDir();
    const pidFile = path.join(rootDir, "job.pid");
    const realRunner = createNodeProcessRunner({
      killGraceMs: 150,
      maxDurationMs: 60_000,
      baseEnv: { PATH: process.env.PATH },
    });
    const script = `
      const fs = require("node:fs");
      process.on("SIGTERM", () => {});
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `;
    const trainer = new LoraTrainer({
      idleGateMonitor: new IdleGateMonitor({
        telemetryProvider: () => healthyTelemetry(),
        pollIntervalMs: 500,
        logger: silentLogger(),
      }),
      adapterRegistry: new LoraAdapterRegistry({
        registryPath: path.join(rootDir, "registry.json"),
        allowedRootDir: rootDir,
        logger: silentLogger(),
      }),
      processRunner: {
        run(spec, callbacks, signal) {
          return realRunner.run(
            {
              ...spec,
              executable: process.execPath,
              args: ["-e", script],
            },
            callbacks,
            signal,
          );
        },
      },
      logger: silentLogger(),
    });

    const jobPromise = trainer.runTrainingJob(makeJobConfig(rootDir));
    let pid = 0;
    const waitDeadline = Date.now() + 5_000;
    while (Date.now() < waitDeadline) {
      try {
        pid = Number.parseInt(await fs.readFile(pidFile, "utf8"), 10);
        if (pid > 0) break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    expect(pid).toBeGreaterThan(0);

    const stopStart = performance.now();
    await trainer.stop(3_000);
    expect(performance.now() - stopStart).toBeLessThan(3_000);

    const result = await jobPromise;
    expect(result.status).toBe("cancelled");
    expect(trainer.getActiveJobCount()).toBe(0);

    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});
