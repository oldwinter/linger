import { readFileSync } from "node:fs";

const rawConfig = JSON.parse(
  readFileSync(new URL("./structured.json", import.meta.url), "utf8"),
);
const isPlainObject =
  rawConfig !== null &&
  typeof rawConfig === "object" &&
  !Array.isArray(rawConfig);
const isEnvelope =
  isPlainObject &&
  (Object.keys(rawConfig).length === 0 ||
    "schema" in rawConfig ||
    "messages" in rawConfig ||
    "reasoning_budget_tokens" in rawConfig ||
    "temperature" in rawConfig ||
    "max_tokens" in rawConfig ||
    "disable_thinking" in rawConfig);
const {
  schema,
  messages,
  reasoning_budget_tokens: budget,
  temperature,
  max_tokens: maxTokens,
  disable_thinking: disableThinking,
} = isEnvelope ? rawConfig : { schema: rawConfig };
const omlxCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;

const FIXED_TEMPERATURE_MODEL_RE =
  /(?:^|[/:])(?:o1|o3|o4|gpt-5|deepseek-reasoner|deepseek-v3-thinking|gemini-2\.0-flash-thinking|claude-3[-_.]7-sonnet|claude-(?:sonnet|opus|haiku)-4|claude-5)(?:[-_.\s:]|$)/iu;

const CLAUDE_MODEL_RE = /(?:^|[/:])claude(?:[-_.\s:]|$)/iu;

function isClaudeTemperatureBlocked(payload, payloadModel, requestedTemp) {
  if (!CLAUDE_MODEL_RE.test(payloadModel)) return false;
  if (typeof requestedTemp === "number" && requestedTemp > 1.0) {
    return true;
  }
  const thinkingType =
    payload.thinking && typeof payload.thinking === "object"
      ? String(payload.thinking.type ?? "").toLowerCase()
      : "";
  if (thinkingType === "enabled" || thinkingType === "adaptive") {
    return true;
  }
  if (typeof budget === "number" && budget > 0) {
    return true;
  }
  const effort =
    typeof payload.reasoning_effort === "string"
      ? payload.reasoning_effort.trim().toLowerCase()
      : "";
  if (effort && effort !== "none" && effort !== "off") {
    return true;
  }
  return false;
}

export default function registerStructuredOutputExtension(pi) {
  if (omlxCacheStoreOff) {
    pi.on("before_provider_headers", (event) => {
      if (event?.headers && typeof event.headers === "object") {
        event.headers["X-oMLX-Cache-Store"] = "off";
      }
    });
  }
  let warmup;
  pi.on("before_provider_request", (event) => {
    warmup = undefined;
    if (!event?.payload || typeof event.payload !== "object") {
      return undefined;
    }
    const payloadModel =
      typeof event.payload.model === "string" ? event.payload.model : "";
    const temperatureBlocked =
      FIXED_TEMPERATURE_MODEL_RE.test(payloadModel) ||
      isClaudeTemperatureBlocked(event.payload, payloadModel, temperature);
    const allowTemperature =
      typeof temperature === "number" &&
      Number.isFinite(temperature) &&
      !temperatureBlocked;
    const nextPayload = {
      ...event.payload,
      ...(messages ? { messages } : {}),
      ...(budget ? { reasoning_budget_tokens: budget } : {}),
      ...(allowTemperature ? { temperature } : {}),
    };
    if (temperatureBlocked) {
      delete nextPayload.temperature;
    }
    // Emit only a single token-cap field (matching whichever key the provider
    // payload already uses) clamped to the minimum of all positive ceilings so
    // an existing lower max_tokens or max_completion_tokens is never raised.
    if (
      typeof maxTokens === "number" &&
      Number.isFinite(maxTokens) &&
      maxTokens > 0
    ) {
      const cap = Math.trunc(maxTokens);
      const existingCompletion =
        typeof nextPayload.max_completion_tokens === "number" &&
        Number.isFinite(nextPayload.max_completion_tokens) &&
        nextPayload.max_completion_tokens > 0
          ? Math.trunc(nextPayload.max_completion_tokens)
          : undefined;
      const existingMax =
        typeof nextPayload.max_tokens === "number" &&
        Number.isFinite(nextPayload.max_tokens) &&
        nextPayload.max_tokens > 0
          ? Math.trunc(nextPayload.max_tokens)
          : undefined;
      let clamped = cap;
      if (existingCompletion !== undefined && existingCompletion < clamped) {
        clamped = existingCompletion;
      }
      if (existingMax !== undefined && existingMax < clamped) {
        clamped = existingMax;
      }
      if (existingCompletion !== undefined) {
        nextPayload.max_completion_tokens = clamped;
        delete nextPayload.max_tokens;
      } else {
        nextPayload.max_tokens = clamped;
        delete nextPayload.max_completion_tokens;
      }
    }
    if (disableThinking === true) {
      const existingKwargs =
        nextPayload.chat_template_kwargs &&
        typeof nextPayload.chat_template_kwargs === "object" &&
        !Array.isArray(nextPayload.chat_template_kwargs)
          ? nextPayload.chat_template_kwargs
          : {};
      nextPayload.chat_template_kwargs = {
        ...existingKwargs,
        enable_thinking: false,
      };
      nextPayload.enable_thinking = false;
      delete nextPayload.reasoning_effort;
    }
    // A warm-up only needs the model to read the prompt. It starts this
    // process, so its request is the first one. The environment holds the mark
    // because Pi reloads this module for every new session.
    if (process.env.LINGER_PI_WARMUP_READ_ONLY === "1") {
      delete process.env.LINGER_PI_WARMUP_READ_ONLY;
      delete nextPayload.max_completion_tokens;
      nextPayload.max_tokens = 1;
      warmup = "capped";
    }
    if (schema && typeof schema === "object") {
      nextPayload.response_format = {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema,
        },
      };
    }
    return nextPayload;
  });

  // Pi can mistake a length stop below the model's output limit for context
  // overflow. Only the intentional one-token stop should skip its retry.
  pi.on("message_end", ({ message }) => {
    if (warmup !== "capped" || message?.role !== "assistant") return;
    warmup =
      message.stopReason === "length" && message.usage?.output === 1
        ? "truncated"
        : undefined;
  });
  pi.on("session_before_compact", ({ reason, willRetry }) => {
    if (warmup === "truncated" && reason === "overflow" && willRetry) {
      warmup = undefined;
      return { cancel: true };
    }
    return undefined;
  });
  pi.on("agent_settled", () => {
    warmup = undefined;
    // A warm-up can settle without a request. Its mark must not cap a real turn.
    delete process.env.LINGER_PI_WARMUP_READ_ONLY;
  });
}
