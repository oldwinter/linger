import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { LoraAdapterRegistry } from "./adapter-registry.js";
import { BaseVsLoraSandbox } from "./sandbox.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-lora-registry-"));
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

describe("LoraAdapterRegistry and BaseVsLoraSandbox", () => {
  it("tracks versions, hot-swaps active adapter per base model, persists across reload, and supports rollback", async () => {
    const rootDir = await makeTempDir();
    const registryPath = path.join(rootDir, "adapters-registry.json");

    const registry = new LoraAdapterRegistry({
      registryPath,
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });

    const v1 = await registry.registerAdapter({
      name: "Memory LoRA v1",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      weightsPath: path.join(rootDir, "adapters", "v1"),
      datasetProvenance: {
        datasetId: "ds-1",
        format: "sft",
        trainCount: 50,
        evalCount: 5,
        totalRedactions: 2,
        manifestSha256: "hash1",
      },
      finalTrainLoss: 1.12,
      totalSteps: 100,
    });

    const v2 = await registry.registerAdapter({
      name: "Memory LoRA v2",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      weightsPath: path.join(rootDir, "adapters", "v2"),
      datasetProvenance: {
        datasetId: "ds-2",
        format: "dpo",
        trainCount: 80,
        evalCount: 8,
        totalRedactions: 5,
        manifestSha256: "hash2",
      },
      finalTrainLoss: 0.78,
      totalSteps: 200,
    });

    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);
    expect(await registry.getActiveAdapter("qwen3-8b")).toBeNull();

    // Activate v1, then hot-swap to v2.
    await registry.activateAdapter(v1.id);
    expect((await registry.getActiveAdapter("qwen3-8b"))?.id).toBe(v1.id);

    await registry.activateAdapter(v2.id);
    expect((await registry.getActiveAdapter("qwen3-8b"))?.id).toBe(v2.id);

    // Reload from disk and verify rollback returns immediately to v1.
    const reloaded = new LoraAdapterRegistry({
      registryPath,
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });
    expect((await reloaded.getActiveAdapter("qwen3-8b"))?.id).toBe(v2.id);

    const rollback = await reloaded.rollbackAdapter("qwen3-8b");
    expect(rollback.rolledBackFromId).toBe(v2.id);
    expect(rollback.activeAdapter?.id).toBe(v1.id);
  });

  it("evaluates Base Model vs Personal LoRA side-by-side and computes activation recommendation", async () => {
    const rootDir = await makeTempDir();
    const registry = new LoraAdapterRegistry({
      registryPath: path.join(rootDir, "registry.json"),
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });

    const adapter = await registry.registerAdapter({
      name: "Personal Tone LoRA",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      weightsPath: path.join(rootDir, "adapters", "tone-v1"),
      datasetProvenance: {
        datasetId: "ds-tone",
        format: "dpo",
        trainCount: 60,
        evalCount: 6,
        totalRedactions: 0,
        manifestSha256: "hash-tone",
      },
      finalTrainLoss: 0.85,
      totalSteps: 120,
    });

    const sandbox = new BaseVsLoraSandbox({
      adapterRegistry: registry,
      logger: silentLogger(),
      modelCaller: async (request) => {
        if (request.adapterWeightsPath) {
          return {
            content: `[Personal LoRA] Crisp bullet answer for: ${request.prompt}`,
            latencyMs: 95,
          };
        }
        return {
          content: `[Base Model] Generic verbose answer for: ${request.prompt}`,
          latencyMs: 85,
        };
      },
    });

    const run = await sandbox.runComparison({
      adapterId: adapter.id,
      prompts: [
        "Summarize my weekly priorities.",
        "Draft a concise status update for the backend migration.",
      ],
    });

    expect(run.items).toHaveLength(2);
    expect(run.items[0]?.baseOutput).toContain("[Base Model]");
    expect(run.items[0]?.loraOutput).toContain("[Personal LoRA]");
    expect(run.summary.recommendation).toBe("needs_more_samples");
    expect(run.summary.avgBaseLatencyMs).toBe(85);
    expect(run.summary.avgLoraLatencyMs).toBe(95);

    const rated1 = sandbox.ratePrompt(
      run.runId,
      run.items[0]!.promptId,
      "lora_better",
    );
    const rated2 = sandbox.ratePrompt(
      run.runId,
      run.items[1]!.promptId,
      "lora_better",
    );

    expect(rated1.summary.loraWins).toBe(1);
    expect(rated2.summary.loraWins).toBe(2);
    expect(rated2.summary.loraWinRate).toBe(1);
    expect(rated2.summary.recommendation).toBe("activate");
  });

  it("blocks prototype pollution, duplicate IDs, symlinks, and tampered registry weightsPaths", async () => {
    const rootDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const registryPath = path.join(rootDir, "registry.json");

    const registry = new LoraAdapterRegistry({
      registryPath,
      allowedRootDir: rootDir,
      maxAdapters: 2,
      logger: silentLogger(),
    });

    const baseProv = {
      datasetId: "ds-sec",
      format: "sft" as const,
      trainCount: 10,
      evalCount: 2,
      totalRedactions: 0,
      manifestSha256: "abc",
    };

    await expect(
      registry.registerAdapter({
        name: "Bad Model",
        backend: "mlx",
        baseModelId: "__proto__",
        weightsPath: path.join(rootDir, "adapters", "p1"),
        datasetProvenance: baseProv,
        finalTrainLoss: 0.5,
        totalSteps: 10,
      }),
    ).rejects.toThrow(/reserved property/i);

    const linkedWeights = path.join(rootDir, "adapters-link");
    await fs.symlink(outsideDir, linkedWeights);
    await expect(
      registry.registerAdapter({
        name: "Symlink Weights",
        backend: "mlx",
        baseModelId: "qwen3-8b",
        weightsPath: path.join(linkedWeights, "v1"),
        datasetProvenance: baseProv,
        finalTrainLoss: 0.5,
        totalSteps: 10,
      }),
    ).rejects.toThrow(/symbolic link/i);

    await registry.registerAdapter({
      id: "fixed-id",
      name: "First",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      weightsPath: path.join(rootDir, "adapters", "a1"),
      datasetProvenance: baseProv,
      finalTrainLoss: 0.5,
      totalSteps: 10,
    });
    await expect(
      registry.registerAdapter({
        id: "fixed-id",
        name: "Duplicate",
        backend: "mlx",
        baseModelId: "qwen3-8b",
        weightsPath: path.join(rootDir, "adapters", "a2"),
        datasetProvenance: baseProv,
        finalTrainLoss: 0.5,
        totalSteps: 10,
      }),
    ).rejects.toThrow(/already exists/i);

    // Tampered on-disk registry containing escaping weightsPath and __proto__ must be filtered safely.
    await fs.writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        adapters: [
          {
            id: "escaped",
            version: 1,
            name: "Escaped",
            backend: "mlx",
            baseModelId: "qwen3-8b",
            weightsPath: path.join(outsideDir, "pwn"),
            datasetProvenance: baseProv,
            finalTrainLoss: 0.4,
            totalSteps: 5,
            createdAt: "2026-12-01T00:00:00Z",
            status: "ready",
            active: false,
          },
        ],
        previousActiveByBaseModel: { __proto__: "polluted" },
      }),
      "utf8",
    );
    const reloaded = new LoraAdapterRegistry({
      registryPath,
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });
    expect(await reloaded.listAdapters()).toHaveLength(0);
  });

  it("evicts old sandbox runs and aborts sibling inference call on partial failure", async () => {
    const rootDir = await makeTempDir();
    const registry = new LoraAdapterRegistry({
      registryPath: path.join(rootDir, "registry.json"),
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });
    const adapter = await registry.registerAdapter({
      name: "Tone",
      backend: "mlx",
      baseModelId: "qwen3-8b",
      weightsPath: path.join(rootDir, "adapters", "tone"),
      datasetProvenance: {
        datasetId: "ds",
        format: "sft",
        trainCount: 5,
        evalCount: 1,
        totalRedactions: 0,
        manifestSha256: "h",
      },
      finalTrainLoss: 0.7,
      totalSteps: 10,
    });

    let loraAborted = false;
    const failingSandbox = new BaseVsLoraSandbox({
      adapterRegistry: registry,
      maxStoredRuns: 2,
      logger: silentLogger(),
      modelCaller: async (req, signal) => {
        if (!req.adapterWeightsPath) {
          throw new Error("Base model crashed");
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              loraAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });
    await expect(
      failingSandbox.runComparison({
        adapterId: adapter.id,
        prompts: ["hello"],
      }),
    ).rejects.toThrow(/Base model crashed/i);
    expect(loraAborted).toBe(true);

    // Verify maxStoredRuns eviction cap.
    const okSandbox = new BaseVsLoraSandbox({
      adapterRegistry: registry,
      maxStoredRuns: 2,
      logger: silentLogger(),
      modelCaller: async () => ({ content: "ok", latencyMs: 10 }),
    });
    const r1 = await okSandbox.runComparison({
      adapterId: adapter.id,
      prompts: ["p1"],
      maxTokens: Number.NaN,
    });
    const r2 = await okSandbox.runComparison({
      adapterId: adapter.id,
      prompts: ["p2"],
    });
    const r3 = await okSandbox.runComparison({
      adapterId: adapter.id,
      prompts: ["p3"],
    });
    expect(okSandbox.getRun(r1.runId)).toBeNull();
    expect(okSandbox.getRun(r2.runId)).not.toBeNull();
    expect(okSandbox.getRun(r3.runId)).not.toBeNull();
  });

  it("persists adapterPath and baseModelPath, matches wireID/servedID on active lookup, and blocks symlink escape on activation", async () => {
    const rootDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const baseModelDir = path.join(outsideDir, "Qwen3-8B-4bit");
    await fs.mkdir(baseModelDir, { recursive: true });
    const adapterDir = path.join(rootDir, "adapters", "personal-v1");
    await fs.mkdir(adapterDir, { recursive: true });

    const registryPath = path.join(rootDir, "registry.json");
    const registry = new LoraAdapterRegistry({
      registryPath,
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });
    const registered = await registry.registerAdapter({
      name: "Served ID Adapter",
      backend: "mlx",
      baseModelId: "mlx-community/Qwen3-8B-4bit",
      baseModelPath: baseModelDir,
      weightsPath: adapterDir,
      datasetProvenance: {
        datasetId: "ds-wire",
        format: "sft",
        trainCount: 10,
        evalCount: 2,
        totalRedactions: 0,
        manifestSha256: "hash-wire",
      },
      finalTrainLoss: 0.65,
      totalSteps: 40,
    });

    const activated = await registry.activateAdapter(registered.id);
    expect(activated.adapterPath).toBe(adapterDir);
    expect(activated.baseModelPath).toBe(baseModelDir);

    // Reload from disk and verify wireID lookup finds servedID active adapter.
    const reloaded = new LoraAdapterRegistry({
      registryPath,
      allowedRootDir: rootDir,
      logger: silentLogger(),
    });
    const activeByWire = await reloaded.getActiveAdapter(
      "mlx-community--Qwen3-8B-4bit",
    );
    expect(activeByWire?.id).toBe(registered.id);
    expect(activeByWire?.adapterPath).toBe(adapterDir);
    expect(activeByWire?.baseModelPath).toBe(baseModelDir);
    expect(await reloaded.listActiveAdapters()).toHaveLength(1);

    // Swap another adapter's directory to an escaping symlink and verify activateAdapter rejects it.
    const secondDir = path.join(rootDir, "adapters", "personal-v2");
    await fs.mkdir(secondDir, { recursive: true });
    const second = await reloaded.registerAdapter({
      name: "Tampered Adapter",
      backend: "mlx",
      baseModelId: "mlx-community/Qwen3-8B-4bit",
      weightsPath: secondDir,
      datasetProvenance: {
        datasetId: "ds-wire-2",
        format: "sft",
        trainCount: 10,
        evalCount: 2,
        totalRedactions: 0,
        manifestSha256: "hash-wire-2",
      },
      finalTrainLoss: 0.6,
      totalSteps: 40,
    });
    await fs.rm(secondDir, { recursive: true, force: true });
    await fs.symlink(outsideDir, secondDir);
    await expect(reloaded.activateAdapter(second.id)).rejects.toThrow(
      /symbolic link/i,
    );
  });
});
