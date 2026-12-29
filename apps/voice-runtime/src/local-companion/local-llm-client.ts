import type { JsonLogger } from "@linger/service-kit/node";
import { z } from "zod";

import {
  assertLoopbackEndpoint,
  createVoiceCompanionLogger,
  fetchLoopbackWithLimit,
  normalizeLoopbackChatCompletionsUrl,
  normalizeLoopbackModelsUrl,
  parseSafeJson,
  sanitizeErrorForLog,
  VoiceCompanionError,
} from "./loopback.js";
import {
  classifyOmlxDescriptorProvider,
  CompanionOmlxTargetResolver,
  hasCompanionControlChars,
  normalizeOptionalSecretOrId,
  resolveCompanionEnvEndpointUrl,
  resolveCompanionUrlSource,
  type OmlxDescriptorProviderClassification,
} from "./omlx-descriptor-cache.js";

export {
  classifyOmlxDescriptorProvider,
  type OmlxDescriptorProviderClassification,
};

const MAX_LLM_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODELS_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_MODELS_CACHE_TTL_MS = 30_000;
const MODEL_DISCOVERY_TIMEOUT_MS = 3_000;

const NON_CHAT_MODEL_ID_PATTERN =
  /(?:^|[-_/.:])(?:embed|embedding|embeddings|bge|rerank|reranker|whisper|sensevoice|kokoro|parakeet|tts|asr|flux|wan2|sdxl|stable-diffusion)(?:$|[-_/.:])/iu;

const openAiModelsResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
    }),
  ),
});

function isAutoModelSentinel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  return normalized === "" || normalized === "default" || normalized === "auto";
}

function normalizeOmlxWireModelId(servedId: string): string {
  const trimmed = servedId.trim();
  if (!trimmed) return "";
  return trimmed
    .replaceAll("/", "--")
    .replaceAll(/[^A-Za-z0-9._:-]+/gu, "-")
    .replace(/^[._:-]+/u, "")
    .slice(0, 160);
}

function stripPiProviderPrefix(rawModelId: string): string {
  const trimmed = rawModelId.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0) return trimmed;
  const prefix = trimmed.slice(0, slashIndex).toLowerCase();
  if (prefix.startsWith("omlx-") || prefix.startsWith("localmodels-lib-")) {
    const rest = trimmed.slice(slashIndex + 1).trim();
    if (rest) return rest;
  }
  return trimmed;
}

function selectPreferredChatModelId(
  models: readonly { readonly id: string }[],
): string | undefined {
  let firstNonEmpty: string | undefined;
  for (const entry of models) {
    const id = entry.id.trim();
    if (!id) continue;
    if (firstNonEmpty === undefined) {
      firstNonEmpty = id;
    }
    if (!NON_CHAT_MODEL_ID_PATTERN.test(id)) {
      return id;
    }
  }
  return firstNonEmpty;
}

export interface LocalJsonLlmClient {
  readonly endpointUrl: string;
  completeJson(input: {
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
  }): Promise<string>;
}

export interface HttpLoopbackLlmClientOptions {
  readonly endpointUrl?: string;
  readonly urlSource?: "managed" | "explicit";
  readonly hasExplicitUrlOverride?: boolean;
  readonly model: string;
  readonly apiKey?: string;
  readonly descriptorFile?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly modelsCacheTtlMs?: number;
  readonly now?: () => number;
  readonly logger?: JsonLogger;
}

/**
 * Loopback-only OpenAI-compatible local LLM client for offline script
 * generation and live meeting coach enrichment.
 */
