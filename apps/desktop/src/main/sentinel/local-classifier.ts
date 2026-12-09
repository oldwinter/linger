import { randomUUID } from "node:crypto";

import { z } from "zod";

import {
  resolveLoopbackModelId,
  resolveLoopbackOmlxRuntime,
} from "../screen-recall/loopback-model-discovery.js";
import {
  evaluateDeterministicFilter,
  FrequencyWindowTracker,
  renderCandidatePrompt,
} from "./rule-compiler.js";
import {
  assertLoopbackUrl,
  LoopbackEndpointError,
  type CandidateMatch,
  type ClassificationModelOutput,
  type CompiledRule,
  type EvaluationOutcome,
  type QuietHoursConfig,
  type SentinelConfig,
  type SentinelEvent,
  type SentinelTriggerRecord,
} from "./types.js";

const modelOutputSchema = z.object({
  decision: z.enum(["ignore", "quick_note_prompt", "wake_another_me"]),
  confidence: z.number().min(0).max(1),
  suggestedAction: z.string().trim().max(240).default(""),
  reason: z.string().trim().max(240).default(""),
});

export interface ModelClassificationRequest {
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly timeoutMs: number;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly event: SentinelEvent;
  readonly match: CandidateMatch;
  readonly signal?: AbortSignal;
}

export type LocalModelClassifierFn = (
  request: ModelClassificationRequest,
) => Promise<ClassificationModelOutput>;

export interface LoopbackChatClientOptions {
  readonly fetchFn?: typeof fetch;
  readonly apiKey?: string;
  readonly descriptorFile?: string;
  readonly env?: NodeJS.ProcessEnv;
}

const HOUR_MS = 60 * 60 * 1000;
const MAX_CLASSIFIER_RESPONSE_BYTES = 256 * 1024; // 256 KiB
const MAX_COOLDOWN_ENTRIES = 512;

async function readBoundedJsonResponse<T>(
  response: Response,
  maxBytes: number,
): Promise<T> {
  const declaredLen = response.headers?.get?.("content-length");
  if (declaredLen !== null && declaredLen !== undefined) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new Error(
        `Local classifier response exceeds ${maxBytes} byte limit`,
      );
    }
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(
            `Local classifier response exceeds ${maxBytes} byte limit`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return JSON.parse(text) as T;
  }

  if (typeof response.text === "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(
        `Local classifier response exceeds ${maxBytes} byte limit`,
      );
    }
    return JSON.parse(text) as T;
  }

  const parsed = (await response.json()) as T;
  if (Buffer.byteLength(JSON.stringify(parsed) ?? "", "utf8") > maxBytes) {
    throw new Error(`Local classifier response exceeds ${maxBytes} byte limit`);
  }
  return parsed;
}

function parseMinutesOfDay(hhmm: string): number {
  const [hoursText, minutesText] = hhmm.split(":");
  const hours = Number(hoursText);
  const minutes = Number(minutesText);
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return 0;
  }
  return hours * 60 + minutes;
}

/**
 * Reports whether `now` falls inside the configured local quiet-hours window.
 * Supports both same-day windows (e.g. 13:00-15:00) and overnight spans (e.g. 22:00-08:00).
 */
export function isWithinQuietHours(
  now: Date,
  quietHours: QuietHoursConfig,
): boolean {
  if (!quietHours.enabled) return false;
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const startMinutes = parseMinutesOfDay(quietHours.start);
  const endMinutes = parseMinutesOfDay(quietHours.end);
  if (startMinutes === endMinutes) return false;
  if (startMinutes < endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes < endMinutes;
  }
  return currentMinutes >= startMinutes || currentMinutes < endMinutes;
}

/**
 * Extracts and validates the strict JSON decision object from raw small-model
 * output (tolerable of markdown code fences around the JSON payload).
 * Fails closed to `ignore` if the output is malformed.
 */
export function parseStrictClassificationJson(
  rawText: string,
): ClassificationModelOutput {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced ? fenced[1]! : trimmed;
  const firstBrace = body.indexOf("{");
  const lastBrace = body.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    return {
      decision: "ignore",
      confidence: 0,
      suggestedAction: "",
      reason: "Model response contained no JSON object",
    };
  }
  try {
    const parsed: unknown = JSON.parse(body.slice(firstBrace, lastBrace + 1));
    const validated = modelOutputSchema.safeParse(parsed);
    if (!validated.success) {
      return {
        decision: "ignore",
        confidence: 0,
        suggestedAction: "",
        reason: "Model JSON failed schema validation",
      };
    }
    return validated.data;
  } catch {
    return {
      decision: "ignore",
      confidence: 0,
      suggestedAction: "",
      reason: "Model response was not valid JSON",
    };
  }
}

