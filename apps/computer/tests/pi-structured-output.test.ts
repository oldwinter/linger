import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const source = path.resolve(
  import.meta.dirname,
  "../local-daemon/internal/provider/native/pi_structured_output.mjs",
);

type Hook = (event: Record<string, unknown>) => unknown;

let directory = "";

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "pi-structured-"));
  copyFileSync(source, path.join(directory, "pi_structured_output.mjs"));
  writeFileSync(path.join(directory, "structured.json"), '{"type":"object"}');
});

/** Loads the module anew, as Pi does for every session of one process. */
async function loadHooks(session = 1) {
  const file = pathToFileURL(path.join(directory, "pi_structured_output.mjs"));
  const extension = (await import(`${file.href}?session=${session}`)) as {
    default: (pi: { on: (name: string, hook: Hook) => void }) => void;
  };
  const hooks = new Map<string, Hook>();
  extension.default({
    on: (name, hook) => hooks.set(name, hook),
  });
  return (name: string, event: Record<string, unknown> = {}) =>
    hooks.get(name)?.(event);
}

const recovery = { reason: "overflow", willRetry: true };
const lengthStop = {
  role: "assistant",
  stopReason: "length",
  usage: { output: 1 },
};

it("cuts only a warm-up's own request to one output token", async () => {
  vi.stubEnv("LINGER_PI_WARMUP_READ_ONLY", "1");
  const emit = await loadHooks();
  const payload = { messages: [], max_completion_tokens: 8192 };

  const warmup = emit("before_provider_request", { payload });
  expect(warmup).toMatchObject({
    max_tokens: 1,
    response_format: { json_schema: { schema: { type: "object" } } },
  });
  expect(warmup).not.toHaveProperty("max_completion_tokens");

  emit("message_end", { message: lengthStop });
  expect(emit("session_before_compact", recovery)).toEqual({ cancel: true });
  expect(emit("session_before_compact", recovery)).toBeUndefined();
  emit("agent_settled");

  const next = await loadHooks(2);
  const firstTurn = next("before_provider_request", { payload });
  expect(firstTurn).toMatchObject({ max_completion_tokens: 8192 });
  expect(firstTurn).not.toHaveProperty("max_tokens");
  next("message_end", { message: lengthStop });
  expect(next("session_before_compact", recovery)).toBeUndefined();
});

it.each([
  { ...lengthStop, stopReason: "error" },
  { ...lengthStop, usage: { output: 0 } },
])("preserves recovery for unexpected warm-up results %o", async (message) => {
  vi.stubEnv("LINGER_PI_WARMUP_READ_ONLY", "1");
  const emit = await loadHooks();
  emit("before_provider_request", { payload: {} });
  emit("message_end", { message });
  expect(emit("session_before_compact", recovery)).toBeUndefined();
  emit("before_provider_request", { payload: {} });
  emit("message_end", { message: lengthStop });
  expect(emit("session_before_compact", recovery)).toBeUndefined();
});

it("forgets a capped response on settlement even when Pi skips recovery", async () => {
  vi.stubEnv("LINGER_PI_WARMUP_READ_ONLY", "1");
  const emit = await loadHooks();
  emit("before_provider_request", { payload: {} });
  emit("message_end", { message: lengthStop });
  expect(emit("session_before_compact", { reason: "manual" })).toBeUndefined();
  expect(
    emit("session_before_compact", { ...recovery, willRetry: false }),
  ).toBeUndefined();
  emit("agent_settled");
  expect(emit("session_before_compact", recovery)).toBeUndefined();
});

it("does not cap the next session when a warm-up settles without a request", async () => {
  vi.stubEnv("LINGER_PI_WARMUP_READ_ONLY", "1");
  (await loadHooks())("agent_settled");

  const next = await loadHooks(2);
  const payload = { messages: [], max_completion_tokens: 8192 };
  const firstTurn = next("before_provider_request", { payload });
  expect(firstTurn).toMatchObject({ max_completion_tokens: 8192 });
  expect(firstTurn).not.toHaveProperty("max_tokens");
});

it("leaves the output limit alone without a warm-up", async () => {
  vi.stubEnv("LINGER_PI_WARMUP_READ_ONLY", "");
  const emit = await loadHooks();
  expect(
    emit("before_provider_request", {
      payload: { messages: [], max_completion_tokens: 8192 },
    }),
  ).toMatchObject({ max_completion_tokens: 8192 });
  emit("message_end", { message: lengthStop });
  expect(emit("session_before_compact", recovery)).toBeUndefined();
});

