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
    const nextPayload = {
      ...event.payload,
      ...(messages ? { messages } : {}),
      ...(budget ? { reasoning_budget_tokens: budget } : {}),
      ...(typeof temperature === "number" && Number.isFinite(temperature)
        ? { temperature }
        : {}),
    };
    // Emit only a single token-cap field (matching whichever key the provider
    // payload already uses) and never raise an existing lower ceiling.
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
      if (existingCompletion !== undefined) {
        nextPayload.max_completion_tokens = Math.min(existingCompletion, cap);
        delete nextPayload.max_tokens;
      } else {
        nextPayload.max_tokens =
          existingMax !== undefined ? Math.min(existingMax, cap) : cap;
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
