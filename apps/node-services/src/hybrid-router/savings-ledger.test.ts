import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createJsonLogger } from "@linger/service-kit/node";

import { quarantineCorruptLedgerFile } from "./hardening-lingerx.js";
import {
  CLOUD_PRICING_CATALOG_VERSION,
  computeTokenCostUsd,
  createSavingsLedger,
  DEFAULT_CLOUD_PRICING_TABLE,
  normalizeCloudPricingModelId,
  resolveCloudPricingRate,
} from "./index.js";

const fsPromiseHooks = vi.hoisted(() => ({
  beforeRead: undefined as ((targetPath: string) => void) | undefined,
  beforeWriteOrOpen: undefined as ((targetPath: string) => void) | undefined,
  beforeRename: undefined as
    | ((oldPath: string, newPath: string) => void)
    | undefined,
  reset(): void {
    this.beforeRead = undefined;
    this.beforeWriteOrOpen = undefined;
    this.beforeRename = undefined;
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: new Proxy(actual.readFile, {
      apply(target, thisArg, argArray) {
        fsPromiseHooks.beforeRead?.(String(argArray[0]));
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    open: new Proxy(actual.open, {
      apply(target, thisArg, argArray) {
        const targetPath = String(argArray[0]);
        fsPromiseHooks.beforeRead?.(targetPath);
        fsPromiseHooks.beforeWriteOrOpen?.(targetPath);
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    writeFile: new Proxy(actual.writeFile, {
      apply(target, thisArg, argArray) {
        fsPromiseHooks.beforeWriteOrOpen?.(String(argArray[0]));
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    rename: new Proxy(actual.rename, {
      apply(target, thisArg, argArray) {
        fsPromiseHooks.beforeRename?.(String(argArray[0]), String(argArray[1]));
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
  };
});

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-savings-ledger-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  fsPromiseHooks.reset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("SavingsLedger", () => {
  it("computes equivalent cloud USD costs accurately including cached input rates", () => {
    const sonnet = DEFAULT_CLOUD_PRICING_TABLE["claude-sonnet-4-5"]!;
    // 1M uncached input ($3) + 1M cached input ($0.30) + 1M output ($15) = $18.30
    const usd = computeTokenCostUsd(
      {
        inputTokens: 2_000_000,
        cachedInputTokens: 1_000_000,
        outputTokens: 1_000_000,
      },
      sonnet,
    );
    expect(usd).toBe(18.3);
  });

  it("exposes a versioned expanded cloud pricing catalog with normalization, cache-write rates, and safe fallback", () => {
    expect(CLOUD_PRICING_CATALOG_VERSION).toBe("2026-12-v1");
    expect(
      normalizeCloudPricingModelId("anthropic/claude-sonnet-4-6-20260501"),
    ).toBe("claude-sonnet-4-6");
    expect(normalizeCloudPricingModelId("models/gemini-2.5-pro:latest")).toBe(
      "gemini-2.5-pro",
    );
    expect(normalizeCloudPricingModelId("openai:gpt-5:thinking")).toBe("gpt-5");

    const sonnet = resolveCloudPricingRate(
      "anthropic/claude-sonnet-4-6-20260501",
    );
    expect(sonnet.matched).toBe(true);
    expect(sonnet.catalogVersion).toBe("2026-12-v1");
    expect(sonnet.rate.modelId).toBe("claude-sonnet-4-6");
    expect(sonnet.rate.cacheWriteUsdPerMillion).toBe(3.75);
    // 1M uncached ($3) + 1M cached ($0.30) + 1M cache-write ($3.75) + 1M output ($15) = $22.05
    expect(
      computeTokenCostUsd(
        {
          inputTokens: 3_000_000,
          cachedInputTokens: 1_000_000,
          cacheWriteTokens: 1_000_000,
          outputTokens: 1_000_000,
        },
        sonnet.rate,
      ),
    ).toBe(22.05);

    expect(resolveCloudPricingRate("claude-opus-4-6").matched).toBe(true);
    expect(resolveCloudPricingRate("claude-haiku-4-5").matched).toBe(true);
    expect(resolveCloudPricingRate("gpt-5.4-codex").matched).toBe(true);
    expect(resolveCloudPricingRate("gpt-4.1-mini-2026-04-01").matched).toBe(
      true,
    );
    expect(resolveCloudPricingRate("o3-high").matched).toBe(true);
    expect(resolveCloudPricingRate("o4-mini-2026").matched).toBe(true);
    expect(resolveCloudPricingRate("gemini-2.5-flash").matched).toBe(true);
    expect(resolveCloudPricingRate("gemini-3-pro").matched).toBe(true);
    expect(resolveCloudPricingRate("gemini-4-pro").matched).toBe(true);
    expect(resolveCloudPricingRate("deepseek-chat").matched).toBe(true);
    expect(resolveCloudPricingRate("deepseek-reasoner").matched).toBe(true);
    expect(resolveCloudPricingRate("deepseek-v3.2").matched).toBe(true);
    expect(resolveCloudPricingRate("deepseek-r1-0528").matched).toBe(true);
    expect(resolveCloudPricingRate("qwen3-coder-plus").matched).toBe(true);
    expect(resolveCloudPricingRate("qwen4-max").matched).toBe(true);
    expect(resolveCloudPricingRate("qwen-max").matched).toBe(true);
    expect(resolveCloudPricingRate("qwen-plus").matched).toBe(true);

    const unknown = resolveCloudPricingRate("mystery-cloud-model-99");
    expect(unknown.matched).toBe(false);
    expect(unknown.rate.modelId).toBe("claude-sonnet-4-5");
  });

  it("persists atomically, survives reloads, and computes cockpit metrics accurately", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "nested", "savings-ledger.json");
    const fixedNow = Date.UTC(2026, 11, 2, 10, 0, 0); // 2026-12

    const ledger = createSavingsLedger({
      stateFilePath,
      defaultReferenceModelId: "claude-sonnet-4-5",
      now: () => fixedNow,
      logger: createJsonLogger({ service: "test", level: "off" }),
    });

    // Record concurrent local and cloud calls to test atomic persistence serialization.
    await Promise.all([
      ledger.record({
        taskKind: "background_memory",
        executedOn: "local",
        inputTokens: 1_000_000,
        outputTokens: 200_000,
      }),
      ledger.record({
        taskKind: "wiki_refresh",
        executedOn: "local",
        inputTokens: 500_000,
        outputTokens: 100_000,
      }),
      ledger.record({
        taskKind: "deep_coding",
        executedOn: "cloud",
        inputTokens: 200_000,
        outputTokens: 100_000,
        escalatedFromLocal: true,
      }),
    ]);

    const snapshot = ledger.getSnapshot();
    expect(snapshot.monthKey).toBe("2026-12");
    expect(snapshot.referenceModelId).toBe("claude-sonnet-4-5");
    // background_memory: $3 + $3 = $6.00; wiki_refresh: $1.50 + $1.50 = $3.00 => $9.00 saved
    expect(snapshot.month_saved_usd).toBe(9);
    // local tokens: 1.2M + 0.6M = 1.8M; cloud tokens: 0.3M => total 2.1M => 85.7%
    expect(snapshot.total_saved_tokens).toBe(1_800_000);
    expect(snapshot.local_offload_ratio_pct).toBe(85.7);
    // cloud spent: 0.2M*$3 + 0.1M*$15 = $0.60 + $1.50 = $2.10
    expect(snapshot.month_cloud_spent_usd).toBe(2.1);
    expect(snapshot.total_local_calls).toBe(2);
    expect(snapshot.total_cloud_calls).toBe(1);
    expect(snapshot.total_escalated_calls).toBe(1);

    const memoryRow = snapshot.per_task.find(
      (row) => row.taskKind === "background_memory",
    );
    expect(memoryRow?.savedUsd).toBe(6);
    expect(memoryRow?.localCalls).toBe(1);

    // Reload into a fresh ledger instance and verify persisted JSON integrity.
    const rawJson = await readFile(stateFilePath, "utf8");
    expect(() => JSON.parse(rawJson) as unknown).not.toThrow();

    const reloaded = createSavingsLedger({
      stateFilePath,
      now: () => fixedNow,
      logger: createJsonLogger({ service: "test", level: "off" }),
    });
    await reloaded.load();
    const reloadedSnap = reloaded.getSnapshot();
    expect(reloadedSnap.month_saved_usd).toBe(9);
    expect(reloadedSnap.total_saved_tokens).toBe(1_800_000);
    expect(reloadedSnap.local_offload_ratio_pct).toBe(85.7);
  });

  it("isolates monthly buckets and recovers cleanly from corrupted state files", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "corrupt.json");
    await writeFile(stateFilePath, "{broken-json", "utf8");

    const warnings: string[] = [];
    const ledger = createSavingsLedger({
      stateFilePath,
      now: () => Date.UTC(2026, 10, 15), // 2026-11
      logger: createJsonLogger({
        service: "test",
        level: "warn",
        write: (line) => warnings.push(line),
      }),
    });

    await ledger.load();
    expect(
      warnings.some((line) => line.includes("savings_ledger.load_failed")),
    ).toBe(true);

    await ledger.record({
      taskKind: "title_generation",
      executedOn: "local",
      inputTokens: 100_000,
      outputTokens: 50_000,
      timestamp: Date.UTC(2026, 10, 15),
    });
    await ledger.record({
      taskKind: "title_generation",
      executedOn: "local",
      inputTokens: 200_000,
      outputTokens: 100_000,
      timestamp: Date.UTC(2026, 11, 2),
    });

    expect(ledger.getSnapshot("2026-11").total_saved_tokens).toBe(150_000);
    expect(ledger.getSnapshot("2026-12").total_saved_tokens).toBe(300_000);

    await ledger.setDefaultReferenceModel("claude-opus-4-1");
    expect(ledger.getSnapshot("2026-12").referenceModelId).toBe(
      "claude-opus-4-1",
    );
  });

  it("enforces month/pricing caps, rejects NaN/prototype inputs, and blocks symlink state files", async () => {
    const dir = await makeTempDir();
    const outsideDir = await makeTempDir();

    // computeTokenCostUsd safely handles NaN and Infinity.
    const sonnet = DEFAULT_CLOUD_PRICING_TABLE["claude-sonnet-4-5"]!;
    expect(
      computeTokenCostUsd(
        {
          inputTokens: Number.NaN,
          outputTokens: Number.POSITIVE_INFINITY,
        },
        sonnet,
      ),
    ).toBe(0);

    const ledger = createSavingsLedger({
      maxRetainedMonths: 2,
      maxPricingModels: 5,
      logger: createJsonLogger({ service: "test", level: "off" }),
    });

    await expect(
      ledger.record({
        taskKind: "__proto__" as unknown as "background_memory",
        executedOn: "local",
        inputTokens: 100,
        outputTokens: 50,
      }),
    ).rejects.toThrow(/Unsupported taskKind/i);

    await expect(
      ledger.record({
        taskKind: "background_memory",
        executedOn: "local",
        inputTokens: Number.NaN,
        outputTokens: 50,
      }),
    ).rejects.toThrow(/finite numbers/i);

    expect(() =>
      ledger.setPricingRate({
        modelId: "__proto__",
        displayName: "Bad",
        inputUsdPerMillion: 1,
        outputUsdPerMillion: 2,
      }),
    ).toThrow(/Invalid modelId/i);

    // Record 3 distinct months -> oldest (2026-01) is evicted under maxRetainedMonths=2.
    await ledger.record({
      taskKind: "background_memory",
      executedOn: "local",
      inputTokens: 100,
      outputTokens: 10,
      timestamp: Date.UTC(2026, 0, 15),
    });
    await ledger.record({
      taskKind: "background_memory",
      executedOn: "local",
      inputTokens: 200,
      outputTokens: 20,
      timestamp: Date.UTC(2026, 1, 15),
    });
    await ledger.record({
      taskKind: "background_memory",
      executedOn: "local",
      inputTokens: 300,
      outputTokens: 30,
      timestamp: Date.UTC(2026, 2, 15),
    });
    expect(ledger.getSnapshot("2026-01").total_saved_tokens).toBe(0);
    expect(ledger.getSnapshot("2026-02").total_saved_tokens).toBe(220);
    expect(ledger.getSnapshot("2026-03").total_saved_tokens).toBe(330);

    // Symlink stateFilePath must be refused on persist.
    const symlinkPath = path.join(dir, "ledger-link.json");
    await symlink(path.join(outsideDir, "victim.json"), symlinkPath);
    const symlinkLedger = createSavingsLedger({
      stateFilePath: symlinkPath,
      logger: createJsonLogger({ service: "test", level: "off" }),
    });
    await expect(
      symlinkLedger.record({
        taskKind: "background_memory",
        executedOn: "local",
        inputTokens: 10,
        outputTokens: 5,
      }),
    ).rejects.toThrow(/symlink/i);
  });

  it("serializes concurrent load() with setDefaultReferenceModel(), record(), and resetMonth()", async () => {
    const dir = await makeTempDir();
    const stateFilePath = path.join(dir, "concurrent-savings-ledger.json");
    const monthTs = Date.UTC(2026, 0, 15, 0, 0, 0); // 2026-01
    const silentLogger = () =>
      createJsonLogger({ service: "test", level: "off" });
    const reloadFromDisk = async () => {
      const reloaded = createSavingsLedger({
        stateFilePath,
        now: () => monthTs,
        logger: silentLogger(),
      });
      await reloaded.load();
      return reloaded;
    };

    const ledger = createSavingsLedger({
      stateFilePath,
      defaultReferenceModelId: "claude-sonnet-4-5",
      now: () => monthTs,
      logger: silentLogger(),
    });

    // Seed initial state on disk.
    await ledger.record({
      taskKind: "interactive_chat",
      executedOn: "local",
      inputTokens: 100,
      outputTokens: 100,
      timestamp: monthTs,
    });

    // 1. Concurrent setDefaultReferenceModel() + load() in both invocation orders.
    for (const targetModel of [
      "gpt-5",
      "claude-sonnet-4-5",
      "gpt-5",
      "claude-opus-4-5",
    ]) {
      await Promise.all([
        ledger.setDefaultReferenceModel(targetModel),
        ledger.load(),
      ]);
      const diskAfterMutationFirst = await reloadFromDisk();
      expect(ledger.getSnapshot("2026-01").referenceModelId).toBe(targetModel);
      expect(
        diskAfterMutationFirst.getSnapshot("2026-01").referenceModelId,
      ).toBe(targetModel);

      const nextModel = targetModel === "gpt-5" ? "claude-sonnet-4-5" : "gpt-5";
      await Promise.all([
        ledger.load(),
        ledger.setDefaultReferenceModel(nextModel),
      ]);
      const diskAfterLoadFirst = await reloadFromDisk();
      expect(ledger.getSnapshot("2026-01").referenceModelId).toBe(nextModel);
      expect(diskAfterLoadFirst.getSnapshot("2026-01").referenceModelId).toBe(
        nextModel,
      );
    }

    // Fresh ledger loading non-default disk model followed concurrently by setting default model.
    const freshRefLedger = createSavingsLedger({
      stateFilePath,
      defaultReferenceModelId: "claude-sonnet-4-5",
      now: () => monthTs,
      logger: silentLogger(),
    });
    await Promise.all([
      freshRefLedger.load(),
      freshRefLedger.setDefaultReferenceModel("claude-sonnet-4-5"),
    ]);
    const diskAfterFreshRef = await reloadFromDisk();
    expect(freshRefLedger.getSnapshot("2026-01").referenceModelId).toBe(
      "claude-sonnet-4-5",
    );
    expect(diskAfterFreshRef.getSnapshot("2026-01").referenceModelId).toBe(
      "claude-sonnet-4-5",
    );

    // 2. Concurrent record() + load() in both invocation orders.
    await ledger.load();
    let expectedCalls = 1;
    let expectedTokens = 200;
    for (let i = 0; i < 4; i += 1) {
      const [snapA] = await Promise.all([
        ledger.record({
          taskKind: "interactive_chat",
          executedOn: "local",
          inputTokens: 100,
          outputTokens: 100,
          timestamp: monthTs,
        }),
        ledger.load(),
      ]);
      expectedCalls += 1;
      expectedTokens += 200;
      expect(snapA.total_local_calls).toBe(expectedCalls);
      expect(ledger.getSnapshot("2026-01").total_local_calls).toBe(
        expectedCalls,
      );
      expect(ledger.getSnapshot("2026-01").total_saved_tokens).toBe(
        expectedTokens,
      );
      const diskA = await reloadFromDisk();
      expect(diskA.getSnapshot("2026-01").total_local_calls).toBe(
        expectedCalls,
      );
      expect(diskA.getSnapshot("2026-01").total_saved_tokens).toBe(
        expectedTokens,
      );

      const [, snapB] = await Promise.all([
        ledger.load(),
        ledger.record({
          taskKind: "interactive_chat",
          executedOn: "local",
          inputTokens: 100,
          outputTokens: 100,
          timestamp: monthTs,
        }),
      ]);
      expectedCalls += 1;
      expectedTokens += 200;
      expect(snapB.total_local_calls).toBe(expectedCalls);
      expect(ledger.getSnapshot("2026-01").total_local_calls).toBe(
        expectedCalls,
      );
      expect(ledger.getSnapshot("2026-01").total_saved_tokens).toBe(
        expectedTokens,
      );
      const diskB = await reloadFromDisk();
      expect(diskB.getSnapshot("2026-01").total_local_calls).toBe(
        expectedCalls,
      );
      expect(diskB.getSnapshot("2026-01").total_saved_tokens).toBe(
        expectedTokens,
      );
    }

    // Fresh ledger running load() concurrently with record() preserves disk history.
    const freshRecordLedger = createSavingsLedger({
      stateFilePath,
      now: () => monthTs,
      logger: silentLogger(),
    });
    const [, freshSnap] = await Promise.all([
      freshRecordLedger.load(),
      freshRecordLedger.record({
        taskKind: "interactive_chat",
        executedOn: "local",
        inputTokens: 100,
        outputTokens: 100,
        timestamp: monthTs,
      }),
    ]);
    expectedCalls += 1;
    expectedTokens += 200;
    expect(freshSnap.total_local_calls).toBe(expectedCalls);
    expect(freshRecordLedger.getSnapshot("2026-01").total_saved_tokens).toBe(
      expectedTokens,
    );
    const diskAfterFreshRecord = await reloadFromDisk();
    expect(diskAfterFreshRecord.getSnapshot("2026-01").total_local_calls).toBe(
      expectedCalls,
    );
    expect(diskAfterFreshRecord.getSnapshot("2026-01").total_saved_tokens).toBe(
      expectedTokens,
    );

    // 3. Concurrent resetMonth() + load() in both invocation orders.
    await ledger.load();
    await Promise.all([ledger.resetMonth("2026-01"), ledger.load()]);
    expect(ledger.getSnapshot("2026-01").total_local_calls).toBe(0);
    expect(ledger.getSnapshot("2026-01").total_saved_tokens).toBe(0);
    const diskAfterResetFirst = await reloadFromDisk();
    expect(diskAfterResetFirst.getSnapshot("2026-01").total_local_calls).toBe(
      0,
    );

    await ledger.record({
      taskKind: "interactive_chat",
      executedOn: "local",
      inputTokens: 150,
      outputTokens: 50,
      timestamp: monthTs,
    });
    await Promise.all([ledger.load(), ledger.resetMonth("2026-01")]);
    expect(ledger.getSnapshot("2026-01").total_local_calls).toBe(0);
    expect(ledger.getSnapshot("2026-01").total_saved_tokens).toBe(0);
    const diskAfterLoadThenReset = await reloadFromDisk();
    expect(
      diskAfterLoadThenReset.getSnapshot("2026-01").total_local_calls,
    ).toBe(0);
  });

  describe.skipIf(process.platform === "win32")(
    "POSIX file confinement for load, persist, and quarantine",
    () => {
      function unblockFifoBestEffort(fifoPath: string): void {
        try {
          const fd = fs.openSync(
            fifoPath,
            fs.constants.O_WRONLY | (fs.constants.O_NONBLOCK ?? 0),
          );
          fs.closeSync(fd);
        } catch {
          // Ignore when no reader is blocked on the FIFO.
        }
      }

      async function withTimeout<T>(
        promise: Promise<T>,
        timeoutMs: number,
        description: string,
      ): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                reject(
                  new Error(
                    `Timed out after ${String(timeoutMs)}ms: ${description}`,
                  ),
                );
              }, timeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      it("rejects hard-linked, symlinked, ancestor-symlinked, and oversized ledger files on load and quarantine", async () => {
        const dir = await makeTempDir();
        const outsideDir = await makeTempDir();
        const monthTs = Date.UTC(2026, 11, 10, 0, 0, 0);
        const validPayload = JSON.stringify({
          version: 1,
          defaultReferenceModelId: "claude-sonnet-4-5",
          months: {
            "2026-12": {
              updatedAt: new Date(monthTs).toISOString(),
              tasks: {
                interactive_chat: {
                  localCalls: 7,
                  cloudCalls: 0,
                  escalatedCalls: 0,
                  localInputTokens: 700,
                  localOutputTokens: 300,
                  cloudInputTokens: 0,
                  cloudOutputTokens: 0,
                  savedUsd: 1.5,
                  cloudSpentUsd: 0,
                },
              },
            },
          },
        });

        // 1. Static hard-link (nlink=2) must be rejected on load(), record(), and quarantine().
        const hardlinkSource = path.join(dir, "hardlink-source.json");
        const hardlinkTarget = path.join(dir, "hardlinked-ledger.json");
        await writeFile(hardlinkSource, validPayload, "utf8");
        await link(hardlinkSource, hardlinkTarget);

        const warnings: string[] = [];
        const hardlinkLedger = createSavingsLedger({
          stateFilePath: hardlinkTarget,
          now: () => monthTs,
          logger: createJsonLogger({
            service: "test",
            level: "warn",
            write: (line) => warnings.push(line),
          }),
        });
        await hardlinkLedger.load();
        expect(hardlinkLedger.getSnapshot("2026-12").total_saved_tokens).toBe(
          0,
        );
        expect(
          warnings.some((line) => line.includes("savings_ledger.load_failed")),
        ).toBe(true);
        await expect(
          hardlinkLedger.record({
            taskKind: "interactive_chat",
            executedOn: "local",
            inputTokens: 50,
            outputTokens: 50,
            timestamp: monthTs,
          }),
        ).rejects.toThrow(/hard-?link/i);
        expect(
          await quarantineCorruptLedgerFile(hardlinkTarget, monthTs),
        ).toBeUndefined();
        expect(fs.existsSync(hardlinkTarget)).toBe(true);

        // 2. Leaf symlink and ancestor symlink must be rejected on load().
        const outsideLedger = path.join(outsideDir, "outside-ledger.json");
        await writeFile(outsideLedger, validPayload, "utf8");
        const leafLink = path.join(dir, "leaf-link.json");
        await symlink(outsideLedger, leafLink);
        const leafLedger = createSavingsLedger({
          stateFilePath: leafLink,
          now: () => monthTs,
          logger: createJsonLogger({ service: "test", level: "off" }),
        });
        await leafLedger.load();
        expect(leafLedger.getSnapshot("2026-12").total_saved_tokens).toBe(0);

        const ancestorLink = path.join(dir, "ancestor-link");
        await symlink(outsideDir, ancestorLink);
        const ancestorLedger = createSavingsLedger({
          stateFilePath: path.join(ancestorLink, "outside-ledger.json"),
          now: () => monthTs,
          logger: createJsonLogger({ service: "test", level: "off" }),
        });
        await ancestorLedger.load();
        expect(ancestorLedger.getSnapshot("2026-12").total_saved_tokens).toBe(
          0,
        );

        // 3. File exceeding MAX_LEDGER_FILE_BYTES (4 MiB) is rejected and quarantined.
        const oversizedPath = path.join(dir, "oversized-ledger.json");
        await writeFile(oversizedPath, "x".repeat(4 * 1024 * 1024 + 64));
        const oversizeWarnings: string[] = [];
        const oversizedLedger = createSavingsLedger({
          stateFilePath: oversizedPath,
          now: () => monthTs,
          logger: createJsonLogger({
            service: "test",
            level: "warn",
            write: (line) => oversizeWarnings.push(line),
          }),
        });
        await oversizedLedger.load();
        expect(
          oversizeWarnings.some((line) =>
            line.includes("savings_ledger.oversized_state_reset"),
          ),
        ).toBe(true);
        expect(oversizedLedger.getSnapshot("2026-12").total_saved_tokens).toBe(
          0,
        );

        // 4. Benign single-link regular ledger JSON still loads cleanly.
        const benignPath = path.join(dir, "benign-ledger.json");
        await writeFile(benignPath, validPayload, "utf8");
        const benignLedger = createSavingsLedger({
          stateFilePath: benignPath,
          now: () => monthTs,
          logger: createJsonLogger({ service: "test", level: "off" }),
        });
        await benignLedger.load();
        expect(benignLedger.getSnapshot("2026-12").total_saved_tokens).toBe(
          1_000,
        );
      });

      it("never hangs #persistQueue on direct or TOCTOU mkfifo during load() so subsequent record() completes promptly", async () => {
        const dir = await makeTempDir();
        const monthTs = Date.UTC(2026, 11, 10, 0, 0, 0);
        const stateFilePath = path.join(dir, "fifo-ledger.json");
        const fifoStaging = path.join(dir, "trap.fifo");

        // 1. Direct mkfifo at stateFilePath.
        execFileSync("mkfifo", [stateFilePath], { windowsHide: true });
        const ledger = createSavingsLedger({
          stateFilePath,
          now: () => monthTs,
          logger: createJsonLogger({ service: "test", level: "off" }),
        });
        try {
          await withTimeout(ledger.load(), 1_000, "direct mkfifo load()");

          // 2. TOCTOU regular-file -> mkfifo swap right before open/readFile.
          await rename(stateFilePath, fifoStaging);
          await writeFile(stateFilePath, '{"version":1,"months":{}}', "utf8");
          let swapped = false;
          fsPromiseHooks.beforeRead = (targetPath) => {
            if (!swapped && targetPath === stateFilePath) {
              swapped = true;
              fs.unlinkSync(stateFilePath);
              fs.renameSync(fifoStaging, stateFilePath);
            }
          };

          await withTimeout(ledger.load(), 1_000, "TOCTOU mkfifo load()");
          expect(swapped).toBe(true);
          fsPromiseHooks.reset();

          // Remove FIFO and verify #persistQueue is unwedged: record() persists cleanly.
          await unlink(stateFilePath);
          const snap = await withTimeout(
            ledger.record({
              taskKind: "interactive_chat",
              executedOn: "local",
              inputTokens: 400,
              outputTokens: 100,
              timestamp: monthTs,
            }),
            1_000,
            "subsequent record() after mkfifo load()",
          );
          expect(snap.total_saved_tokens).toBe(500);
        } finally {
          fsPromiseHooks.reset();
          unblockFifoBestEffort(stateFilePath);
          unblockFifoBestEffort(fifoStaging);
        }
      });

      it("rejects ancestor symlink and TOCTOU parent directory symlink swaps during persist without escaping outside state dir", async () => {
        const baseDir = await makeTempDir();
        const stateDir = path.join(baseDir, "state");
        const movedStateDir = path.join(baseDir, "state.moved");
        const outsideDir = path.join(baseDir, "outside");
        await mkdir(stateDir, { recursive: true });
        await mkdir(outsideDir, { recursive: true });

        const monthTs = Date.UTC(2026, 11, 10, 0, 0, 0);

        // 1. Static ancestor symlink -> rejected before open, 0 files created in outsideDir.
        const linkedParent = path.join(baseDir, "linked-state");
        await symlink(outsideDir, linkedParent);
        const escapedLedger = createSavingsLedger({
          stateFilePath: path.join(
            linkedParent,
            "nested",
            "savings-ledger.json",
          ),
          now: () => monthTs,
          logger: createJsonLogger({ service: "test", level: "off" }),
        });
        await expect(
          escapedLedger.record({
            taskKind: "interactive_chat",
            executedOn: "local",
            inputTokens: 100,
            outputTokens: 50,
            timestamp: monthTs,
          }),
        ).rejects.toThrow(/symlink/i);
        expect(await readdir(outsideDir)).toEqual([]);

        // 2. TOCTOU parent swap right before open(tmpPath): rejected BEFORE any
        // bytes are written and BEFORE rename; outsideDir never gets
        // savings-ledger.json and any kernel-created exclusive temp has 0 bytes.
        const stateFilePath = path.join(stateDir, "savings-ledger.json");
        const ledger = createSavingsLedger({
          stateFilePath,
          now: () => monthTs,
          logger: createJsonLogger({ service: "test", level: "off" }),
        });

        let swappedBeforeOpen = false;
        fsPromiseHooks.beforeWriteOrOpen = (targetPath) => {
          if (
            !swappedBeforeOpen &&
            (targetPath.startsWith(stateDir) ||
              targetPath.startsWith("/proc/self/fd/")) &&
            path.basename(targetPath).startsWith(".savings-ledger.json.") &&
            targetPath.endsWith(".tmp")
          ) {
            swappedBeforeOpen = true;
            fs.renameSync(stateDir, movedStateDir);
            fs.symlinkSync(outsideDir, stateDir);
          }
        };

        await expect(
          ledger.record({
            taskKind: "interactive_chat",
            executedOn: "local",
            inputTokens: 200,
            outputTokens: 50,
            timestamp: monthTs,
          }),
        ).rejects.toThrow(/symlink|parent|confined/i);
        expect(swappedBeforeOpen).toBe(true);
        fsPromiseHooks.reset();

        expect(
          fs.existsSync(path.join(outsideDir, "savings-ledger.json")),
        ).toBe(false);
        if (process.platform === "linux") {
          expect(await readdir(outsideDir)).toEqual([]);
        }
        for (const entry of await readdir(outsideDir)) {
          const entryStat = fs.lstatSync(path.join(outsideDir, entry));
          expect(entryStat.size).toBe(0);
          await unlink(path.join(outsideDir, entry));
        }

        // 3. Restore real stateDir -> benign persist succeeds cleanly with 0 files in outsideDir.
        await unlink(stateDir);
        await rename(movedStateDir, stateDir);

        const snap = await ledger.record({
          taskKind: "interactive_chat",
          executedOn: "local",
          inputTokens: 300,
          outputTokens: 100,
          timestamp: monthTs,
        });
        expect(snap.total_saved_tokens).toBe(400);
        expect(await readdir(outsideDir)).toEqual([]);
      });
    },
  );
});
