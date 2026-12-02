import { randomUUID } from "node:crypto";

import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import type {
  LoraAdapterRegistry,
  LoraAdapterVersion,
} from "./adapter-registry.js";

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

const DEFAULT_SANDBOX_MAX_TOKENS = 512;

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
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #runs = new Map<string, SandboxEvaluationRun>();

  constructor(options: BaseVsLoraSandboxOptions) {
    this.#adapterRegistry = options.adapterRegistry;
    this.#modelCaller = options.modelCaller;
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
    const adapter: LoraAdapterVersion | null =
      await this.#adapterRegistry.getAdapter(input.adapterId);
    if (!adapter) {
      throw new Error(`LoRA adapter "${input.adapterId}" was not found`);
    }
    const cleanPrompts = input.prompts
      .map((prompt) => prompt.trim())
      .filter((prompt) => prompt.length > 0);
    if (cleanPrompts.length === 0) {
      throw new Error(
        "Sandbox comparison requires at least one non-empty prompt",
      );
    }

    const maxTokens = Math.max(
      32,
      Math.trunc(input.maxTokens ?? DEFAULT_SANDBOX_MAX_TOKENS),
    );

    const items: SandboxPromptItem[] = [];
    for (const prompt of cleanPrompts) {
      if (input.signal?.aborted) {
        throw input.signal.reason instanceof Error
          ? input.signal.reason
          : new Error("Sandbox comparison aborted");
      }

      const [baseResponse, loraResponse] = await Promise.all([
        this.#modelCaller(
          {
            modelId: adapter.baseModelId,
            prompt,
            maxTokens,
          },
          input.signal,
        ),
        this.#modelCaller(
          {
            modelId: adapter.baseModelId,
            adapterWeightsPath: adapter.weightsPath,
            prompt,
            maxTokens,
          },
          input.signal,
        ),
      ]);

      items.push({
        promptId: this.#createId(),
        prompt,
        baseOutput: baseResponse.content.trim(),
        baseLatencyMs: baseResponse.latencyMs,
        loraOutput: loraResponse.content.trim(),
        loraLatencyMs: loraResponse.latencyMs,
      });
    }

    const run: SandboxEvaluationRun = {
      runId: `sbx_${this.#createId().slice(0, 12)}`,
      adapterId: adapter.id,
      adapterName: adapter.name,
      adapterVersion: adapter.version,
      baseModelId: adapter.baseModelId,
      items,
      summary: summarizeSandboxRun(items),
      createdAt: this.#now().toISOString(),
    };
    this.#runs.set(run.runId, run);

    this.#logger.log("info", "lora_forge.sandbox_run_completed", {
      run_id: run.runId,
      adapter_id: adapter.id,
      prompt_count: items.length,
    });
    return run;
  }

  /** Records a human quality vote on one prompt pair and recomputes recommendation. */
  ratePrompt(
    runId: string,
    promptId: string,
    rating: SandboxComparisonVote,
  ): SandboxEvaluationRun {
    const existing = this.#runs.get(runId);
    if (!existing) {
      throw new Error(`Sandbox run "${runId}" was not found`);
    }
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
    this.#runs.set(runId, updated);
    return updated;
  }

  getRun(runId: string): SandboxEvaluationRun | null {
    return this.#runs.get(runId) ?? null;
  }
}
