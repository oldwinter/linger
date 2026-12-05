import { randomUUID } from "node:crypto";

import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import type {
  LoraAdapterRegistry,
  LoraAdapterVersion,
} from "./adapter-registry.js";
import { validateForgeIdentifier, validateLocalForgePath } from "./types.js";

export type SandboxComparisonVote = "lora_better" | "base_better" | "tie";

export interface SandboxInferenceRequest {
  readonly modelId: string;
  /** Undefined when querying the base model; set to local weightsPath for LoRA. */
  readonly adapterWeightsPath?: string;
  readonly prompt: string;
  readonly maxTokens: number;
}

export interface SandboxInferenceResponse {
  readonly content: string;
  readonly latencyMs: number;
}

export type SandboxModelCaller = (
  request: SandboxInferenceRequest,
  signal?: AbortSignal,
) => Promise<SandboxInferenceResponse>;

export interface SandboxPromptItem {
  readonly promptId: string;
  readonly prompt: string;
  readonly baseOutput: string;
  readonly baseLatencyMs: number;
  readonly loraOutput: string;
  readonly loraLatencyMs: number;
  readonly rating?: SandboxComparisonVote;
}

export type SandboxRecommendation =
  | "activate"
  | "keep_base"
  | "needs_more_samples";

export interface SandboxSummaryMetrics {
  readonly totalPrompts: number;
  readonly ratedPrompts: number;
  readonly loraWins: number;
  readonly baseWins: number;
  readonly ties: number;
  readonly loraWinRate: number;
  readonly avgBaseLatencyMs: number;
  readonly avgLoraLatencyMs: number;
  readonly recommendation: SandboxRecommendation;
}

export interface SandboxEvaluationRun {
  readonly runId: string;
  readonly adapterId: string;
  readonly adapterName: string;
  readonly adapterVersion: number;
  readonly baseModelId: string;
  readonly items: readonly SandboxPromptItem[];
  readonly summary: SandboxSummaryMetrics;
  readonly createdAt: string;
}