interface ChatCompletionResponseShape {
  readonly choices?: readonly {
    readonly message?: { readonly content?: unknown };
  }[];
}

/**
 * Creates a strictly loopback-enforced OpenAI-compatible local classifier
 * client for 0.5B-1.5B models. Any non-loopback endpoint throws
 * `LoopbackEndpointError` before a network call can occur.
 */
export function createLoopbackModelClassifier(
  options: LoopbackChatClientOptions = {},
): LocalModelClassifierFn {
  const fetchImpl = options.fetchFn ?? fetch;

  return async (
    request: ModelClassificationRequest,
  ): Promise<ClassificationModelOutput> => {
    const validatedUrl = assertLoopbackUrl(request.endpointUrl);
    request.signal?.throwIfAborted();
    const runtime = resolveLoopbackOmlxRuntime({
      endpointUrl: validatedUrl,
      apiKey: options.apiKey,
      descriptorFile: options.descriptorFile,
      env: options.env,
    });
    const url = assertLoopbackUrl(runtime.endpointUrl.toString());
    const resolvedModelId = await resolveLoopbackModelId({
      endpointUrl: url,
      configuredModelId: request.modelId,
      fetchFn: fetchImpl,
      apiKey: runtime.apiKey,
      descriptorModelId: runtime.decisionModel ?? runtime.chatModel,
      signal: request.signal,
    });
    request.signal?.throwIfAborted();
    const signal = request.signal
      ? AbortSignal.any([
          AbortSignal.timeout(request.timeoutMs),
          request.signal,
        ])
      : AbortSignal.timeout(request.timeoutMs);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      "X-oMLX-Cache-Store": "off",
    };
    if (runtime.apiKey) {
      headers.authorization = `Bearer ${runtime.apiKey}`;
    }
    const response = await fetchImpl(url.toString(), {
      method: "POST",
      headers,
      redirect: "error",
      signal,
      body: JSON.stringify({
        model: resolvedModelId,
        temperature: 0,
        max_tokens: 160,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: request.systemPrompt },
          { role: "user", content: request.userPrompt },
        ],
      }),
    });

    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel?.().catch(() => undefined);
      throw new LoopbackEndpointError(
        url.toString(),
        `HTTP redirect (${response.status}) blocked for loopback-only traffic`,
      );
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      return {
        decision: "ignore",
        confidence: 0,
        suggestedAction: "",
        reason: `Local classifier HTTP ${response.status}`,
      };
    }

    const payload = await readBoundedJsonResponse<ChatCompletionResponseShape>(
      response,
      MAX_CLASSIFIER_RESPONSE_BYTES,
    );
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      return {
        decision: "ignore",
        confidence: 0,
        suggestedAction: "",
        reason: "Local classifier returned empty content",
      };
    }
    return parseStrictClassificationJson(content);
  };
}

export interface AmbientClassifierOptions {
  readonly modelClassifier?: LocalModelClassifierFn;
  readonly now?: () => number;
}

/**
 * 2-stage local Ambient Sentinel classifier:
 *  - Stage 1: sub-millisecond deterministic pre-filter drops >95% noise.
 *  - Guardrails: quiet hours, per-rule cooldowns, and hourly/gap rate limits.
 *  - Stage 2: loopback-only small local model emits strict JSON decision.
 */
export class AmbientClassifier {
  readonly #modelClassifier: LocalModelClassifierFn;
  readonly #now: () => number;
  readonly #frequencyTracker = new FrequencyWindowTracker();
  readonly #ruleCooldownUntil = new Map<string, number>();
  readonly #triggerTimestamps: number[] = [];
  #lastTriggerMs = 0;

  constructor(options: AmbientClassifierOptions = {}) {
    this.#modelClassifier =
      options.modelClassifier ?? createLoopbackModelClassifier();
    this.#now = options.now ?? (() => Date.now());
  }

