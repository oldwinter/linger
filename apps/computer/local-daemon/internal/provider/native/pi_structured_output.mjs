import { readFileSync } from "node:fs";

const {
  schema,
  messages,
  reasoning_budget_tokens: budget,
  temperature,
  max_tokens: maxTokens,
  disable_thinking: disableThinking,
} = JSON.parse(
  readFileSync(new URL("./structured.json", import.meta.url), "utf8"),
);
const omlxCacheStoreOff = process.env.LINGER_PI_OMLX_CACHE_STORE_OFF === "1";
delete process.env.LINGER_PI_OMLX_CACHE_STORE_OFF;

const FIXED_TEMPERATURE_MODEL_RE =
  /(?:^|[/:])(?:o1|o3|o4|gpt-5|deepseek-reasoner|gemini-2\.0-flash-thinking|claude-opus-4[-_.]7|claude-opus-4[-_.]8|claude-opus-5|claude-5)(?:[-_.\s:]|$)/iu;

const CLAUDE_MODEL_RE = /(?:^|[/:])claude(?:[-_.\s:]|$)/iu;

const HYBRID_THINKING_CLAUDE_RE =
  /(?:^|[/:])(?:claude-3[-_.]7-sonnet|claude-sonnet-4(?:[-_.](?:0|5|6))?|claude-haiku-4[-_.]5|claude-opus-4(?:[-_.](?:0|1|5|6))?)(?:[-_.\s:]|$)/iu;

function isClaudeThinkingEnabled(payload, payloadModel) {
  if (!CLAUDE_MODEL_RE.test(payloadModel)) return false;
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
  if (
    HYBRID_THINKING_CLAUDE_RE.test(payloadModel) &&
    disableThinking !== true &&
    thinkingType !== "disabled"
  ) {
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
  pi.on("before_provider_request", (event) => {
    if (!event?.payload || typeof event.payload !== "object") {
      return undefined;
    }
    const payloadModel =
      typeof event.payload.model === "string" ? event.payload.model : "";
    const temperatureBlocked =
      FIXED_TEMPERATURE_MODEL_RE.test(payloadModel) ||
      isClaudeThinkingEnabled(event.payload, payloadModel);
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
}
