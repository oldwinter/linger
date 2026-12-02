import { randomUUID } from "node:crypto";

import { isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
  estimateTokenCount,
  extractJsonObject,
  throwIfAborted,
  type LocalLlmCaller,
  type LocalLlmMessage,
} from "./types.js";

export type BuiltInPersonaPresetId =
  | "sharp_pm"
  | "paranoid_security"
  | "pragmatic_architect"
  | "cost_controller";

export interface BuiltInPersonaPreset {
  readonly id: BuiltInPersonaPresetId;
  readonly name: string;
  readonly roleLabel: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly focusTags: readonly string[];
}

export interface DebatePersona {
  readonly id: string;
  readonly name: string;
  readonly roleLabel: string;
  readonly systemPrompt: string;
  readonly modelId: string;
  readonly isBuiltIn: boolean;
  readonly focusTags: readonly string[];
}

export interface CreateCustomPersonaInput {
  readonly id?: string;
  readonly name: string;
  readonly roleLabel: string;
  readonly systemPrompt: string;
  readonly modelId: string;
  readonly focusTags?: readonly string[];
}

export interface DebateTurn {
  readonly turnId: string;
  readonly round: number;
  readonly personaId: string;
  readonly personaName: string;
  readonly roleLabel: string;
  readonly modelId: string;
  readonly content: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly latencyMs: number;
  readonly createdAt: string;
}

export interface DebateRound {
  readonly roundNumber: number;
  readonly turns: readonly DebateTurn[];
}

export interface DebateDivergencePosition {
  readonly personaId: string;
  readonly stance: string;
}

export interface DebateDivergence {
  readonly topic: string;
  readonly positions: readonly DebateDivergencePosition[];
}

export interface DebateSynthesis {
  readonly summary: string;
  readonly consensus: readonly string[];
  readonly divergences: readonly DebateDivergence[];
  readonly recommendedNextSteps: readonly string[];
  readonly parseMode: "structured" | "fallback";
}

export type DebateProgressEvent =
  | {
      readonly kind: "round_started";
      readonly debateId: string;
      readonly roundNumber: number;
      readonly totalRounds: number;
    }
  | {
      readonly kind: "turn_completed";
      readonly debateId: string;
      readonly turn: DebateTurn;
      readonly totalTokensUsed: number;
    }
  | {
      readonly kind: "synthesis_started";
      readonly debateId: string;
      readonly moderatorModelId: string;
    }
  | {
      readonly kind: "debate_completed";
      readonly debateId: string;
      readonly budgetExhausted: boolean;
      readonly totalTokensUsed: number;
    };

export interface CyberDebateRequest {
  readonly topic: string;
  readonly context?: string;
  readonly personas: readonly DebatePersona[];
  /** Number of debate rounds (default 2, allowed 1..6). */
  readonly rounds?: number;
  /** Local model ID used for Moderator Synthesis (defaults to first persona's model). */
  readonly moderatorModelId?: string;
  /** Maximum concurrent local model calls per round (default 2). */
  readonly maxConcurrency?: number;
  /** Maximum output tokens per persona turn (default 512). */
  readonly maxTokensPerTurn?: number;
  /** Maximum output tokens for Moderator Synthesis (default 768). */
  readonly maxSynthesisTokens?: number;
  /** Total token budget across all persona turns (default 12000). */
  readonly maxTotalTokens?: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: DebateProgressEvent) => void;
}

export interface CyberDebateResult {
  readonly debateId: string;
  readonly topic: string;
  readonly context?: string;
  readonly personas: readonly DebatePersona[];
  readonly moderatorModelId: string;
  readonly requestedRounds: number;
  readonly completedRounds: number;
  readonly rounds: readonly DebateRound[];
  readonly synthesis: DebateSynthesis;
  readonly totalPromptTokens: number;
  readonly totalCompletionTokens: number;
  readonly totalTokens: number;
  readonly budgetExhausted: boolean;
  readonly startedAt: string;
  readonly completedAt: string;
}

export interface CyberDebateOrchestratorOptions {
  readonly llmCaller: LocalLlmCaller;
  readonly logger?: JsonLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
}