it("maintains reasoning_budget* parity, clamps against tighter existing budgets, and strips budgets when disable_thinking is true", async () => {
  // 1. disable_thinking=true removes conflicting budget, effort, and thinking keys.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      disable_thinking: true,
      reasoning_budget_tokens: 1024,
      temperature: 0.7,
      top_p: 0.8,
      top_k: 20,
      min_p: 0,
      presence_penalty: 0.5,
      repetition_penalty: 1.0,
    }),
  );
  const disabledEmit = await loadHooks(10);
  const disabledPayload = disabledEmit("before_provider_request", {
    payload: {
      model: "Qwen3.6-35B-A3B",
      reasoning_effort: "high",
      reasoning_budget: 256,
      thinking_budget_tokens: 512,
      thinking: { type: "enabled", budget_tokens: 1024 },
    },
  }) as Record<string, unknown>;
  expect(disabledPayload).toMatchObject({
    enable_thinking: false,
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0.7,
    top_p: 0.8,
    top_k: 20,
    min_p: 0,
    presence_penalty: 0.5,
    repetition_penalty: 1.0,
  });
  expect(disabledPayload).not.toHaveProperty("reasoning_effort");
  expect(disabledPayload).not.toHaveProperty("reasoning_budget");
  expect(disabledPayload).not.toHaveProperty("reasoning_budget_tokens");
  expect(disabledPayload).not.toHaveProperty("thinking_budget");
  expect(disabledPayload).not.toHaveProperty("thinking_budget_tokens");
  expect(disabledPayload).not.toHaveProperty("thinking");
  expect(disabledPayload).not.toHaveProperty("response_format");

  // 2. Clamps to an existing tighter gear budget (96) on a single key without
  // raising it or emitting duplicate aliases, and skips injection when the
  // incoming payload already disabled thinking.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ reasoning_budget_tokens: 1024 }),
  );
  const budgetEmit = await loadHooks(11);
  const clamped = budgetEmit("before_provider_request", {
    payload: { model: "Qwen3.6-35B-A3B", reasoning_budget: 96 },
  }) as Record<string, unknown>;
  expect(clamped.reasoning_budget).toBe(96);
  expect(clamped).not.toHaveProperty("reasoning_budget_tokens");

  const payloadDisabled = budgetEmit("before_provider_request", {
    payload: { model: "Qwen3.6-35B-A3B", reasoning_effort: "none" },
  }) as Record<string, unknown>;
  expect(payloadDisabled).not.toHaveProperty("reasoning_budget_tokens");
  expect(payloadDisabled).not.toHaveProperty("reasoning_budget");

  // 3. Explicit reasoning_budget_field routes the clamped budget to that key
  // and strips conflicting aliases.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      reasoning_budget: 512,
      reasoning_budget_field: "thinking_budget_tokens",
    }),
  );
  const routedEmit = await loadHooks(12);
  const routed = routedEmit("before_provider_request", {
    payload: { model: "Qwen3.6-35B-A3B", reasoning_budget_tokens: 2048 },
  }) as Record<string, unknown>;
  expect(routed.thinking_budget_tokens).toBe(512);
  expect(routed).not.toHaveProperty("reasoning_budget_tokens");
  expect(routed).not.toHaveProperty("reasoning_budget");

  // 4. Non-positive / invalid budgets and out-of-range sampling params are ignored,
  // and options-only envelopes with top_p do not emit bogus response_format.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      reasoning_budget_tokens: -10,
      temperature: 3.5,
      top_p: 0.95,
      top_k: -1,
      min_p: 1.5,
      presence_penalty: 5,
      repetition_penalty: 0,
    }),
  );
  const sanitizedEmit = await loadHooks(13);
  const sanitized = sanitizedEmit("before_provider_request", {
    payload: { model: "Qwen3.6-35B-A3B" },
  }) as Record<string, unknown>;
  expect(sanitized.top_p).toBe(0.95);
  expect(sanitized).not.toHaveProperty("reasoning_budget_tokens");
  expect(sanitized).not.toHaveProperty("temperature");
  expect(sanitized).not.toHaveProperty("top_k");
  expect(sanitized).not.toHaveProperty("min_p");
  expect(sanitized).not.toHaveProperty("presence_penalty");
  expect(sanitized).not.toHaveProperty("repetition_penalty");
  expect(sanitized).not.toHaveProperty("response_format");

  // 5. Fixed-temperature models omit all custom sampling params, and classic
  // Claude models never emit temperature + top_p together or local-only params.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      temperature: 0.6,
      top_p: 0.9,
      top_k: 20,
      min_p: 0.05,
      presence_penalty: 0.5,
      repetition_penalty: 1.05,
    }),
  );
  const samplingEmit = await loadHooks(14);
  const gpt5 = samplingEmit("before_provider_request", {
    payload: { model: "gpt-5-mini", temperature: 0.7 },
  }) as Record<string, unknown>;
  for (const key of [
    "temperature",
    "top_p",
    "top_k",
    "min_p",
    "presence_penalty",
    "repetition_penalty",
  ]) {
    expect(gpt5).not.toHaveProperty(key);
  }
  const classicClaude = samplingEmit("before_provider_request", {
    payload: { model: "claude-3-5-sonnet-20241022" },
  }) as Record<string, unknown>;
  expect(classicClaude.temperature).toBe(0.6);
  expect(classicClaude).not.toHaveProperty("top_p");
  expect(classicClaude).not.toHaveProperty("top_k");
  expect(classicClaude).not.toHaveProperty("min_p");
  expect(classicClaude).not.toHaveProperty("presence_penalty");
  expect(classicClaude).not.toHaveProperty("repetition_penalty");
});
