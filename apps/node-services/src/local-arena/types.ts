import { isRecord } from "@linger/service-kit";

export type LocalLlmRole = "system" | "user" | "assistant";

export interface LocalLlmMessage {
  readonly role: LocalLlmRole;
  readonly content: string;
}

export interface LocalLlmRequest {
  readonly modelId: string;
  readonly messages: readonly LocalLlmMessage[];
  readonly maxTokens: number;
  readonly temperature?: number;
  readonly responseFormat?: "text" | "json_object";
}

export interface LocalLlmResponse {
  readonly content: string;
  readonly modelId: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly latencyMs: number;
}

export type LocalLlmCaller = (
  request: LocalLlmRequest,
  signal?: AbortSignal,
) => Promise<LocalLlmResponse>;

export interface LoopbackLlmCallerOptions {
  /** Base URL of the local OpenAI-compatible runtime (loopback only). */
  readonly baseUrl: string;
  /** Optional custom fetch implementation for testing. */
  readonly fetchImpl?: typeof fetch;
  /** Optional clock override in ms for deterministic latency measurement. */
  readonly nowMs?: () => number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Ensures a model endpoint points strictly to loopback so local arena workloads
 * never accidentally incur paid remote API calls or leak private notes.
 */
export function assertLoopbackUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid local model endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Local model endpoint must use http or https protocol, got ${parsed.protocol}`,
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `Local arena refuses non-loopback endpoint host "${parsed.hostname}"`,
    );
  }
  return parsed;
}

/**
 * Rough token estimator used when a local runtime omits token usage fields,
 * keeping budget enforcement deterministic without external tokenizer deps.
 */
export function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Creates a pluggable OpenAI-compatible local LLM caller locked to loopback.
 */
export function createLoopbackLlmCaller(
  options: LoopbackLlmCallerOptions,
): LocalLlmCaller {
  const baseUrl = assertLoopbackUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const endpointUrl = new URL(
    "v1/chat/completions",
    `${baseUrl.href.replace(/\/+$/u, "")}/`,
  );

  return async function callLoopbackLlm(
    request: LocalLlmRequest,
    signal?: AbortSignal,
  ): Promise<LocalLlmResponse> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError");
    }

    const startedAt = nowMs();
    const body: Record<string, unknown> = {
      model: request.modelId,
      messages: request.messages,
      max_tokens: request.maxTokens,
      stream: false,
    };
    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    }
    if (request.responseFormat === "json_object") {
      body.response_format = { type: "json_object" };
    }

    const response = await fetchImpl(endpointUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      throw new Error(
        `Local model runtime returned HTTP ${String(response.status)} for model ${request.modelId}`,
      );
    }

    const payload: unknown = await response.json();
    if (!isRecord(payload) || !Array.isArray(payload.choices)) {
      throw new Error("Local model runtime returned malformed chat completion");
    }
    const firstChoice = payload.choices[0];
    if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
      throw new Error("Local model runtime returned empty completion choices");
    }
    const rawContent = firstChoice.message.content;
    const content = typeof rawContent === "string" ? rawContent : "";
    const usage = isRecord(payload.usage) ? payload.usage : undefined;
    const latencyMs = Math.max(0, nowMs() - startedAt);

    return {
      content,
      modelId:
        typeof payload.model === "string" && payload.model.length > 0
          ? payload.model
          : request.modelId,
      promptTokens: readOptionalNumber(usage?.prompt_tokens),
      completionTokens: readOptionalNumber(usage?.completion_tokens),
      latencyMs,
    };
  };
}

/**
 * Extracts a JSON object from raw model output, tolerating markdown code fences.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const candidates: string[] = [trimmed];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced?.[1]) {
    candidates.unshift(fenced[1].trim());
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Try next extraction candidate.
    }
  }
  return null;
}

/**
 * Normalizes an AbortSignal check into a standard Error throw.
 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const error = new Error("Operation aborted");
  error.name = "AbortError";
  throw error;
}