const DEFAULT_ROUNDS = 2;
const MIN_ROUNDS = 1;
const MAX_ROUNDS = 6;
const DEFAULT_MAX_CONCURRENCY = 2;
const DEFAULT_MAX_TOKENS_PER_TURN = 512;
const DEFAULT_MAX_SYNTHESIS_TOKENS = 768;
const DEFAULT_MAX_TOTAL_TOKENS = 12_000;

export const BUILT_IN_PERSONA_PRESETS: Readonly<
  Record<BuiltInPersonaPresetId, BuiltInPersonaPreset>
> = {
  sharp_pm: {
    id: "sharp_pm",
    name: "Sharp PM",
    roleLabel: "Product Manager",
    description:
      "Challenges scope, user outcomes, adoption friction, and prioritization tradeoffs.",
    systemPrompt:
      "You are a sharp, evidence-driven Product Manager. Challenge vague goals, press for clear user impact, identify scope creep, and propose crisp priorities in concise bullet points.",
    focusTags: ["user_value", "scope", "prioritization"],
  },
  paranoid_security: {
    id: "paranoid_security",
    name: "Paranoid Security",
    roleLabel: "Security Engineer",
    description:
      "Probes threat models, credential exposure, trust boundaries, and abuse scenarios.",
    systemPrompt:
      "You are a paranoid Security Engineer. Scrutinize trust boundaries, data exfiltration risks, prompt injection, local filesystem isolation, and least-privilege controls with concrete mitigations.",
    focusTags: ["threat_model", "privacy", "isolation"],
  },
  pragmatic_architect: {
    id: "pragmatic_architect",
    name: "Pragmatic Architect",
    roleLabel: "Systems Architect",
    description:
      "Evaluates module boundaries, operational simplicity, failure recovery, and latency.",
    systemPrompt:
      "You are a pragmatic Systems Architect. Favor simple, verifiable interfaces, explicit failure recovery, clean data ownership, and low operational complexity over speculative abstractions.",
    focusTags: ["architecture", "reliability", "maintainability"],
  },
  cost_controller: {
    id: "cost_controller",
    name: "Cost Controller",
    roleLabel: "Resource & Cost Analyst",
    description:
      "Audits memory footprint, latency budgets, battery/thermal cost, and engineering ROI.",
    systemPrompt:
      "You are a disciplined Resource and Cost Controller. Evaluate memory headroom, compute latency, background power draw, and engineering maintenance cost against measurable value.",
    focusTags: ["memory_budget", "latency", "roi"],
  },
};

/** Returns all built-in debate persona presets in deterministic display order. */
export function listBuiltInPersonaPresets(): readonly BuiltInPersonaPreset[] {
  return [
    BUILT_IN_PERSONA_PRESETS.sharp_pm,
    BUILT_IN_PERSONA_PRESETS.paranoid_security,
    BUILT_IN_PERSONA_PRESETS.pragmatic_architect,
    BUILT_IN_PERSONA_PRESETS.cost_controller,
  ];
}

/** Binds a built-in persona preset to a specific local model ID. */
export function createBuiltInPersona(
  presetId: BuiltInPersonaPresetId,
  modelId: string,
): DebatePersona {
  const trimmedModelId = modelId.trim();
  if (trimmedModelId.length === 0) {
    throw new Error(`Persona "${presetId}" requires a non-empty local modelId`);
  }
  const preset = BUILT_IN_PERSONA_PRESETS[presetId];
  return {
    id: preset.id,
    name: preset.name,
    roleLabel: preset.roleLabel,
    systemPrompt: preset.systemPrompt,
    modelId: trimmedModelId,
    isBuiltIn: true,
    focusTags: [...preset.focusTags],
  };
}

/** Builds a validated custom debate persona bound to a local model ID. */
export function createCustomPersona(
  input: CreateCustomPersonaInput,
): DebatePersona {
  const name = input.name.trim();
  const roleLabel = input.roleLabel.trim();
  const systemPrompt = input.systemPrompt.trim();
  const modelId = input.modelId.trim();
  if (name.length === 0) {
    throw new Error("Custom persona requires a non-empty name");
  }
  if (roleLabel.length === 0) {
    throw new Error("Custom persona requires a non-empty roleLabel");
  }
  if (systemPrompt.length === 0) {
    throw new Error("Custom persona requires a non-empty systemPrompt");
  }
  if (modelId.length === 0) {
    throw new Error("Custom persona requires a non-empty modelId");
  }
  const normalizedId =
    input.id?.trim() ||
    `custom_${
      name
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/gu, "_")
        .replaceAll(/^_+|_+$/gu, "") || "persona"
    }`;
  return {
    id: normalizedId,
    name,
    roleLabel,
    systemPrompt,
    modelId,
    isBuiltIn: false,
    focusTags: input.focusTags ? [...input.focusTags] : [],
  };
}

function clampInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function formatPriorTranscript(rounds: readonly DebateRound[]): string {
  if (rounds.length === 0) {
    return "No prior arguments yet. Provide your opening position.";
  }
  const sections: string[] = [];
  for (const round of rounds) {
    const lines = [`=== Round ${String(round.roundNumber)} ===`];
    for (const turn of round.turns) {
      lines.push(
        `[${turn.personaName} (${turn.roleLabel}) | model=${turn.modelId}]: ${turn.content}`,
      );
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

function buildPersonaMessages(params: {
  readonly topic: string;
  readonly context?: string;
  readonly persona: DebatePersona;
  readonly roundNumber: number;
  readonly totalRounds: number;
  readonly priorRounds: readonly DebateRound[];
}): readonly LocalLlmMessage[] {
  const { topic, context, persona, roundNumber, totalRounds, priorRounds } =
    params;
  const userLines = [
    `Debate Topic: ${topic}`,
    ...(context ? [`Background Context:\n${context}`] : []),
    `Current Round: ${String(roundNumber)} of ${String(totalRounds)}`,
    priorRounds.length > 0
      ? `Prior Round Transcript:\n${formatPriorTranscript(priorRounds)}`
      : "This is Round 1. Present your sharp opening critique and concrete proposal.",
    roundNumber > 1
      ? "Directly engage with specific points raised by the other participants in earlier rounds: state what you agree with, where you disagree, and any updated recommendation."
      : "Focus on your strongest domain-specific points, risks, and concrete recommendations.",
  ];
  return [
    { role: "system", content: persona.systemPrompt },
    { role: "user", content: userLines.join("\n\n") },
  ];
}

function buildModeratorMessages(params: {
  readonly topic: string;
  readonly context?: string;
  readonly personas: readonly DebatePersona[];
  readonly rounds: readonly DebateRound[];
}): readonly LocalLlmMessage[] {
  const personaList = params.personas
    .map((p) => `- ${p.id}: ${p.name} (${p.roleLabel})`)
    .join("\n");
  return [
    {
      role: "system",
      content:
        "You are an impartial Debate Moderator. Synthesize the multi-agent debate into strict JSON with keys: summary (string), consensus (string[]), divergences (Array<{ topic: string, positions: Array<{ personaId: string, stance: string }> }>), recommendedNextSteps (string[]). Return JSON only.",
    },
    {
      role: "user",
      content: [
        `Debate Topic: ${params.topic}`,
        ...(params.context ? [`Context:\n${params.context}`] : []),
        `Participants:\n${personaList}`,
        `Full Transcript:\n${formatPriorTranscript(params.rounds)}`,
        "Produce the Moderator Synthesis JSON object now.",
      ].join("\n\n"),
    },
  ];
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed.length > 0) items.push(trimmed);
    }
  }
  return items;
}

function readDivergences(value: unknown): DebateDivergence[] {
  if (!Array.isArray(value)) return [];
  const result: DebateDivergence[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const topic = typeof item.topic === "string" ? item.topic.trim() : "";
    if (topic.length === 0) continue;
    const positions: DebateDivergencePosition[] = [];
    if (Array.isArray(item.positions)) {
      for (const pos of item.positions) {
        if (!isRecord(pos)) continue;
        const personaId =
          typeof pos.personaId === "string" ? pos.personaId.trim() : "";
        const stance = typeof pos.stance === "string" ? pos.stance.trim() : "";
        if (personaId.length > 0 && stance.length > 0) {
          positions.push({ personaId, stance });
        }
      }
    }
    result.push({ topic, positions });
  }
  return result;
}

