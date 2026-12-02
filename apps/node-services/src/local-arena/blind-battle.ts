import { randomInt, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import { throwIfAborted, type LocalLlmCaller } from "./types.js";

export type BattleCategory = "coding" | "writing" | "reasoning" | "general";

export type BattleVote = "a_better" | "b_better" | "tie" | "both_bad";

export interface BlindBattleSlotPublic {
  readonly label: "Model A" | "Model B";
  readonly content: string;
  readonly latencyMs: number;
}

export interface RevealedBattleSlot extends BlindBattleSlotPublic {
  readonly modelId: string;
}

export interface BlindBattlePendingView {
  readonly battleId: string;
  readonly status: "awaiting_vote";
  readonly prompt: string;
  readonly category: BattleCategory;
  readonly createdAt: string;
  readonly slotA: BlindBattleSlotPublic;
  readonly slotB: BlindBattleSlotPublic;
}

export interface BlindBattleRevealedView {
  readonly battleId: string;
  readonly status: "revealed";
  readonly prompt: string;
  readonly category: BattleCategory;
  readonly createdAt: string;
  readonly votedAt: string;
  readonly vote: BattleVote;
  readonly slotA: RevealedBattleSlot;
  readonly slotB: RevealedBattleSlot;
  readonly winnerModelId: string | null;
  readonly eloDeltas: Readonly<Record<string, number>>;
}

export type BlindBattlePublicView =
  | BlindBattlePendingView
  | BlindBattleRevealedView;

export interface BattleLedgerEntry {
  readonly battleId: string;
  readonly prompt: string;
  readonly category: BattleCategory;
  readonly slotAModelId: string;
  readonly slotBModelId: string;
  readonly slotAResponse: string;
  readonly slotBResponse: string;
  readonly slotALatencyMs: number;
  readonly slotBLatencyMs: number;
  readonly vote: BattleVote;
  readonly createdAt: string;
  readonly votedAt: string;
}

export interface ModelEloRating {
  readonly modelId: string;
  readonly rating: number;
  readonly battles: number;
  readonly wins: number;
  readonly losses: number;
  readonly ties: number;
  readonly bothBad: number;
  readonly winRate: number;
}

export interface HeadToHeadRecord {
  readonly modelA: string;
  readonly modelB: string;
  readonly modelAWins: number;
  readonly modelBWins: number;
  readonly ties: number;
  readonly bothBad: number;
  readonly totalBattles: number;
  readonly modelAWinRate: number;
}

export interface CategoryScoreboard {
  readonly category: BattleCategory | "overall";
  readonly totalBattles: number;
  readonly ratings: readonly ModelEloRating[];
  readonly headToHead: readonly HeadToHeadRecord[];
}

/**
 * Decisive winning preference pair exported directly for lora-forge DPO/SFT ingestion.
 */
export interface BattlePreferencePair {
  readonly battleId: string;
  readonly prompt: string;
  readonly chosen: string;
  readonly rejected: string;
  readonly category: BattleCategory;
  readonly chosenModelId: string;
  readonly rejectedModelId: string;
  readonly votedAt: string;
}

export interface StartBlindBattleInput {
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly category: BattleCategory;
  readonly modelIds: readonly [string, string];
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
}

export interface BlindBattleManagerOptions {
  readonly llmCaller: LocalLlmCaller;
  readonly ledgerPath?: string;
  readonly initialRating?: number;
  readonly kFactor?: number;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
  /** Returns 0 or 1 to decide whether modelIds[0] lands in Slot A or Slot B. */
  readonly coinFlip?: () => 0 | 1;
}

interface PendingBattleInternal {
  readonly battleId: string;
  readonly prompt: string;
  readonly category: BattleCategory;
  readonly createdAt: string;
  readonly slotAModelId: string;
  readonly slotBModelId: string;
  readonly slotAResponse: string;
  readonly slotBResponse: string;
  readonly slotALatencyMs: number;
  readonly slotBLatencyMs: number;
}

interface MutableModelStats {
  rating: number;
  battles: number;
  wins: number;
  losses: number;
  ties: number;
  bothBad: number;
}

interface MutablePairStats {
  readonly modelA: string;
  readonly modelB: string;
  modelAWins: number;
  modelBWins: number;
  ties: number;
  bothBad: number;
}

interface PersistedLedgerDocument {
  readonly version: 1;
  readonly entries: readonly BattleLedgerEntry[];
}

const DEFAULT_INITIAL_RATING = 1500;
const DEFAULT_K_FACTOR = 32;
const DEFAULT_BATTLE_MAX_TOKENS = 768;

const VALID_CATEGORIES = new Set<BattleCategory>([
  "coding",
  "writing",
  "reasoning",
  "general",
]);

const VALID_VOTES = new Set<BattleVote>([
  "a_better",
  "b_better",
  "tie",
  "both_bad",
]);

function isBattleCategory(value: unknown): value is BattleCategory {
  return (
    typeof value === "string" && VALID_CATEGORIES.has(value as BattleCategory)
  );
}

function isBattleVote(value: unknown): value is BattleVote {
  return typeof value === "string" && VALID_VOTES.has(value as BattleVote);
}

function defaultCoinFlip(): 0 | 1 {
  return randomInt(0, 2) === 0 ? 0 : 1;
}

/** Computes Elo expected score and updated ratings for a single match. */
export function computeEloUpdate(params: {
  readonly ratingA: number;
  readonly ratingB: number;
  readonly vote: BattleVote;
  readonly kFactor?: number;
}): {
  readonly nextRatingA: number;
  readonly nextRatingB: number;
  readonly deltaA: number;
  readonly deltaB: number;
} {
  const k = params.kFactor ?? DEFAULT_K_FACTOR;
  if (params.vote === "both_bad") {
    return {
      nextRatingA: params.ratingA,
      nextRatingB: params.ratingB,
      deltaA: 0,
      deltaB: 0,
    };
  }
  const expectedA = 1 / (1 + 10 ** ((params.ratingB - params.ratingA) / 400));
  const expectedB = 1 - expectedA;
  const scoreA =
    params.vote === "a_better" ? 1 : params.vote === "b_better" ? 0 : 0.5;
  const scoreB = 1 - scoreA;
  const deltaA = Math.round(k * (scoreA - expectedA));
  const deltaB = Math.round(k * (scoreB - expectedB));
  return {
    nextRatingA: params.ratingA + deltaA,
    nextRatingB: params.ratingB + deltaB,
    deltaA,
    deltaB,
  };
}

/** Recomputes Elo leaderboard and head-to-head stats from a battle ledger. */
export function computeCategoryScoreboard(params: {
  readonly entries: readonly BattleLedgerEntry[];
  readonly category: BattleCategory | "overall";
  readonly initialRating?: number;
  readonly kFactor?: number;
}): CategoryScoreboard {
  const initialRating = params.initialRating ?? DEFAULT_INITIAL_RATING;
  const kFactor = params.kFactor ?? DEFAULT_K_FACTOR;
  const filtered =
    params.category === "overall"
      ? params.entries
      : params.entries.filter((entry) => entry.category === params.category);

  const statsByModel = new Map<string, MutableModelStats>();
  const h2hByKey = new Map<string, MutablePairStats>();

  const getOrCreateModel = (modelId: string): MutableModelStats => {
    const existing = statsByModel.get(modelId);
    if (existing) return existing;
    const created: MutableModelStats = {
      rating: initialRating,
      battles: 0,
      wins: 0,
      losses: 0,
      ties: 0,
      bothBad: 0,
    };
    statsByModel.set(modelId, created);
    return created;
  };

  for (const entry of filtered) {
    const statsA = getOrCreateModel(entry.slotAModelId);
    const statsB = getOrCreateModel(entry.slotBModelId);

    const elo = computeEloUpdate({
      ratingA: statsA.rating,
      ratingB: statsB.rating,
      vote: entry.vote,
      kFactor,
    });
    statsA.rating = elo.nextRatingA;
    statsB.rating = elo.nextRatingB;
    statsA.battles += 1;
    statsB.battles += 1;

    const [firstId, secondId] =
      entry.slotAModelId <= entry.slotBModelId
        ? [entry.slotAModelId, entry.slotBModelId]
        : [entry.slotBModelId, entry.slotAModelId];
    const pairKey = `${firstId}\u0000${secondId}`;
    let pair = h2hByKey.get(pairKey);
    if (!pair) {
      pair = {
        modelA: firstId,
        modelB: secondId,
        modelAWins: 0,
        modelBWins: 0,
        ties: 0,
        bothBad: 0,
      };
      h2hByKey.set(pairKey, pair);
    }

    if (entry.vote === "a_better") {
      statsA.wins += 1;
      statsB.losses += 1;
      if (entry.slotAModelId === firstId) {
        pair.modelAWins += 1;
      } else {
        pair.modelBWins += 1;
      }
    } else if (entry.vote === "b_better") {
      statsB.wins += 1;
      statsA.losses += 1;
      if (entry.slotBModelId === firstId) {
        pair.modelAWins += 1;
      } else {
        pair.modelBWins += 1;
      }
    } else if (entry.vote === "tie") {
      statsA.ties += 1;
      statsB.ties += 1;
      pair.ties += 1;
    } else {
      statsA.bothBad += 1;
      statsB.bothBad += 1;
      pair.bothBad += 1;
    }
  }

  const ratings: ModelEloRating[] = [...statsByModel.entries()]
    .map(([modelId, stats]) => {
      const decided = stats.wins + stats.losses;
      return {
        modelId,
        rating: stats.rating,
        battles: stats.battles,
        wins: stats.wins,
        losses: stats.losses,
        ties: stats.ties,
        bothBad: stats.bothBad,
        winRate: decided > 0 ? Number((stats.wins / decided).toFixed(4)) : 0,
      };
    })
    .sort((left, right) => {
      if (right.rating !== left.rating) return right.rating - left.rating;
      if (right.wins !== left.wins) return right.wins - left.wins;
      return left.modelId.localeCompare(right.modelId);
    });

  const headToHead: HeadToHeadRecord[] = [...h2hByKey.values()]
    .map((pair) => {
      const totalBattles =
        pair.modelAWins + pair.modelBWins + pair.ties + pair.bothBad;
      const decided = pair.modelAWins + pair.modelBWins;
      return {
        modelA: pair.modelA,
        modelB: pair.modelB,
        modelAWins: pair.modelAWins,
        modelBWins: pair.modelBWins,
        ties: pair.ties,
        bothBad: pair.bothBad,
        totalBattles,
        modelAWinRate:
          decided > 0 ? Number((pair.modelAWins / decided).toFixed(4)) : 0,
      };
    })
    .sort((left, right) => right.totalBattles - left.totalBattles);

  return {
    category: params.category,
    totalBattles: filtered.length,
    ratings,
    headToHead,
  };
}

function parseLedgerEntry(raw: unknown): BattleLedgerEntry | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.battleId !== "string" ||
    typeof raw.prompt !== "string" ||
    !isBattleCategory(raw.category) ||
    typeof raw.slotAModelId !== "string" ||
    typeof raw.slotBModelId !== "string" ||
    typeof raw.slotAResponse !== "string" ||
    typeof raw.slotBResponse !== "string" ||
    typeof raw.slotALatencyMs !== "number" ||
    typeof raw.slotBLatencyMs !== "number" ||
    !isBattleVote(raw.vote) ||
    typeof raw.createdAt !== "string" ||
    typeof raw.votedAt !== "string"
  ) {
    return null;
  }
  return {
    battleId: raw.battleId,
    prompt: raw.prompt,
    category: raw.category,
    slotAModelId: raw.slotAModelId,
    slotBModelId: raw.slotBModelId,
    slotAResponse: raw.slotAResponse,
    slotBResponse: raw.slotBResponse,
    slotALatencyMs: raw.slotALatencyMs,
    slotBLatencyMs: raw.slotBLatencyMs,
    vote: raw.vote,
    createdAt: raw.createdAt,
    votedAt: raw.votedAt,
  };
}

