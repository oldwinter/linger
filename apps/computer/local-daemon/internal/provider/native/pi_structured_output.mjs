import { readFileSync } from "node:fs";

const {
  schema,
  messages,
  reasoning_budget_tokens: budget,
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
    return {
      ...event.payload,
      ...(messages ? { messages } : {}),
      ...(budget ? { reasoning_budget_tokens: budget } : {}),
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema,
        },
      },
    };
  });
}