export class HttpLoopbackLlmClient implements LocalJsonLlmClient {
  readonly endpointUrl: string;
  readonly #targetResolver: CompanionOmlxTargetResolver;
  readonly #model: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  readonly #modelsCacheTtlMs: number;
  readonly #now: () => number;
  readonly #logger: JsonLogger;
  #discoveredModels: {
    readonly generation: number;
    readonly endpointUrl: string;
    readonly models: readonly string[];
    readonly expiresAtMs: number;
  } | null = null;

  constructor(options: HttpLoopbackLlmClientOptions) {
    const env = options.env ?? process.env;
    const rawEndpointUrl =
      options.endpointUrl !== undefined
        ? options.endpointUrl
        : resolveCompanionEnvEndpointUrl(env);
    const validated = assertLoopbackEndpoint(rawEndpointUrl, {
      label: "local LLM endpoint",
    });
    this.endpointUrl = validated.toString().replace(/\/$/u, "");
    const configuredCompletionUrl = normalizeLoopbackChatCompletionsUrl(
      this.endpointUrl,
      { label: "local LLM endpoint" },
    );
    const descriptorFile = options.descriptorFile?.trim() || undefined;
    const urlSource = resolveCompanionUrlSource({
      explicitSource: options.urlSource,
      hasExplicitUrlOverride: options.hasExplicitUrlOverride,
      hadEndpointOption: options.endpointUrl !== undefined,
      configuredCompletionUrl,
      descriptorFile,
      env,
    });
    this.#model = options.model;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#modelsCacheTtlMs =
      options.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#logger = options.logger ?? createVoiceCompanionLogger("local-llm");
    this.#targetResolver = new CompanionOmlxTargetResolver({
      configuredCompletionUrl,
      urlSource,
      explicitApiKey: normalizeOptionalSecretOrId(options.apiKey),
      descriptorFile,
      env,
      now: this.#now,
      onGenerationInvalidate: () => {
        this.#discoveredModels = null;
      },
    });
  }

  async #fetchModels(
    completionUrl: string,
    apiKey: string | undefined,
    descriptorGeneration: number,
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    const nowMs = this.#now();
    if (
      this.#discoveredModels !== null &&
      this.#discoveredModels.generation === descriptorGeneration &&
      this.#discoveredModels.endpointUrl === completionUrl &&
      this.#discoveredModels.expiresAtMs > nowMs
    ) {
      return this.#discoveredModels.models;
    }
    this.#targetResolver.resolveRuntimeTarget(true);
    const modelsUrl = normalizeLoopbackModelsUrl(completionUrl, {
      label: "local LLM models endpoint",
    });
    const headers: Record<string, string> = {
      accept: "application/json",
      "X-oMLX-Cache-Store": "off",
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }
    try {
      const { response, body } = await fetchLoopbackWithLimit({
        url: modelsUrl,
        label: "local LLM models endpoint",
        errorCode: "local_llm_failed",
        init: {
          method: "GET",
          headers,
        },
        fetchImpl: this.#fetchImpl,
        timeoutMs: Math.min(MODEL_DISCOVERY_TIMEOUT_MS, this.#timeoutMs),
        maxResponseBytes: MAX_MODELS_RESPONSE_BYTES,
        callerSignal: signal,
      });
      if (response.ok) {
        const parsedJson = parseSafeJson(body.toString("utf8"), {
          code: "local_llm_failed",
          message: "Local LLM models list returned invalid JSON.",
        });
        const validated = openAiModelsResponseSchema.safeParse(parsedJson);
        if (validated.success) {
          const models = validated.data.data
            .map((entry) => entry.id.trim())
            .filter((id) => id.length > 0 && !hasCompanionControlChars(id));
          if (models.length > 0) {
            const liveTarget = this.#targetResolver.resolveRuntimeTarget(true);
            if (
              liveTarget.descriptorGeneration !== descriptorGeneration ||
              liveTarget.completionUrl !== completionUrl
            ) {
              return [];
            }
            this.#discoveredModels = {
              generation: descriptorGeneration,
              endpointUrl: completionUrl,
              models,
              expiresAtMs: nowMs + this.#modelsCacheTtlMs,
            };
            return models;
          }
        }
      }
    } catch (error) {
      if (
        error instanceof VoiceCompanionError &&
        (error.code === "privacy_non_loopback_endpoint" ||
          (error.code === "local_llm_failed" && error.statusCode === 503))
      ) {
        throw error;
      }
      if (signal?.aborted) {
        throw error;
      }
      this.#logger.log("debug", "voice_companion.local_llm_models_fallback", {
        error: sanitizeErrorForLog(error),
      });
    }
    return [];
  }

  async #resolveModelId(
    completionUrl: string,
    apiKey: string | undefined,
    descriptorChatModel: string | undefined,
    descriptorGeneration: number,
    signal?: AbortSignal,
  ): Promise<{
    readonly modelId: string;
    readonly autoDiscovered: boolean;
  }> {
    const candidate = stripPiProviderPrefix(this.#model);
    const autoSentinel = isAutoModelSentinel(candidate);
    if (descriptorChatModel) {
      if (autoSentinel) {
        return { modelId: descriptorChatModel, autoDiscovered: false };
      }
      if (
        candidate === descriptorChatModel ||
        normalizeOmlxWireModelId(descriptorChatModel) === candidate
      ) {
        return { modelId: descriptorChatModel, autoDiscovered: false };
      }
    }

    const looksLikeWireId = candidate.includes("--");
    if (!autoSentinel && !looksLikeWireId) {
      return { modelId: candidate, autoDiscovered: false };
    }

    const models = await this.#fetchModels(
      completionUrl,
      apiKey,
      descriptorGeneration,
      signal,
    );
    if (models.length > 0) {
      if (autoSentinel) {
        const picked = selectPreferredChatModelId(models.map((id) => ({ id })));
        if (picked) {
          return { modelId: picked, autoDiscovered: true };
        }
      } else {
        for (const served of models) {
          if (served === candidate) {
            return { modelId: served, autoDiscovered: true };
          }
        }
        for (const served of models) {
          if (normalizeOmlxWireModelId(served) === candidate) {
            return { modelId: served, autoDiscovered: true };
          }
        }
      }
    }
    return {
      modelId: candidate || "default",
      autoDiscovered: false,
    };
  }

  async completeJson(input: {
    readonly systemPrompt: string;
    readonly userPrompt: string;
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly signal?: AbortSignal;
  }): Promise<string> {
    let target = this.#targetResolver.resolveRuntimeTarget(false);
    let resolved = await this.#resolveModelId(
      target.completionUrl,
      target.apiKey,
      target.descriptorChatModel,
      target.descriptorGeneration,
      input.signal,
    );

    const postDiscoveryTarget = this.#targetResolver.resolveRuntimeTarget(true);
    if (
      postDiscoveryTarget.descriptorGeneration !== target.descriptorGeneration
    ) {
      target = postDiscoveryTarget;
      resolved = await this.#resolveModelId(
        target.completionUrl,
        target.apiKey,
        target.descriptorChatModel,
        target.descriptorGeneration,
        input.signal,
      );
      target = this.#targetResolver.resolveRuntimeTarget(true);
    } else {
      target = postDiscoveryTarget;
    }

    const { completionUrl, apiKey } = target;
    const { modelId, autoDiscovered } = resolved;

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "X-oMLX-Cache-Store": "off",
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const { response, body } = await fetchLoopbackWithLimit({
      url: completionUrl,
      label: "local LLM endpoint",
      errorCode: "local_llm_failed",
      init: {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: modelId,
          temperature: input.temperature ?? 0.3,
          max_tokens: input.maxTokens ?? 1_600,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
        }),
      },
      fetchImpl: this.#fetchImpl,
      timeoutMs: this.#timeoutMs,
      maxResponseBytes: MAX_LLM_RESPONSE_BYTES,
      callerSignal: input.signal,
    });

    if (!response.ok) {
      if (
        autoDiscovered &&
        (response.status === 400 || response.status === 404)
      ) {
        // Clear stale auto-discovered model cache so model swaps in oMLX
        // self-heal on the next request.
        this.#discoveredModels = null;
      }
      this.#logger.log("warn", "voice_companion.local_llm_http_error", {
        status: response.status,
      });
      throw new VoiceCompanionError({
        code: "local_llm_failed",
        message: `Local LLM returned HTTP ${response.status}.`,
        details: { status: response.status },
      });
    }

    const data = parseSafeJson(body.toString("utf8"), {
      code: "local_llm_failed",
      message: "Local LLM returned invalid JSON.",
    });
    const parsed = z
      .object({
        choices: z
          .array(
            z.object({
              message: z.object({
                content: z.string(),
              }),
            }),
          )
          .min(1),
      })
      .safeParse(data);
    if (!parsed.success) {
      throw new VoiceCompanionError({
        code: "local_llm_failed",
        message: "Local LLM returned an unexpected response envelope.",
      });
    }
    return parsed.data.choices[0]?.message.content ?? "";
  }
}