/**
 * Manages concurrent blind A/B local model battles, persistent Elo scoreboards,
 * and preference-pair export for personal LoRA fine-tuning.
 */
export class BlindBattleManager {
  readonly #llmCaller: LocalLlmCaller;
  readonly #ledgerPath: string | undefined;
  readonly #initialRating: number;
  readonly #kFactor: number;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #coinFlip: () => 0 | 1;
  readonly #pending = new Map<string, PendingBattleInternal>();
  readonly #entries: BattleLedgerEntry[] = [];
  #loaded = false;

  constructor(options: BlindBattleManagerOptions) {
    this.#llmCaller = options.llmCaller;
    this.#ledgerPath = options.ledgerPath;
    this.#initialRating = options.initialRating ?? DEFAULT_INITIAL_RATING;
    this.#kFactor = options.kFactor ?? DEFAULT_K_FACTOR;
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "local-arena",
        component: "blind-battle",
      });
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#coinFlip = options.coinFlip ?? defaultCoinFlip;
  }

  /** Loads existing battle ledger entries from disk if configured. */
  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#ledgerPath) return;

    let raw: string;
    try {
      raw = await fs.readFile(this.#ledgerPath, "utf8");
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return;
      }
      throw error;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      throw new Error(`Malformed battle ledger at ${this.#ledgerPath}`);
    }
    this.#entries.length = 0;
    for (const item of parsed.entries) {
      const entry = parseLedgerEntry(item);
      if (entry) {
        this.#entries.push(entry);
      }
    }
  }

  async #persist(): Promise<void> {
    if (!this.#ledgerPath) return;
    const directory = path.dirname(this.#ledgerPath);
    await fs.mkdir(directory, { recursive: true });
    const payload: PersistedLedgerDocument = {
      version: 1,
      entries: this.#entries,
    };
    const tempPath = `${this.#ledgerPath}.${this.#createId()}.tmp`;
    await fs.writeFile(
      tempPath,
      `${JSON.stringify(payload, null, 2)}\n`,
      "utf8",
    );
    await fs.rename(tempPath, this.#ledgerPath);
  }

  /**
   * Dispatches one prompt concurrently to 2 distinct local models and hides
   * their identities behind random Model A / Model B labels until voted.
   */
  async startBattle(
    input: StartBlindBattleInput,
  ): Promise<BlindBattlePendingView> {
    await this.load();
    throwIfAborted(input.signal);

    const prompt = input.prompt.trim();
    if (prompt.length === 0) {
      throw new Error("Battle prompt must not be empty");
    }
    const modelFirst = input.modelIds[0].trim();
    const modelSecond = input.modelIds[1].trim();
    if (modelFirst.length === 0 || modelSecond.length === 0) {
      throw new Error("Blind battle requires two non-empty local model IDs");
    }
    if (modelFirst === modelSecond) {
      throw new Error("Blind battle requires two distinct local model IDs");
    }

    const flip = this.#coinFlip();
    const slotAModelId = flip === 0 ? modelFirst : modelSecond;
    const slotBModelId = flip === 0 ? modelSecond : modelFirst;

    const messages = [
      ...(input.systemPrompt?.trim()
        ? [{ role: "system" as const, content: input.systemPrompt.trim() }]
        : []),
      { role: "user" as const, content: prompt },
    ];
    const maxTokens = Math.max(
      32,
      Math.trunc(input.maxTokens ?? DEFAULT_BATTLE_MAX_TOKENS),
    );

    const [responseA, responseB] = await Promise.all([
      this.#llmCaller(
        {
          modelId: slotAModelId,
          messages,
          maxTokens,
          temperature: input.temperature ?? 0.7,
          responseFormat: "text",
        },
        input.signal,
      ),
      this.#llmCaller(
        {
          modelId: slotBModelId,
          messages,
          maxTokens,
          temperature: input.temperature ?? 0.7,
          responseFormat: "text",
        },
        input.signal,
      ),
    ]);

    const battleId = this.#createId();
    const createdAt = this.#now().toISOString();
    const internal: PendingBattleInternal = {
      battleId,
      prompt,
      category: input.category,
      createdAt,
      slotAModelId,
      slotBModelId,
      slotAResponse: responseA.content.trim(),
      slotBResponse: responseB.content.trim(),
      slotALatencyMs: responseA.latencyMs,
      slotBLatencyMs: responseB.latencyMs,
    };
    this.#pending.set(battleId, internal);

    this.#logger.log("info", "local_arena.battle_started", {
      battle_id: battleId,
      category: input.category,
      slot_a_latency_ms: responseA.latencyMs,
      slot_b_latency_ms: responseB.latencyMs,
    });

    return {
      battleId,
      status: "awaiting_vote",
      prompt,
      category: input.category,
      createdAt,
      slotA: {
        label: "Model A",
        content: internal.slotAResponse,
        latencyMs: internal.slotALatencyMs,
      },
      slotB: {
        label: "Model B",
        content: internal.slotBResponse,
        latencyMs: internal.slotBLatencyMs,
      },
    };
  }

  /** Returns the public view of a battle without ever leaking unvoted model IDs. */
  async getPublicBattle(
    battleId: string,
  ): Promise<BlindBattlePublicView | null> {
    await this.load();
    const pending = this.#pending.get(battleId);
    if (pending) {
      return {
        battleId: pending.battleId,
        status: "awaiting_vote",
        prompt: pending.prompt,
        category: pending.category,
        createdAt: pending.createdAt,
        slotA: {
          label: "Model A",
          content: pending.slotAResponse,
          latencyMs: pending.slotALatencyMs,
        },
        slotB: {
          label: "Model B",
          content: pending.slotBResponse,
          latencyMs: pending.slotBLatencyMs,
        },
      };
    }

    const entry = this.#entries.find((item) => item.battleId === battleId);
    if (!entry) return null;
    return this.#toRevealedView(entry, {});
  }

  /** Submits a vote, reveals true model identities, updates Elo, and persists ledger. */
  async submitVote(
    battleId: string,
    vote: BattleVote,
  ): Promise<BlindBattleRevealedView> {
    await this.load();
    if (!isBattleVote(vote)) {
      throw new Error(`Unsupported battle vote "${String(vote)}"`);
    }

    const existingCompleted = this.#entries.find(
      (item) => item.battleId === battleId,
    );
    if (existingCompleted) {
      throw new Error(`Battle "${battleId}" has already been voted`);
    }

    const pending = this.#pending.get(battleId);
    if (!pending) {
      throw new Error(`Battle "${battleId}" was not found`);
    }

    const priorBoard = computeCategoryScoreboard({
      entries: this.#entries,
      category: pending.category,
      initialRating: this.#initialRating,
      kFactor: this.#kFactor,
    });
    const ratingA =
      priorBoard.ratings.find((r) => r.modelId === pending.slotAModelId)
        ?.rating ?? this.#initialRating;
    const ratingB =
      priorBoard.ratings.find((r) => r.modelId === pending.slotBModelId)
        ?.rating ?? this.#initialRating;
    const elo = computeEloUpdate({
      ratingA,
      ratingB,
      vote,
      kFactor: this.#kFactor,
    });

    const entry: BattleLedgerEntry = {
      battleId: pending.battleId,
      prompt: pending.prompt,
      category: pending.category,
      slotAModelId: pending.slotAModelId,
      slotBModelId: pending.slotBModelId,
      slotAResponse: pending.slotAResponse,
      slotBResponse: pending.slotBResponse,
      slotALatencyMs: pending.slotALatencyMs,
      slotBLatencyMs: pending.slotBLatencyMs,
      vote,
      createdAt: pending.createdAt,
      votedAt: this.#now().toISOString(),
    };

    this.#pending.delete(battleId);
    this.#entries.push(entry);
    await this.#persist();

    const eloDeltas: Record<string, number> = {
      [entry.slotAModelId]: elo.deltaA,
      [entry.slotBModelId]: elo.deltaB,
    };

    this.#logger.log("info", "local_arena.battle_voted", {
      battle_id: battleId,
      category: entry.category,
      vote,
      slot_a_model: entry.slotAModelId,
      slot_b_model: entry.slotBModelId,
      delta_a: elo.deltaA,
      delta_b: elo.deltaB,
    });

    return this.#toRevealedView(entry, eloDeltas);
  }

  #toRevealedView(
    entry: BattleLedgerEntry,
    eloDeltas: Readonly<Record<string, number>>,
  ): BlindBattleRevealedView {
    const winnerModelId =
      entry.vote === "a_better"
        ? entry.slotAModelId
        : entry.vote === "b_better"
          ? entry.slotBModelId
          : null;
    return {
      battleId: entry.battleId,
      status: "revealed",
      prompt: entry.prompt,
      category: entry.category,
      createdAt: entry.createdAt,
      votedAt: entry.votedAt,
      vote: entry.vote,
      slotA: {
        label: "Model A",
        modelId: entry.slotAModelId,
        content: entry.slotAResponse,
        latencyMs: entry.slotALatencyMs,
      },
      slotB: {
        label: "Model B",
        modelId: entry.slotBModelId,
        content: entry.slotBResponse,
        latencyMs: entry.slotBLatencyMs,
      },
      winnerModelId,
      eloDeltas,
    };
  }

  /** Returns Elo ratings and head-to-head win rates for one category or overall. */
  async getScoreboard(
    category: BattleCategory | "overall" = "overall",
  ): Promise<CategoryScoreboard> {
    await this.load();
    return computeCategoryScoreboard({
      entries: this.#entries,
      category,
      initialRating: this.#initialRating,
      kFactor: this.#kFactor,
    });
  }

  /** Returns all category scoreboards plus the overall summary. */
  async getAllScoreboards(): Promise<
    Readonly<Record<BattleCategory | "overall", CategoryScoreboard>>
  > {
    await this.load();
    return {
      overall: computeCategoryScoreboard({
        entries: this.#entries,
        category: "overall",
        initialRating: this.#initialRating,
        kFactor: this.#kFactor,
      }),
      coding: computeCategoryScoreboard({
        entries: this.#entries,
        category: "coding",
        initialRating: this.#initialRating,
        kFactor: this.#kFactor,
      }),
      writing: computeCategoryScoreboard({
        entries: this.#entries,
        category: "writing",
        initialRating: this.#initialRating,
        kFactor: this.#kFactor,
      }),
      reasoning: computeCategoryScoreboard({
        entries: this.#entries,
        category: "reasoning",
        initialRating: this.#initialRating,
        kFactor: this.#kFactor,
      }),
      general: computeCategoryScoreboard({
        entries: this.#entries,
        category: "general",
        initialRating: this.#initialRating,
        kFactor: this.#kFactor,
      }),
    };
  }

  /** Lists persisted voted ledger entries in chronological order. */
  async listLedgerEntries(): Promise<readonly BattleLedgerEntry[]> {
    await this.load();
    return [...this.#entries];
  }

  /**
   * Exports decisive winning preference pairs `(prompt, chosen, rejected)`
   * directly consumable by `lora-forge`'s dataset builder.
   */
  async exportPreferencePairs(options?: {
    readonly category?: BattleCategory;
  }): Promise<readonly BattlePreferencePair[]> {
    await this.load();
    const pairs: BattlePreferencePair[] = [];
    for (const entry of this.#entries) {
      if (options?.category && entry.category !== options.category) continue;
      if (entry.vote === "a_better") {
        pairs.push({
          battleId: entry.battleId,
          prompt: entry.prompt,
          chosen: entry.slotAResponse,
          rejected: entry.slotBResponse,
          category: entry.category,
          chosenModelId: entry.slotAModelId,
          rejectedModelId: entry.slotBModelId,
          votedAt: entry.votedAt,
        });
      } else if (entry.vote === "b_better") {
        pairs.push({
          battleId: entry.battleId,
          prompt: entry.prompt,
          chosen: entry.slotBResponse,
          rejected: entry.slotAResponse,
          category: entry.category,
          chosenModelId: entry.slotBModelId,
          rejectedModelId: entry.slotAModelId,
          votedAt: entry.votedAt,
        });
      }
    }
    return pairs;
  }

  /** Serializes decisive preference pairs to newline-delimited JSON. */
  async exportPreferencePairsJsonl(options?: {
    readonly category?: BattleCategory;
  }): Promise<string> {
    const pairs = await this.exportPreferencePairs(options);
    return pairs.map((pair) => JSON.stringify(pair)).join("\n");
  }
}