export interface BaseVsLoraSandboxOptions {
  readonly adapterRegistry: LoraAdapterRegistry;
  readonly modelCaller: SandboxModelCaller;
  /** Maximum sandbox runs kept in memory (default 100). */
  readonly maxStoredRuns?: number;
  /** Retention TTL for stored sandbox runs in ms (default 24h). */
  readonly runTtlMs?: number;
  /** Per-prompt-pair inference timeout in ms (default 120s). */
  readonly callTimeoutMs?: number;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export interface RunSandboxEvaluationInput {
  readonly adapterId: string;
  readonly prompts: readonly string[];
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

interface StoredSandboxRun {
  readonly run: SandboxEvaluationRun;
  readonly storedAtMs: number;
}

const DEFAULT_SANDBOX_MAX_TOKENS = 512;
const MAX_SANDBOX_TOKENS = 4_096;
const MAX_SANDBOX_PROMPTS = 20;
const MAX_SANDBOX_PROMPT_CHARS = 16_000;
const DEFAULT_MAX_STORED_RUNS = 100;
const DEFAULT_RUN_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Computes aggregate Base-vs-LoRA win rate, latency delta, and activation guidance. */
export function summarizeSandboxRun(
  items: readonly SandboxPromptItem[],
): SandboxSummaryMetrics {
  let loraWins = 0;
  let baseWins = 0;
  let ties = 0;
  let baseLatencyTotal = 0;
  let loraLatencyTotal = 0;

  for (const item of items) {
    baseLatencyTotal += item.baseLatencyMs;
    loraLatencyTotal += item.loraLatencyMs;
    if (item.rating === "lora_better") loraWins += 1;
    else if (item.rating === "base_better") baseWins += 1;
    else if (item.rating === "tie") ties += 1;
  }

  const ratedPrompts = loraWins + baseWins + ties;
  const decided = loraWins + baseWins;
  const loraWinRate = decided > 0 ? Number((loraWins / decided).toFixed(4)) : 0;
  const avgBaseLatencyMs =
    items.length > 0 ? Math.round(baseLatencyTotal / items.length) : 0;
  const avgLoraLatencyMs =
    items.length > 0 ? Math.round(loraLatencyTotal / items.length) : 0;

  let recommendation: SandboxRecommendation = "needs_more_samples";
  if (ratedPrompts > 0) {
    if (loraWins > baseWins) {
      recommendation = "activate";
    } else if (baseWins > loraWins) {
      recommendation = "keep_base";
    }
  }

  return {
    totalPrompts: items.length,
    ratedPrompts,
    loraWins,
    baseWins,
    ties,
    loraWinRate,
    avgBaseLatencyMs,
    avgLoraLatencyMs,
    recommendation,
  };
}

/**
 * Runs side-by-side Base Model vs Personal LoRA evaluations on held-out
 * personal prompts so owners can inspect quality before activating an adapter.
 */
export class BaseVsLoraSandbox {
  readonly #adapterRegistry: LoraAdapterRegistry;
  readonly #modelCaller: SandboxModelCaller;
  readonly #maxStoredRuns: number;
  readonly #runTtlMs: number;
  readonly #callTimeoutMs: number;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #runs = new Map<string, StoredSandboxRun>();

  constructor(options: BaseVsLoraSandboxOptions) {
    this.#adapterRegistry = options.adapterRegistry;
    this.#modelCaller = options.modelCaller;
    this.#maxStoredRuns = clampFiniteInt(
      options.maxStoredRuns,
      DEFAULT_MAX_STORED_RUNS,
      1,
      1_000,
    );
    this.#runTtlMs = clampFiniteInt(
      options.runTtlMs,
      DEFAULT_RUN_TTL_MS,
      1_000,
      7 * 24 * 60 * 60 * 1000,
    );
    this.#callTimeoutMs = clampFiniteInt(
      options.callTimeoutMs,
      DEFAULT_CALL_TIMEOUT_MS,
      50,
      10 * 60 * 1000,
    );
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "lora-forge",
        component: "sandbox",
      });
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
  }

  async runComparison(
    input: RunSandboxEvaluationInput,
  ): Promise<SandboxEvaluationRun> {
    const adapterId = validateForgeIdentifier(input.adapterId, "adapterId", {
      maxLength: 128,
    });
    const adapter: LoraAdapterVersion | null =
      await this.#adapterRegistry.getAdapter(adapterId);
    if (!adapter) {
      throw new Error(`LoRA adapter "${adapterId}" was not found`);
    }
    const safeWeightsPath = validateLocalForgePath(
      adapter.weightsPath,
      "adapterWeightsPath",
    );

    if (input.prompts.length > MAX_SANDBOX_PROMPTS) {
      throw new Error(
        `Sandbox comparison accepts at most ${String(MAX_SANDBOX_PROMPTS)} prompts`,
      );
    }
    const cleanPrompts = input.prompts
      .map((prompt) => prompt.trim())
      .filter((prompt) => prompt.length > 0);
    if (cleanPrompts.length === 0) {
      throw new Error(
        "Sandbox comparison requires at least one non-empty prompt",
      );
    }
    for (const prompt of cleanPrompts) {
      if (prompt.length > MAX_SANDBOX_PROMPT_CHARS) {
        throw new Error(
          `Sandbox prompt exceeds maximum length of ${String(MAX_SANDBOX_PROMPT_CHARS)} characters`,
        );
      }
    }

    const maxTokens = clampFiniteInt(
      input.maxTokens,
      DEFAULT_SANDBOX_MAX_TOKENS,
      32,
      MAX_SANDBOX_TOKENS,
    );

    const items: SandboxPromptItem[] = [];
    for (const prompt of cleanPrompts) {
      if (input.signal?.aborted) {
        throw input.signal.reason instanceof Error
          ? input.signal.reason
          : new Error("Sandbox comparison aborted");
      }

      const [baseResponse, loraResponse] = await this.#runPromptPair(
        adapter.baseModelId,
        safeWeightsPath,
        prompt,
        maxTokens,
        input.signal,
      );

      items.push({
        promptId: this.#createId(),
        prompt,
        baseOutput: baseResponse.content.trim(),
        baseLatencyMs: baseResponse.latencyMs,
        loraOutput: loraResponse.content.trim(),
        loraLatencyMs: loraResponse.latencyMs,
      });
    }

    const nowDate = this.#now();
    const run: SandboxEvaluationRun = {
      runId: `sbx_${this.#createId().slice(0, 12)}`,
      adapterId: adapter.id,
      adapterName: adapter.name,
      adapterVersion: adapter.version,
      baseModelId: adapter.baseModelId,
      items,
      summary: summarizeSandboxRun(items),
      createdAt: nowDate.toISOString(),
    };
    this.#storeRun(run, nowDate.getTime());

    this.#logger.log("info", "lora_forge.sandbox_run_completed", {
      run_id: run.runId,
      adapter_id: adapter.id,
      prompt_count: items.length,
    });
    return run;
  }

  async #runPromptPair(
    baseModelId: string,
    adapterWeightsPath: string,
    prompt: string,
    maxTokens: number,
    externalSignal?: AbortSignal,
  ): Promise<readonly [SandboxInferenceResponse, SandboxInferenceResponse]> {
    const pairController = new AbortController();
    const onExternalAbort = (): void => {
      pairController.abort(
        externalSignal?.reason ?? new Error("Sandbox comparison aborted"),
      );
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }
    const timer = setTimeout(() => {
      pairController.abort(
        new Error(
          `Sandbox model call timed out after ${String(this.#callTimeoutMs)}ms`,
        ),
      );
    }, this.#callTimeoutMs);
    timer.unref?.();

    const invoke = async (
      request: SandboxInferenceRequest,
    ): Promise<SandboxInferenceResponse> => {
      try {
        return await this.#modelCaller(request, pairController.signal);
      } catch (error) {
        if (!pairController.signal.aborted) {
          pairController.abort(error);
        }
        throw error;
      }
    };

    try {
      return await Promise.all([
        invoke({
          modelId: baseModelId,
          prompt,
          maxTokens,
        }),
        invoke({
          modelId: baseModelId,
          adapterWeightsPath,
          prompt,
          maxTokens,
        }),
      ]);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  #pruneExpired(nowMs: number): void {
    for (const [runId, entry] of this.#runs.entries()) {
      if (nowMs - entry.storedAtMs > this.#runTtlMs) {
        this.#runs.delete(runId);
      }
    }
  }

  #storeRun(run: SandboxEvaluationRun, nowMs: number): void {
    this.#pruneExpired(nowMs);
    this.#runs.delete(run.runId);
    while (this.#runs.size >= this.#maxStoredRuns) {
      const oldestKey = this.#runs.keys().next().value;
      if (oldestKey === undefined) break;
      this.#runs.delete(oldestKey);
    }
    this.#runs.set(run.runId, { run, storedAtMs: nowMs });
  }

  /** Records a human quality vote on one prompt pair and recomputes recommendation. */
  ratePrompt(
    runId: string,
    promptId: string,
    rating: SandboxComparisonVote,
  ): SandboxEvaluationRun {
    const nowMs = this.#now().getTime();
    this.#pruneExpired(nowMs);
    const existingEntry = this.#runs.get(runId);
    if (!existingEntry) {
      throw new Error(`Sandbox run "${runId}" was not found`);
    }
    const existing = existingEntry.run;
    let found = false;
    const updatedItems = existing.items.map((item) => {
      if (item.promptId !== promptId) return item;
      found = true;
      return { ...item, rating };
    });
    if (!found) {
      throw new Error(
        `Prompt "${promptId}" was not found in sandbox run "${runId}"`,
      );
    }

    const updated: SandboxEvaluationRun = {
      ...existing,
      items: updatedItems,
      summary: summarizeSandboxRun(updatedItems),
    };
    this.#storeRun(updated, nowMs);
    return updated;
  }

  getRun(runId: string): SandboxEvaluationRun | null {
    const nowMs = this.#now().getTime();
    this.#pruneExpired(nowMs);
    return this.#runs.get(runId)?.run ?? null;
  }
}