  async evaluate(
    event: SentinelEvent,
    rules: readonly CompiledRule[],
    config: SentinelConfig,
    signal?: AbortSignal,
  ): Promise<EvaluationOutcome> {
    const startNs = process.hrtime.bigint();
    const nowMs = this.#now();
    const candidates = evaluateDeterministicFilter(
      event,
      rules,
      this.#frequencyTracker,
      nowMs,
    );
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

    if (candidates.length === 0) {
      return { kind: "dropped_prefilter", elapsedMs };
    }

    const bestMatch = candidates[0]!;
    if (isWithinQuietHours(new Date(nowMs), config.quietHours)) {
      return {
        kind: "suppressed_quiet_hours",
        matchedRuleId: bestMatch.rule.id,
      };
    }

    const cooldownExpiry = this.#ruleCooldownUntil.get(bestMatch.rule.id) ?? 0;
    if (nowMs < cooldownExpiry) {
      return {
        kind: "suppressed_cooldown",
        matchedRuleId: bestMatch.rule.id,
        retryAfterMs: cooldownExpiry - nowMs,
      };
    }

    if (this.#isRateLimited(nowMs, config)) {
      return {
        kind: "suppressed_rate_limit",
        matchedRuleId: bestMatch.rule.id,
      };
    }

    // Validate loopback endpoint before invoking even an injected classifier.
    assertLoopbackUrl(config.localModelUrl);

    const userPrompt = renderCandidatePrompt(event, bestMatch);
    let modelResult: ClassificationModelOutput;
    try {
      modelResult = await this.#modelClassifier({
        endpointUrl: config.localModelUrl,
        modelId: config.localModelId,
        timeoutMs: config.modelTimeoutMs,
        systemPrompt: bestMatch.rule.systemPrompt,
        userPrompt,
        event,
        match: bestMatch,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      return {
        kind: "ignored_by_model",
        matchedRuleId: bestMatch.rule.id,
        confidence: 0,
        reason:
          error instanceof Error
            ? `Local model error: ${error.message}`
            : "Local model unavailable",
      };
    }

    if (
      modelResult.decision === "ignore" ||
      modelResult.confidence < config.confidenceThreshold
    ) {
      return {
        kind: "ignored_by_model",
        matchedRuleId: bestMatch.rule.id,
        confidence: modelResult.confidence,
        reason:
          modelResult.reason ||
          (modelResult.decision === "ignore"
            ? "Classifier chose ignore"
            : `Confidence ${modelResult.confidence.toFixed(2)} below threshold ${config.confidenceThreshold.toFixed(2)}`),
      };
    }

    this.#ruleCooldownUntil.set(
      bestMatch.rule.id,
      nowMs + bestMatch.rule.cooldownMs,
    );
    this.#pruneCooldowns(nowMs);
    this.#lastTriggerMs = nowMs;
    this.#triggerTimestamps.push(nowMs);

    // Prevent untrusted-data prompt injection from escalating a passive
    // quick_note_prompt rule into waking an autonomous Agent.
    const effectiveDecision =
      bestMatch.rule.preferredAction === "quick_note_prompt" &&
      modelResult.decision === "wake_another_me"
        ? "quick_note_prompt"
        : modelResult.decision;

    const trigger: SentinelTriggerRecord = {
      id: randomUUID(),
      createdAt: new Date(nowMs).toISOString(),
      source: event.source,
      ruleId: bestMatch.rule.id,
      ruleName: bestMatch.rule.name,
      decision: effectiveDecision,
      confidence: modelResult.confidence,
      summary: event.summary,
      suggestedAction:
        modelResult.suggestedAction ||
        (effectiveDecision === "quick_note_prompt"
          ? "Save summary to Quick Note"
          : "Ask Another Me to follow up"),
      reason: modelResult.reason || "Matched compiled ambient rule",
      matchedSignals: bestMatch.matchedSignals,
      status: "pending",
    };

    return { kind: "triggered", trigger };
  }

  resetState(): void {
    this.#frequencyTracker.clear();
    this.#ruleCooldownUntil.clear();
    this.#triggerTimestamps.length = 0;
    this.#lastTriggerMs = 0;
  }

  #pruneCooldowns(nowMs: number): void {
    if (this.#ruleCooldownUntil.size <= MAX_COOLDOWN_ENTRIES) return;
    for (const [ruleId, expiry] of this.#ruleCooldownUntil) {
      if (expiry <= nowMs) {
        this.#ruleCooldownUntil.delete(ruleId);
      }
    }
    while (this.#ruleCooldownUntil.size > MAX_COOLDOWN_ENTRIES) {
      const oldestKey = this.#ruleCooldownUntil.keys().next().value;
      if (oldestKey === undefined) break;
      this.#ruleCooldownUntil.delete(oldestKey);
    }
  }

  #isRateLimited(nowMs: number, config: SentinelConfig): boolean {
    if (
      this.#lastTriggerMs > 0 &&
      config.minTriggerGapMs > 0 &&
      nowMs - this.#lastTriggerMs < config.minTriggerGapMs
    ) {
      return true;
    }
    const cutoff = nowMs - HOUR_MS;
    while (
      this.#triggerTimestamps.length > 0 &&
      this.#triggerTimestamps[0]! < cutoff
    ) {
      this.#triggerTimestamps.shift();
    }
    return this.#triggerTimestamps.length >= config.maxTriggersPerHour;
  }
}