/** Parses Moderator Synthesis JSON output with safe fallback on malformed text. */
export function parseDebateSynthesis(rawContent: string): DebateSynthesis {
  const parsed = extractJsonObject(rawContent);
  if (parsed) {
    const consensus = readStringArray(parsed.consensus);
    const divergences = readDivergences(parsed.divergences);
    const recommendedNextSteps = readStringArray(parsed.recommendedNextSteps);
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim().length > 0
        ? parsed.summary.trim()
        : (consensus[0] ?? "Moderator synthesis completed.");
    if (
      consensus.length > 0 ||
      divergences.length > 0 ||
      recommendedNextSteps.length > 0 ||
      typeof parsed.summary === "string"
    ) {
      return {
        summary,
        consensus,
        divergences,
        recommendedNextSteps,
        parseMode: "structured",
      };
    }
  }

  const fallbackText = rawContent.trim();
  return {
    summary:
      fallbackText.length > 0
        ? fallbackText
        : "Moderator could not produce a structured synthesis.",
    consensus: [],
    divergences: [],
    recommendedNextSteps: [],
    parseMode: "fallback",
  };
}

/**
 * Orchestrates multi-round zero-cost local model debates with concurrency limits,
 * token budgets, AbortSignal cancellation, and Moderator Synthesis.
 */
export class CyberDebateOrchestrator {
  readonly #llmCaller: LocalLlmCaller;
  readonly #logger: JsonLogger;
  readonly #now: () => Date;
  readonly #createId: () => string;

