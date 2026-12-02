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
});
