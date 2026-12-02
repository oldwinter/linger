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
});