  constructor(options: CyberDebateOrchestratorOptions) {
    this.#llmCaller = options.llmCaller;
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "local-arena",
        component: "cyber-debate",
      });
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
  }

  async runDebate(request: CyberDebateRequest): Promise<CyberDebateResult> {
    throwIfAborted(request.signal);

    const topic = request.topic.trim();
    if (topic.length === 0) {
      throw new Error("Debate topic must not be empty");
    }
    if (request.personas.length < 2) {
      throw new Error(
        "Cyber debate requires at least 2 participating personas",
      );
    }

    const seenPersonaIds = new Set<string>();
    for (const persona of request.personas) {
      if (persona.modelId.trim().length === 0) {
        throw new Error(`Persona "${persona.id}" must bind a local modelId`);
      }
      if (seenPersonaIds.has(persona.id)) {
        throw new Error(`Duplicate persona id "${persona.id}" in debate`);
      }
      seenPersonaIds.add(persona.id);
    }

    const requestedRounds = clampInteger(
      request.rounds,
      DEFAULT_ROUNDS,
      MIN_ROUNDS,
      MAX_ROUNDS,
    );
    const maxConcurrency = clampInteger(
      request.maxConcurrency,
      DEFAULT_MAX_CONCURRENCY,
      1,
      request.personas.length,
    );
    const maxTokensPerTurn = clampInteger(
      request.maxTokensPerTurn,
      DEFAULT_MAX_TOKENS_PER_TURN,
      32,
      4096,
    );
    const maxSynthesisTokens = clampInteger(
      request.maxSynthesisTokens,
      DEFAULT_MAX_SYNTHESIS_TOKENS,
      64,
      4096,
    );
    const maxTotalTokens = clampInteger(
      request.maxTotalTokens,
      DEFAULT_MAX_TOTAL_TOKENS,
      64,
      200_000,
    );

    const firstPersona = request.personas[0];
    if (!firstPersona) {
      throw new Error(
        "Cyber debate requires at least 2 participating personas",
      );
    }
    const moderatorModelId =
      request.moderatorModelId?.trim() || firstPersona.modelId;

    const debateId = this.#createId();
    const startedAt = this.#now().toISOString();
    const rounds: DebateRound[] = [];
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let budgetExhausted = false;

    this.#logger.log("info", "local_arena.debate_started", {
      debate_id: debateId,
      persona_count: request.personas.length,
      requested_rounds: requestedRounds,
      max_concurrency: maxConcurrency,
      max_total_tokens: maxTotalTokens,
    });

    for (
      let roundNumber = 1;
      roundNumber <= requestedRounds;
      roundNumber += 1
    ) {
      throwIfAborted(request.signal);
      if (totalPromptTokens + totalCompletionTokens >= maxTotalTokens) {
        budgetExhausted = true;
        break;
      }

      request.onEvent?.({
        kind: "round_started",
        debateId,
        roundNumber,
        totalRounds: requestedRounds,
      });

      const roundTurns: DebateTurn[] = [];
      for (
        let offset = 0;
        offset < request.personas.length;
        offset += maxConcurrency
      ) {
        throwIfAborted(request.signal);
        const currentTokens = totalPromptTokens + totalCompletionTokens;
        if (currentTokens >= maxTotalTokens) {
          budgetExhausted = true;
          break;
        }

        const batch = request.personas.slice(offset, offset + maxConcurrency);
        const remainingBudget = Math.max(32, maxTotalTokens - currentTokens);
        const perTurnCap = Math.min(
          maxTokensPerTurn,
          Math.max(32, Math.floor(remainingBudget / batch.length)),
        );

        const batchResults = await Promise.all(
          batch.map(async (persona): Promise<DebateTurn> => {
            const messages = buildPersonaMessages({
              topic,
              context: request.context,
              persona,
              roundNumber,
              totalRounds: requestedRounds,
              priorRounds: rounds,
            });
            const response = await this.#llmCaller(
              {
                modelId: persona.modelId,
                messages,
                maxTokens: perTurnCap,
                temperature: request.temperature ?? 0.6,
                responseFormat: "text",
              },
              request.signal,
            );
            const promptTokens =
              response.promptTokens ??
              messages.reduce(
                (acc, msg) => acc + estimateTokenCount(msg.content),
                0,
              );
            const completionTokens =
              response.completionTokens ?? estimateTokenCount(response.content);

            return {
              turnId: this.#createId(),
              round: roundNumber,
              personaId: persona.id,
              personaName: persona.name,
              roleLabel: persona.roleLabel,
              modelId: response.modelId,
              content: response.content.trim(),
              promptTokens,
              completionTokens,
              latencyMs: response.latencyMs,
              createdAt: this.#now().toISOString(),
            };
          }),
        );

        for (const turn of batchResults) {
          roundTurns.push(turn);
          totalPromptTokens += turn.promptTokens;
          totalCompletionTokens += turn.completionTokens;
          request.onEvent?.({
            kind: "turn_completed",
            debateId,
            turn,
            totalTokensUsed: totalPromptTokens + totalCompletionTokens,
          });
        }

        if (totalPromptTokens + totalCompletionTokens >= maxTotalTokens) {
          budgetExhausted = true;
          break;
        }
      }

      if (roundTurns.length > 0) {
        rounds.push({ roundNumber, turns: roundTurns });
      }
      if (budgetExhausted) {
        break;
      }
    }

    throwIfAborted(request.signal);
    request.onEvent?.({
      kind: "synthesis_started",
      debateId,
      moderatorModelId,
    });

    const moderatorMessages = buildModeratorMessages({
      topic,
      context: request.context,
      personas: request.personas,
      rounds,
    });
    const synthesisResponse = await this.#llmCaller(
      {
        modelId: moderatorModelId,
        messages: moderatorMessages,
        maxTokens: maxSynthesisTokens,
        temperature: 0.2,
        responseFormat: "json_object",
      },
      request.signal,
    );

    const synthPromptTokens =
      synthesisResponse.promptTokens ??
      moderatorMessages.reduce(
        (acc, msg) => acc + estimateTokenCount(msg.content),
        0,
      );
    const synthCompletionTokens =
      synthesisResponse.completionTokens ??
      estimateTokenCount(synthesisResponse.content);
    totalPromptTokens += synthPromptTokens;
    totalCompletionTokens += synthCompletionTokens;

    const synthesis = parseDebateSynthesis(synthesisResponse.content);
    const completedAt = this.#now().toISOString();
    const totalTokens = totalPromptTokens + totalCompletionTokens;

    request.onEvent?.({
      kind: "debate_completed",
      debateId,
      budgetExhausted,
      totalTokensUsed: totalTokens,
    });

    this.#logger.log("info", "local_arena.debate_completed", {
      debate_id: debateId,
      completed_rounds: rounds.length,
      total_tokens: totalTokens,
      budget_exhausted: budgetExhausted,
      synthesis_parse_mode: synthesis.parseMode,
    });

    return {
      debateId,
      topic,
      ...(request.context !== undefined ? { context: request.context } : {}),
      personas: [...request.personas],
      moderatorModelId,
      requestedRounds,
      completedRounds: rounds.length,
      rounds,
      synthesis,
      totalPromptTokens,
      totalCompletionTokens,
      totalTokens,
      budgetExhausted,
      startedAt,
      completedAt,
    };
  }
}
