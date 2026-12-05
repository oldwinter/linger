import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it } from "vitest";

import { BlindBattleManager, computeEloUpdate } from "./blind-battle.js";
import type { LocalLlmCaller } from "./types.js";

const tempDirs: string[] = [];

async function makeTempLedgerPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-arena-battle-"));
  tempDirs.push(dir);
  return path.join(dir, "battle-ledger.json");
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

describe("BlindBattleManager", () => {
  it("dispatches concurrently, hides model IDs before vote, and reveals only after voting", async () => {
    const ledgerPath = await makeTempLedgerPath();
    let inFlight = 0;
    let peakInFlight = 0;

    const llmCaller: LocalLlmCaller = async (request) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return {
        modelId: request.modelId,
        content: `Answer crafted by ${request.modelId === "qwen3-8b" ? "alpha" : "beta"}`,
        latencyMs: request.modelId === "qwen3-8b" ? 120 : 180,
      };
    };

    // coinFlip = 1 swaps order so Slot A gets llama3.3-8b and Slot B gets qwen3-8b.
    const manager = new BlindBattleManager({
      llmCaller,
      ledgerPath,
      coinFlip: () => 1,
      logger: silentLogger(),
    });

    const pending = await manager.startBattle({
      prompt: "Write a binary search in TypeScript.",
      category: "coding",
      modelIds: ["qwen3-8b", "llama3.3-8b"],
    });

    expect(peakInFlight).toBe(2);
    expect(pending.status).toBe("awaiting_vote");
    expect(pending.slotA.label).toBe("Model A");
    expect(pending.slotB.label).toBe("Model B");

    // Blindness invariant: public JSON must never contain true model IDs pre-vote.
    const serializedPending = JSON.stringify(pending);
    expect(serializedPending).not.toContain("qwen3-8b");
    expect(serializedPending).not.toContain("llama3.3-8b");

    const fetchedPending = await manager.getPublicBattle(pending.battleId);
    expect(fetchedPending?.status).toBe("awaiting_vote");
    expect(JSON.stringify(fetchedPending)).not.toContain("qwen3-8b");

    // Submit vote for Slot B -> reveals qwen3-8b won against llama3.3-8b.
    const revealed = await manager.submitVote(pending.battleId, "b_better");
    expect(revealed.status).toBe("revealed");
    expect(revealed.slotA.modelId).toBe("llama3.3-8b");
    expect(revealed.slotB.modelId).toBe("qwen3-8b");
    expect(revealed.winnerModelId).toBe("qwen3-8b");
    expect(revealed.eloDeltas["qwen3-8b"]).toBeGreaterThan(0);
    expect(revealed.eloDeltas["llama3.3-8b"]).toBeLessThan(0);

    // Prevent double voting.
    await expect(
      manager.submitVote(pending.battleId, "a_better"),
    ).rejects.toThrow(/already been voted/i);
  });

  it("persists ledger across restarts, computes per-category Elo and H2H, and exports LoRA preference pairs", async () => {
    const ledgerPath = await makeTempLedgerPath();
    const llmCaller: LocalLlmCaller = async (request) => ({
      modelId: request.modelId,
      content: `Response (${request.modelId}) for ${request.messages.at(-1)?.content ?? ""}`,
      latencyMs: 50,
    });

    const manager = new BlindBattleManager({
      llmCaller,
      ledgerPath,
      coinFlip: () => 0,
      logger: silentLogger(),
    });

    // Coding battle 1: qwen wins (a_better)
    const b1 = await manager.startBattle({
      prompt: "Implement debounce",
      category: "coding",
      modelIds: ["qwen3-8b", "gemma3-12b"],
    });
    await manager.submitVote(b1.battleId, "a_better");

    // Coding battle 2: tie
    const b2 = await manager.startBattle({
      prompt: "Explain tail recursion",
      category: "coding",
      modelIds: ["qwen3-8b", "gemma3-12b"],
    });
    await manager.submitVote(b2.battleId, "tie");

    // Writing battle 3: gemma wins (b_better)
    const b3 = await manager.startBattle({
      prompt: "Draft a crisp release note",
      category: "writing",
      modelIds: ["qwen3-8b", "gemma3-12b"],
    });
    await manager.submitVote(b3.battleId, "b_better");

    // Reasoning battle 4: both_bad (must NOT affect Elo or appear in preference pairs)
    const b4 = await manager.startBattle({
      prompt: "Solve tricky logic riddle",
      category: "reasoning",
      modelIds: ["qwen3-8b", "gemma3-12b"],
    });
    await manager.submitVote(b4.battleId, "both_bad");

    // Reload fresh manager instance from disk ledger.
    const reloaded = new BlindBattleManager({
      llmCaller,
      ledgerPath,
      logger: silentLogger(),
    });

    const codingBoard = await reloaded.getScoreboard("coding");
    expect(codingBoard.totalBattles).toBe(2);
    expect(codingBoard.ratings[0]?.modelId).toBe("qwen3-8b");
    expect(codingBoard.ratings[0]?.wins).toBe(1);
    expect(codingBoard.ratings[0]?.ties).toBe(1);
    expect(codingBoard.ratings[0]?.winRate).toBe(1);
    expect(codingBoard.headToHead).toHaveLength(1);
    expect(codingBoard.headToHead[0]?.ties).toBe(1);

    const writingBoard = await reloaded.getScoreboard("writing");
    expect(writingBoard.ratings[0]?.modelId).toBe("gemma3-12b");
    expect(writingBoard.ratings[0]?.rating).toBeGreaterThan(1500);

    const reasoningBoard = await reloaded.getScoreboard("reasoning");
    expect(reasoningBoard.ratings.every((r) => r.rating === 1500)).toBe(true);
    expect(reasoningBoard.ratings.every((r) => r.bothBad === 1)).toBe(true);

    // Preference pairs include ONLY decisive battles (b1 and b3).
    const pairs = await reloaded.exportPreferencePairs();
    expect(pairs).toHaveLength(2);
    expect(pairs[0]).toMatchObject({
      prompt: "Implement debounce",
      chosenModelId: "qwen3-8b",
      rejectedModelId: "gemma3-12b",
      category: "coding",
    });
    expect(pairs[1]).toMatchObject({
      prompt: "Draft a crisp release note",
      chosenModelId: "gemma3-12b",
      rejectedModelId: "qwen3-8b",
      category: "writing",
    });

    const jsonl = await reloaded.exportPreferencePairsJsonl({
      category: "coding",
    });
    expect(jsonl.split("\n")).toHaveLength(1);
    expect(JSON.parse(jsonl)).toMatchObject({ chosenModelId: "qwen3-8b" });
  });

  it("computes symmetric Elo updates and leaves ratings unchanged on both_bad", () => {
    const win = computeEloUpdate({
      ratingA: 1500,
      ratingB: 1500,
      vote: "a_better",
      kFactor: 32,
    });
    expect(win.deltaA).toBe(16);
    expect(win.deltaB).toBe(-16);

    const bad = computeEloUpdate({
      ratingA: 1520,
      ratingB: 1480,
      vote: "both_bad",
    });
    expect(bad.nextRatingA).toBe(1520);
    expect(bad.nextRatingB).toBe(1480);
  });

  it("evicts pending/ledger entries at cap, aborts sibling LLM call on failure, and blocks prototype keys and symlinks", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "linger-arena-sec-"));
    tempDirs.push(dir);
    const outsideDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-arena-outside-"),
    );
    tempDirs.push(outsideDir);

    // Partial failure aborts sibling call immediately.
    let siblingAborted = false;
    const failingManager = new BlindBattleManager({
      coinFlip: () => 0,
      logger: silentLogger(),
      llmCaller: (request, signal) => {
        if (request.modelId === "m1") {
          return Promise.reject(new Error("slot A crashed"));
        }
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              siblingAborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });
    await expect(
      failingManager.startBattle({
        prompt: "Test prompt",
        category: "coding",
        modelIds: ["m1", "m2"],
      }),
    ).rejects.toThrow(/slot A crashed/i);
    expect(siblingAborted).toBe(true);

    // Bounded pending queue + bounded ledger + prototype-key rejection.
    let currentTimeMs = Date.UTC(2026, 11, 5, 0, 0, 0);
    const bounded = new BlindBattleManager({
      maxPendingBattles: 2,
      pendingBattleTtlMs: 60_000,
      maxLedgerEntries: 2,
      now: () => new Date(currentTimeMs),
      coinFlip: () => 0,
      logger: silentLogger(),
      llmCaller: async (req) => ({
        modelId: req.modelId,
        content: `out-${req.modelId}`,
        latencyMs: 10,
      }),
    });

    await expect(
      bounded.startBattle({
        prompt: "Proto model",
        category: "coding",
        modelIds: ["__proto__", "m2"],
      }),
    ).rejects.toThrow(/reserved property/i);

    const p1 = await bounded.startBattle({
      prompt: "p1",
      category: "coding",
      modelIds: ["m1", "m2"],
      maxTokens: Number.NaN,
    });
    const p2 = await bounded.startBattle({
      prompt: "p2",
      category: "coding",
      modelIds: ["m1", "m2"],
    });
    const p3 = await bounded.startBattle({
      prompt: "p3",
      category: "coding",
      modelIds: ["m1", "m2"],
    });
    // p1 was evicted by maxPendingBattles=2.
    expect(await bounded.getPublicBattle(p1.battleId)).toBeNull();
    expect(await bounded.getPublicBattle(p2.battleId)).not.toBeNull();

    // Advance past TTL -> p2 and p3 expire.
    currentTimeMs += 120_000;
    expect(await bounded.getPublicBattle(p2.battleId)).toBeNull();
    expect(await bounded.getPublicBattle(p3.battleId)).toBeNull();

    // Symlink ledgerPath is rejected.
    const symlinkLedger = path.join(dir, "linked-ledger.json");
    await fs.symlink(path.join(outsideDir, "victim.json"), symlinkLedger);
    const symlinkManager = new BlindBattleManager({
      ledgerPath: symlinkLedger,
      logger: silentLogger(),
      llmCaller: async (req) => ({
        modelId: req.modelId,
        content: "ok",
        latencyMs: 5,
      }),
    });
    await expect(symlinkManager.listLedgerEntries()).rejects.toThrow(
      /symbolic link/i,
    );
  });
});
