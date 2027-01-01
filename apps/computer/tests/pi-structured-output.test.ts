import {
  copyFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import * as pathNamespace from "node:path";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext, runInThisContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const source = path.resolve(
  import.meta.dirname,
  "../local-daemon/internal/provider/native/pi_structured_output.mjs",
);

const SKYDIVE_PRIORITY_CACHE_KEY = Symbol.for("linger.pi.skydivePriority");

type Hook = (
  event: Record<string, unknown>,
  ctx?: Record<string, unknown>,
) => unknown;

let directory = "";

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as Record<symbol, unknown>)[SKYDIVE_PRIORITY_CACHE_KEY];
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
  return (
    name: string,
    event: Record<string, unknown> = {},
    ctx?: Record<string, unknown>,
  ) => hooks.get(name)?.(event, ctx);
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
  const localOmlxCtx = {
    model: {
      provider: "localmodels-lib-omlx-qwen36",
      id: "Qwen3.6-35B-A3B",
      baseUrl: "http://127.0.0.1:8000/v1",
    },
  };
  const disabledEmit = await loadHooks(10);
  const disabledPayload = disabledEmit(
    "before_provider_request",
    {
      payload: {
        model: "Qwen3.6-35B-A3B",
        reasoning_effort: "high",
        reasoning_budget: 256,
        thinking_budget_tokens: 512,
        thinking_token_budget: 768,
        reasoning_token_budget: 384,
        thinking: { type: "enabled", budget_tokens: 1024 },
        reasoning: { effort: "high", enabled: true },
      },
    },
    localOmlxCtx,
  ) as Record<string, unknown>;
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
  expect(disabledPayload).not.toHaveProperty("thinking_token_budget");
  expect(disabledPayload).not.toHaveProperty("reasoning_token_budget");
  expect(disabledPayload).not.toHaveProperty("thinking");
  expect(disabledPayload).not.toHaveProperty("reasoning");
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

it("enforces Pi wire thinking controls, strictest mixed budget alias, local-only sampler guard, Anthropic mutual exclusion, and fractional top_k rejection", async () => {
  // 1. Mixed config aliases deterministically clamp to strictest positive budget (32, not 512).
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      reasoning_budget_tokens: 512,
      reasoning_budget: 32,
    }),
  );
  const mixedConfigEmit = await loadHooks(20);
  const mixedOut = mixedConfigEmit("before_provider_request", {
    payload: { model: "Qwen3.6-35B-A3B" },
  }) as Record<string, unknown>;
  expect(mixedOut.reasoning_budget).toBe(32);
  expect(mixedOut).not.toHaveProperty("reasoning_budget_tokens");

  // Mixed payload aliases + explicit reasoning_budget_field clamp to strictest across all aliases.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      reasoning_budget_tokens: 512,
      thinking_token_budget: 128,
      reasoning_budget_field: "thinking_token_budget",
    }),
  );
  const mixedPayloadEmit = await loadHooks(21);
  const mixedPayloadOut = mixedPayloadEmit("before_provider_request", {
    payload: {
      model: "Qwen3.6-35B-A3B",
      reasoning_budget: 256,
      thinking_token_budget: 48,
    },
  }) as Record<string, unknown>;
  expect(mixedPayloadOut.thinking_token_budget).toBe(48);
  expect(mixedPayloadOut).not.toHaveProperty("reasoning_budget");
  expect(mixedPayloadOut).not.toHaveProperty("reasoning_budget_tokens");

  // 2. All Pi wire thinking-disable sentinels skip budget injection.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ reasoning_budget_tokens: 128 }),
  );
  const sentinelEmit = await loadHooks(22);
  for (const payload of [
    { model: "Qwen3.6-35B-A3B", thinking: "none" },
    { model: "Qwen3.6-35B-A3B", thinking: "disabled" },
    { model: "Qwen3.6-35B-A3B", thinking: "off" },
    { model: "Qwen3.6-35B-A3B", thinking: false },
    { model: "Qwen3.6-35B-A3B", reasoning: { effort: "none" } },
    { model: "Qwen3.6-35B-A3B", reasoning: { effort: "off" } },
    { model: "Qwen3.6-35B-A3B", reasoning: { enabled: false } },
    {
      model: "Qwen3.6-35B-A3B",
      chat_template_kwargs: { enable_thinking: false },
    },
    { model: "Qwen3.6-35B-A3B", thinking_token_budget: 0 },
  ]) {
    const out = sentinelEmit("before_provider_request", {
      payload,
    }) as Record<string, unknown>;
    expect(out, JSON.stringify(payload)).not.toHaveProperty(
      "reasoning_budget_tokens",
    );
  }

  // 3. Local-only samplers NEVER leak onto cloud gpt-4o or BYOK models, while
  // local providers and explicitly flagged local models receive them.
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
  const guardEmit = await loadHooks(23);
  const bareGpt4o = guardEmit("before_provider_request", {
    payload: { model: "gpt-4o" },
  }) as Record<string, unknown>;
  expect(bareGpt4o.temperature).toBe(0.6);
  expect(bareGpt4o.top_p).toBe(0.9);
  for (const localOnly of [
    "top_k",
    "min_p",
    "presence_penalty",
    "repetition_penalty",
  ]) {
    expect(bareGpt4o).not.toHaveProperty(localOnly);
  }

  const byokQwen = guardEmit(
    "before_provider_request",
    { payload: { model: "Qwen3.6-35B-A3B" } },
    { model: { provider: "localmodels-byok", id: "Qwen3.6-35B-A3B" } },
  ) as Record<string, unknown>;
  for (const localOnly of [
    "top_k",
    "min_p",
    "presence_penalty",
    "repetition_penalty",
  ]) {
    expect(byokQwen).not.toHaveProperty(localOnly);
  }

  const localOmlx = guardEmit(
    "before_provider_request",
    { payload: { model: "Qwen3.6-35B-A3B" } },
    {
      model: {
        provider: "localmodels-lib-omlx-qwen36",
        id: "Qwen3.6-35B-A3B",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
    },
  ) as Record<string, unknown>;
  expect(localOmlx).toMatchObject({
    temperature: 0.6,
    top_p: 0.9,
    top_k: 20,
    min_p: 0.05,
    presence_penalty: 0.5,
    repetition_penalty: 1.05,
  });

  // 4. Anthropic/Claude mutual exclusion: never pair temperature with an
  // already-present top_p, and never pair top_p with an already-present temperature.
  const claudeExistingTopP = guardEmit("before_provider_request", {
    payload: { model: "claude-3-5-sonnet-20241022", top_p: 0.85 },
  }) as Record<string, unknown>;
  expect(claudeExistingTopP.top_p).toBe(0.85);
  expect(claudeExistingTopP).not.toHaveProperty("temperature");

  const anthropicApiExistingTopP = guardEmit(
    "before_provider_request",
    { payload: { model: "custom-alias", top_p: 0.8 } },
    {
      model: {
        api: "anthropic-messages",
        provider: "anthropic",
        id: "custom-alias",
      },
    },
  ) as Record<string, unknown>;
  expect(anthropicApiExistingTopP.top_p).toBe(0.8);
  expect(anthropicApiExistingTopP).not.toHaveProperty("temperature");

  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ top_p: 0.9 }),
  );
  const topPOnlyEmit = await loadHooks(24);
  const claudeExistingTemp = topPOnlyEmit("before_provider_request", {
    payload: { model: "claude-3-5-sonnet-20241022", temperature: 0.4 },
  }) as Record<string, unknown>;
  expect(claudeExistingTemp.temperature).toBe(0.4);
  expect(claudeExistingTemp).not.toHaveProperty("top_p");

  const claudeNeitherPresent = topPOnlyEmit("before_provider_request", {
    payload: { model: "claude-3-5-sonnet-20241022" },
  }) as Record<string, unknown>;
  expect(claudeNeitherPresent.top_p).toBe(0.9);
  expect(claudeNeitherPresent).not.toHaveProperty("temperature");

  // 5. Invalid/out-of-range/fractional sampling values (top_p=3.1, top_k=-0.5,
  // top_k=-1, top_k=1.5) are strictly rejected rather than truncated to 0.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      local_model: true,
      top_p: 3.1,
      top_k: -0.5,
      min_p: -0.1,
      presence_penalty: -2.5,
      repetition_penalty: -1,
    }),
  );
  const invalidFracEmit = await loadHooks(25);
  const invalidFracOut = invalidFracEmit("before_provider_request", {
    payload: { model: "Qwen3.6-35B-A3B" },
  }) as Record<string, unknown>;
  for (const key of [
    "top_p",
    "top_k",
    "min_p",
    "presence_penalty",
    "repetition_penalty",
  ]) {
    expect(Object.hasOwn(invalidFracOut, key), key).toBe(false);
  }

  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ local_model: true, top_k: 1.5 }),
  );
  const invalidPosFracEmit = await loadHooks(26);
  const invalidPosFracOut = invalidPosFracEmit("before_provider_request", {
    payload: { model: "Qwen3.6-35B-A3B" },
  }) as Record<string, unknown>;
  expect(Object.hasOwn(invalidPosFracOut, "top_k")).toBe(false);
});

it("preserves saved Pi sampling overrides below explicit call options, keeps localmodels-byok-* model names local, and clamps nested reasoning budgets without conflicting keys", async () => {
  // 1. P2-2: Precedence is explicit call options > saved payload settings > sampling_defaults.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      local_model: true,
      top_p: 0.55,
      sampling_defaults: {
        temperature: 0.7,
        top_p: 0.8,
        top_k: 20,
        min_p: 0,
        presence_penalty: 0.5,
        repetition_penalty: 1,
      },
    }),
  );
  const precedenceEmit = await loadHooks(30);
  const localOmlxCtx = {
    model: {
      provider: "localmodels-lib-omlx-qwen36",
      id: "Qwen3.6-35B-A3B",
      baseUrl: "http://127.0.0.1:8000/v1",
    },
  };
  const merged = precedenceEmit(
    "before_provider_request",
    {
      payload: {
        model: "Qwen3.6-35B-A3B",
        temperature: 0.17,
        top_p: 0.83,
        top_k: 0,
        min_p: 0.1,
      },
    },
    localOmlxCtx,
  ) as Record<string, unknown>;
  expect(merged).toMatchObject({
    temperature: 0.17, // saved > default (0.7)
    top_p: 0.55, // explicit > saved (0.83) > default (0.8)
    top_k: 0, // saved 0 > default (20)
    min_p: 0.1, // saved > default (0)
    presence_penalty: 0.5, // unset -> default
    repetition_penalty: 1, // unset -> default
  });

  // 2. P3-2: Local model whose model-ID starts with "localmodels-byok-" stays
  // local, while true BYOK provider/alias selectors still block local samplers.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      sampling_defaults: {
        temperature: 0.7,
        top_p: 0.8,
        top_k: 20,
        min_p: 0,
        presence_penalty: 0.5,
        repetition_penalty: 1,
      },
    }),
  );
  const byokPrefixEmit = await loadHooks(31);
  const localByokNameOut = byokPrefixEmit(
    "before_provider_request",
    { payload: { model: "localmodels-byok-Qwen3.6" } },
    {
      model: {
        provider: "localmodels-lib-omlx-qwen36",
        id: "localmodels-byok-Qwen3.6",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
    },
  ) as Record<string, unknown>;
  expect(localByokNameOut).toMatchObject({
    temperature: 0.7,
    top_p: 0.8,
    top_k: 20,
    min_p: 0,
    presence_penalty: 0.5,
    repetition_penalty: 1,
  });

  for (const byokCase of [
    {
      payload: { model: "Qwen3.6" },
      ctx: { model: { provider: "localmodels-byok", id: "Qwen3.6" } },
    },
    {
      payload: { model: "localmodels-byok" },
      ctx: { model: { provider: "localmodels", id: "localmodels-byok" } },
    },
    {
      payload: { model: "localmodels-byok" },
      ctx: {
        model: { provider: "localmodels-library", id: "localmodels-byok" },
      },
    },
    {
      payload: { model: "gpt-4o" },
      ctx: { model: { provider: "localmodels-byok-openai", id: "gpt-4o" } },
    },
  ]) {
    const out = byokPrefixEmit(
      "before_provider_request",
      { payload: byokCase.payload },
      byokCase.ctx,
    ) as Record<string, unknown>;
    for (const localOnly of [
      "top_k",
      "min_p",
      "presence_penalty",
      "repetition_penalty",
    ]) {
      expect(out, JSON.stringify(byokCase)).not.toHaveProperty(localOnly);
    }
  }

  // 3. P3-3: Nested reasoning/thinking budgets clamp consistently against
  // top-level configured and payload budgets without emitting conflicting keys.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ reasoning_budget_tokens: 512 }),
  );
  const nestedBudgetEmit = await loadHooks(32);

  // Nested tighter (32) + configured 512 -> preserves 32 only, no top-level 512.
  const nestedCases = [
    {
      input: { reasoning: { max_tokens: 32 } },
      expected: { reasoning: { max_tokens: 32 } },
    },
    {
      input: { reasoning: { budget: 32 } },
      expected: { reasoning: { budget: 32 } },
    },
    {
      input: { thinking: { budget_tokens: 32 } },
      expected: { thinking: { budget_tokens: 32 } },
    },
    {
      input: { thinking: { type: "enabled", budget_tokens: 32 } },
      expected: { thinking: { type: "enabled", budget_tokens: 32 } },
    },
    {
      input: { reasoning: { max_tokens: 1024 } },
      expected: { reasoning: { max_tokens: 512 } },
    },
    {
      input: { thinking: { type: "enabled", budget_tokens: 1024 } },
      expected: { thinking: { type: "enabled", budget_tokens: 512 } },
    },
    // Nested 32 + top-level 512 in payload -> clamps to single 32, strips top-level.
    {
      input: { thinking: { budget_tokens: 32 }, reasoning_budget_tokens: 512 },
      expected: { thinking: { budget_tokens: 32 } },
    },
    // Top-level 32 + nested 512 in payload -> clamps to single 32, strips nested.
    {
      input: { thinking: { budget_tokens: 512 }, reasoning_budget_tokens: 32 },
      expected: { reasoning_budget_tokens: 32 },
    },
    // Mixed nested (reasoning.budget=32 vs thinking.budget_tokens=64) -> keeps strictest 32 only.
    {
      input: { reasoning: { budget: 32 }, thinking: { budget_tokens: 64 } },
      expected: { reasoning: { budget: 32 } },
    },
  ];
  for (const tc of nestedCases) {
    const snapshot = structuredClone(tc.input);
    const out = nestedBudgetEmit("before_provider_request", {
      payload: tc.input,
    }) as Record<string, unknown>;
    expect(out, JSON.stringify(tc.input)).toEqual(tc.expected);
    // Input nested objects must never be mutated in place.
    expect(tc.input).toEqual(snapshot);
  }

  // Non-positive nested budget disables thinking -> skips budget injection.
  for (const disabledNested of [
    { reasoning: { budget: 0 } },
    { thinking: { max_tokens: 0 } },
  ]) {
    const out = nestedBudgetEmit("before_provider_request", {
      payload: disabledNested,
    }) as Record<string, unknown>;
    expect(out).not.toHaveProperty("reasoning_budget_tokens");
  }

  // Explicit reasoning_budget_field + nested 32 -> routes 32 to explicit field and strips nested budget.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      reasoning_budget_tokens: 512,
      reasoning_budget_field: "thinking_budget_tokens",
    }),
  );
  const explicitNestedEmit = await loadHooks(33);
  const routedNested = explicitNestedEmit("before_provider_request", {
    payload: { reasoning: { max_tokens: 32 }, reasoning_budget_tokens: 256 },
  }) as Record<string, unknown>;
  expect(routedNested).toEqual({ thinking_budget_tokens: 32 });
});

it("keeps slash-containing local model IDs local and blocks sampling_defaults on cloud and BYOK targets", async () => {
  // 1. A slash inside a local model ID under a local provider must not be
  // re-parsed as a BYOK provider selector.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      local_model: true,
      sampling_defaults: {
        temperature: 0.7,
        top_p: 0.8,
        top_k: 20,
        min_p: 0,
        presence_penalty: 0.5,
        repetition_penalty: 1,
      },
    }),
  );
  const nestedLocalEmit = await loadHooks(40);
  for (const modelId of [
    "localmodels-byok-lab/Qwen3.6-35B-A3B",
    "localmodels-byok/Qwen3.6-35B-A3B",
  ]) {
    const out = nestedLocalEmit(
      "before_provider_request",
      { payload: { model: modelId } },
      {
        model: {
          provider: "localmodels-lib-omlx-qwen36",
          id: modelId,
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:8000/v1",
        },
      },
    ) as Record<string, unknown>;
    expect(out, modelId).toMatchObject({
      model: modelId,
      temperature: 0.7,
      top_p: 0.8,
      top_k: 20,
      min_p: 0,
      presence_penalty: 0.5,
      repetition_penalty: 1,
    });
  }

  // 2. Even with local_model:true or local_model:false, sampling_defaults must
  // never apply temperature, top_p, or local-only samplers to cloud or BYOK
  // targets (including loopback-proxied BYOK/OpenAI or Anthropic models).
  for (const [sessionId, localFlag] of [
    [41, false],
    [42, true],
    [43, undefined],
  ] as const) {
    writeFileSync(
      path.join(directory, "structured.json"),
      JSON.stringify({
        ...(localFlag === undefined ? {} : { local_model: localFlag }),
        sampling_defaults: {
          temperature: 0.7,
          top_p: 0.9,
          top_k: 40,
          min_p: 0.05,
          presence_penalty: 0.5,
          repetition_penalty: 1.05,
        },
      }),
    );
    const emit = await loadHooks(sessionId);
    for (const target of [
      {
        provider: "localmodels-byok",
        id: "gpt-4o",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      {
        provider: "localmodels-library",
        id: "localmodels-byok-lab/Qwen3.6-35B-A3B",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      {
        provider: "openai",
        id: "gpt-4o",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
      },
      {
        provider: "anthropic",
        id: "claude-3-5-sonnet",
        api: "anthropic-messages",
      },
    ]) {
      const out = emit(
        "before_provider_request",
        { payload: { model: target.id } },
        { model: target },
      ) as Record<string, unknown>;
      expect(out, JSON.stringify({ localFlag, target })).toEqual({
        model: target.id,
      });
    }
  }
});

it("ignores sub-1 and invalid max_tokens in structured.json instead of truncating to 0", async () => {
  let sessionId = 50;
  for (const invalidCap of [0.5, 0.001, 0.999, 0, -0.5, -1, "256", null]) {
    writeFileSync(
      path.join(directory, "structured.json"),
      JSON.stringify({ max_tokens: invalidCap }),
    );
    const emit = await loadHooks(sessionId++);

    const bare = emit("before_provider_request", {
      payload: { model: "gpt-4o" },
    });
    expect(bare, String(invalidCap)).toEqual({ model: "gpt-4o" });

    const withExistingMax = emit("before_provider_request", {
      payload: { model: "gpt-4o", max_tokens: 512 },
    });
    expect(withExistingMax, String(invalidCap)).toEqual({
      model: "gpt-4o",
      max_tokens: 512,
    });
  }
});

it("ignores sub-1 and non-finite payload max_tokens when clamping structured.json max_tokens", async () => {
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 256 }),
  );
  const emit = await loadHooks(60);

  for (const badPayloadCap of [
    0.4,
    0.99,
    Number.MIN_VALUE,
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "64",
  ]) {
    const out = emit("before_provider_request", {
      payload: { model: "gpt-4o", max_tokens: badPayloadCap },
    });
    expect(out, String(badPayloadCap)).toEqual({
      model: "gpt-4o",
      max_tokens: 256,
    });
  }
});

it("ignores sub-1 and non-finite payload max_completion_tokens when clamping structured.json max_tokens", async () => {
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 256 }),
  );
  const emit = await loadHooks(61);

  for (const badCompletionCap of [
    0.4,
    0.99,
    Number.MIN_VALUE,
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "64",
  ]) {
    const out = emit("before_provider_request", {
      payload: { model: "gpt-4o", max_completion_tokens: badCompletionCap },
    });
    expect(out, String(badCompletionCap)).toEqual({
      model: "gpt-4o",
      max_tokens: 256,
    });
    expect(out).not.toHaveProperty("max_completion_tokens");
  }

  // Valid max_completion_tokens still wins over invalid sub-1 max_tokens.
  const mixed = emit("before_provider_request", {
    payload: {
      model: "gpt-4o",
      max_tokens: 0.4,
      max_completion_tokens: 128,
    },
  });
  expect(mixed).toEqual({
    model: "gpt-4o",
    max_completion_tokens: 128,
  });
  expect(mixed).not.toHaveProperty("max_tokens");
});

it("truncates valid fractional >= 1 max_tokens and max_completion_tokens cleanly", async () => {
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 1.9 }),
  );
  const emitOne = await loadHooks(62);
  expect(
    emitOne("before_provider_request", { payload: { model: "gpt-4o" } }),
  ).toEqual({
    model: "gpt-4o",
    max_tokens: 1,
  });

  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 256.8 }),
  );
  const emit256 = await loadHooks(63);
  expect(
    emit256("before_provider_request", { payload: { model: "gpt-4o" } }),
  ).toEqual({
    model: "gpt-4o",
    max_tokens: 256,
  });
  expect(
    emit256("before_provider_request", {
      payload: { model: "gpt-4o", max_tokens: 1.9 },
    }),
  ).toEqual({
    model: "gpt-4o",
    max_tokens: 1,
  });
  expect(
    emit256("before_provider_request", {
      payload: { model: "gpt-4o", max_completion_tokens: 1.9 },
    }),
  ).toEqual({
    model: "gpt-4o",
    max_completion_tokens: 1,
  });
});

it("rejects array and non-record payloads without mutating or throwing", async () => {
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      schema: { type: "object" },
      max_tokens: 256,
      temperature: 0.5,
      reasoning_budget_tokens: 128,
    }),
  );
  const emit = await loadHooks(64);
  const loopbackUrl = "http://127.0.0.1:8000/v1/chat/completions";
  const loopbackCtx = {
    model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" },
  };

  const emptyArray: unknown[] = [];
  expect(
    emit("before_provider_request", { payload: emptyArray }),
  ).toBeUndefined();
  expect(emptyArray).toEqual([]);
  expect(Object.keys(emptyArray)).toEqual([]);

  const populatedArray = [{ role: "user", content: "hi" }];
  expect(
    emit("before_provider_request", { payload: populatedArray }),
  ).toBeUndefined();
  expect(populatedArray).toEqual([{ role: "user", content: "hi" }]);
  expect(Object.keys(populatedArray)).toEqual(["0"]);

  for (const nonRecord of [null, undefined, "payload", 42, true]) {
    expect(
      emit("before_provider_request", { payload: nonRecord }),
    ).toBeUndefined();
  }

  class CustomPayload {
    model = "gpt-4o";
  }
  const mapPayload = new Map([["model", "gpt-4o"]]);
  const frozenMapPayload = Object.freeze(new Map([["model", "gpt-4o"]]));
  const setPayload = new Set(["gpt-4o"]);
  const datePayload = new Date("2026-01-01T00:00:00.000Z");
  const regexPayload = /gpt-4o/i;
  const headersPayload = new Headers({ Authorization: "Bearer token" });
  const bytesPayload = new Uint8Array([1, 2, 3]);
  const classPayload = new CustomPayload();
  const inheritedPayload: Record<string, unknown> = Object.create({
    model: "gpt-4o",
  });

  for (const candidate of [
    mapPayload,
    frozenMapPayload,
    setPayload,
    datePayload,
    regexPayload,
    headersPayload,
    bytesPayload,
    classPayload,
    inheritedPayload,
    Object.prototype,
  ]) {
    const ownKeysBefore = Reflect.ownKeys(candidate);
    expect(
      emit(
        "before_provider_request",
        { payload: candidate, url: loopbackUrl },
        loopbackCtx,
      ),
    ).toBeUndefined();
    expect(Reflect.ownKeys(candidate)).toEqual(ownKeysBefore);
  }
  expect([...mapPayload.entries()]).toEqual([["model", "gpt-4o"]]);
  expect([...frozenMapPayload.entries()]).toEqual([["model", "gpt-4o"]]);
  expect([...setPayload.values()]).toEqual(["gpt-4o"]);
  expect(datePayload.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  expect(regexPayload.source).toBe("gpt-4o");
  expect(regexPayload.flags).toBe("i");
  expect(headersPayload.get("Authorization")).toBe("Bearer token");
  expect([...bytesPayload]).toEqual([1, 2, 3]);
  expect(classPayload.model).toBe("gpt-4o");

  const expectedRewritten = {
    model: "gpt-4o",
    max_tokens: 256,
    temperature: 0.5,
    reasoning_budget_tokens: 128,
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "structured_output",
        strict: true,
        schema: { type: "object" },
      },
    },
  };
  expect(
    emit("before_provider_request", { payload: { model: "gpt-4o" } }),
  ).toEqual(expectedRewritten);

  const nullProtoPayload: Record<string, unknown> = Object.create(null);
  nullProtoPayload.model = "gpt-4o";
  expect(
    emit("before_provider_request", { payload: nullProtoPayload }),
  ).toEqual(expectedRewritten);
  expect(Object.getPrototypeOf(nullProtoPayload)).toBeNull();
  expect(Object.keys(nullProtoPayload)).toEqual(["model"]);

  const headerArray: unknown[] = [];
  emit(
    "before_provider_headers",
    { headers: headerArray, url: loopbackUrl },
    loopbackCtx,
  );
  expect(headerArray).toEqual([]);
  expect(Object.keys(headerArray)).toEqual([]);

  const controlHeaders: Record<string, string> = {};
  emit(
    "before_provider_headers",
    { headers: controlHeaders, url: loopbackUrl },
    loopbackCtx,
  );
  expect(controlHeaders).toEqual({
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });
});

it("rejects non-plain-record headers including frozen Map while mutating plain and null-prototype loopback headers", async () => {
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  const emit = await loadHooks(65);
  const loopbackUrl = "http://127.0.0.1:8000/v1/chat/completions";
  const loopbackCtx = {
    model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" },
  };

  const frozenMapHeaders = Object.freeze(
    new Map([["Authorization", "Bearer token"]]),
  );
  expect(
    emit(
      "before_provider_headers",
      { headers: frozenMapHeaders, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(Reflect.ownKeys(frozenMapHeaders)).toEqual([]);
  expect([...frozenMapHeaders.entries()]).toEqual([
    ["Authorization", "Bearer token"],
  ]);

  class CustomHeaders {
    Authorization = "Bearer token";
  }
  const mapHeaders = new Map([["Authorization", "Bearer token"]]);
  const setHeaders = new Set(["Authorization"]);
  const dateHeaders = new Date("2026-01-01T00:00:00.000Z");
  const regexHeaders = /bearer/i;
  const fetchHeaders = new Headers({ Authorization: "Bearer token" });
  const bytesHeaders = new Uint8Array([1, 2, 3]);
  const classHeaders = new CustomHeaders();
  const inheritedHeaders: Record<string, unknown> = Object.create({
    Authorization: "Bearer token",
  });

  for (const candidate of [
    mapHeaders,
    setHeaders,
    dateHeaders,
    regexHeaders,
    fetchHeaders,
    bytesHeaders,
    classHeaders,
    inheritedHeaders,
    Object.prototype,
  ]) {
    const ownKeysBefore = Reflect.ownKeys(candidate);
    expect(
      emit(
        "before_provider_headers",
        { headers: candidate, url: loopbackUrl },
        loopbackCtx,
      ),
    ).toBeUndefined();
    expect(Reflect.ownKeys(candidate)).toEqual(ownKeysBefore);
    expect("X-oMLX-Cache-Store" in candidate).toBe(false);
    expect("X-oMLX-Cache" in candidate).toBe(false);
  }
  expect([...mapHeaders.entries()]).toEqual([
    ["Authorization", "Bearer token"],
  ]);
  expect(fetchHeaders.get("Authorization")).toBe("Bearer token");
  expect(fetchHeaders.get("X-oMLX-Cache-Store")).toBeNull();
  expect(fetchHeaders.get("X-oMLX-Cache")).toBeNull();

  const plainHeaders: Record<string, string> = {
    Authorization: "Bearer token",
  };
  expect(
    emit(
      "before_provider_headers",
      { headers: plainHeaders, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(plainHeaders).toEqual({
    Authorization: "Bearer token",
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });

  const nullProtoHeaders: Record<string, string> = Object.create(null);
  nullProtoHeaders.Authorization = "Bearer token";
  expect(
    emit(
      "before_provider_headers",
      { headers: nullProtoHeaders, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(Object.getPrototypeOf(nullProtoHeaders)).toBeNull();
  expect({ ...nullProtoHeaders }).toEqual({
    Authorization: "Bearer token",
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });
});

it("rejects arguments, module namespaces, and cross-realm prototypes across both hooks while preserving null-prototype records", async () => {
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 64 }),
  );
  const emit = await loadHooks(66);
  const loopbackUrl = "http://127.0.0.1:8000/v1/chat/completions";
  const loopbackCtx = {
    model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" },
  };

  class CustomProtoHolder {
    method() {
      return "ok";
    }
  }
  const mutableArguments: object = runInThisContext(
    "(function () { return arguments; })(1)",
  );
  const frozenStrictArguments: object = Object.freeze(
    runInThisContext("(function () { 'use strict'; return arguments; })(1)"),
  );
  const foreignArguments: object = runInNewContext(
    "(function () { return arguments; })(1)",
  );
  const foreignProto: object = runInNewContext("Object.prototype");
  const frozenForeignProto: object = runInNewContext(
    "Object.freeze(Object.prototype)",
  );
  const strippedForeignProto: object = runInNewContext(
    "const p = Object.prototype; delete p.constructor; p",
  );
  const proxiedArguments: object = new Proxy(mutableArguments, {});
  const revocable = Proxy.revocable({ max_tokens: 0.5 }, {});
  revocable.revoke();

  for (const candidate of [
    mutableArguments,
    frozenStrictArguments,
    foreignArguments,
    pathNamespace,
    foreignProto,
    frozenForeignProto,
    strippedForeignProto,
    Map.prototype,
    Date.prototype,
    CustomProtoHolder.prototype,
    Math,
    JSON,
    Reflect,
    proxiedArguments,
  ]) {
    const ownKeysBefore = Reflect.ownKeys(candidate);
    expect(
      emit(
        "before_provider_request",
        { payload: candidate, url: loopbackUrl },
        loopbackCtx,
      ),
    ).toBeUndefined();
    expect(
      emit(
        "before_provider_headers",
        { headers: candidate, url: loopbackUrl },
        loopbackCtx,
      ),
    ).toBeUndefined();
    expect(Reflect.ownKeys(candidate)).toEqual(ownKeysBefore);
    expect("X-oMLX-Cache-Store" in candidate).toBe(false);
    expect("X-oMLX-Cache" in candidate).toBe(false);
  }
  expect(Object.keys(foreignProto)).toEqual([]);
  expect(
    emit(
      "before_provider_request",
      { payload: revocable.proxy, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(
    emit(
      "before_provider_headers",
      { headers: revocable.proxy, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();

  // Positive controls: plain literals, frozen plain payloads, constructor-keyed
  // records, and local/foreign null-prototype dictionaries remain eligible.
  expect(
    emit("before_provider_request", {
      payload: Object.freeze({ model: "gpt-4o", max_tokens: 0.5 }),
    }),
  ).toEqual({ model: "gpt-4o", max_tokens: 64 });

  expect(
    emit("before_provider_request", {
      payload: { model: "gpt-4o", constructor: "custom" },
    }),
  ).toEqual({ model: "gpt-4o", constructor: "custom", max_tokens: 64 });

  const localNullProto: Record<string, unknown> = Object.assign(
    Object.create(null),
    { model: "gpt-4o", max_tokens: 0.5, constructor: "custom" },
  );
  expect(emit("before_provider_request", { payload: localNullProto })).toEqual({
    model: "gpt-4o",
    constructor: "custom",
    max_tokens: 64,
  });

  const foreignNullProtoPayload: object = runInNewContext(
    "Object.assign(Object.create(null), { model: 'gpt-4o', max_tokens: 0.5 })",
  );
  expect(
    emit("before_provider_request", { payload: foreignNullProtoPayload }),
  ).toEqual({ model: "gpt-4o", max_tokens: 64 });

  const foreignNullProtoHeaders: Record<string, string> = runInNewContext(
    "Object.assign(Object.create(null), { Authorization: 'Bearer token' })",
  );
  expect(
    emit(
      "before_provider_headers",
      { headers: foreignNullProtoHeaders, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect({ ...foreignNullProtoHeaders }).toEqual({
    Authorization: "Bearer token",
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });
});

it("skips unwritable loopback headers atomically without throwing or partially applying cache flags", async () => {
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  const emit = await loadHooks(67);
  const loopbackUrl = "http://127.0.0.1:8000/v1/chat/completions";
  const loopbackCtx = {
    model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" },
  };

  const frozenEmpty = Object.freeze({});
  expect(
    emit(
      "before_provider_headers",
      { headers: frozenEmpty, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(frozenEmpty).toEqual({});

  const frozenNullProto: Record<string, string> = Object.freeze(
    Object.assign(Object.create(null), { Authorization: "Bearer token" }),
  );
  expect(
    emit(
      "before_provider_headers",
      { headers: frozenNullProto, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect({ ...frozenNullProto }).toEqual({ Authorization: "Bearer token" });

  const nonExtensiblePartial = Object.preventExtensions({
    "X-oMLX-Cache-Store": "keep",
  });
  expect(
    emit(
      "before_provider_headers",
      { headers: nonExtensiblePartial, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(nonExtensiblePartial).toEqual({ "X-oMLX-Cache-Store": "keep" });

  const sealedPartial = Object.seal({
    "X-oMLX-Cache-Store": "keep",
  });
  expect(
    emit(
      "before_provider_headers",
      { headers: sealedPartial, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(sealedPartial).toEqual({ "X-oMLX-Cache-Store": "keep" });

  const readOnlySecond: Record<string, string> = {
    "X-oMLX-Cache-Store": "keep",
  };
  Object.defineProperty(readOnlySecond, "X-oMLX-Cache", {
    value: "locked",
    writable: false,
    enumerable: true,
    configurable: false,
  });
  expect(
    emit(
      "before_provider_headers",
      { headers: readOnlySecond, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(readOnlySecond).toEqual({
    "X-oMLX-Cache-Store": "keep",
    "X-oMLX-Cache": "locked",
  });

  let setterInvocations = 0;
  const accessorSecond: Record<string, string> = {
    "X-oMLX-Cache-Store": "keep",
  };
  Object.defineProperty(accessorSecond, "X-oMLX-Cache", {
    get: () => "accessor",
    set: () => {
      setterInvocations += 1;
      throw new Error("setter should not execute");
    },
    enumerable: true,
    configurable: true,
  });
  expect(
    emit(
      "before_provider_headers",
      { headers: accessorSecond, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(setterInvocations).toBe(0);
  expect(accessorSecond["X-oMLX-Cache-Store"]).toBe("keep");
  expect(accessorSecond["X-oMLX-Cache"]).toBe("accessor");

  // Sealed headers whose target keys already exist as writable data descriptors
  // remain safely updatable.
  const sealedWritable = Object.seal({
    "X-oMLX-Cache-Store": "on",
    "X-oMLX-Cache": "on",
  });
  expect(
    emit(
      "before_provider_headers",
      { headers: sealedWritable, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(sealedWritable).toEqual({
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });
});

it("ignores prototypes and records with revoked or live callable proxy constructors without throwing or invoking traps", async () => {
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 64 }),
  );
  const emit = await loadHooks(68);
  const loopbackUrl = "http://127.0.0.1:8000/v1/chat/completions";
  const loopbackCtx = {
    model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" },
  };
  const cacheFlags = ["X-oMLX-Cache-Store", "X-oMLX-Cache"] as const;

  let trapCount = 0;
  const makeLiveProxyCtor = () =>
    new Proxy(function C() {}, {
      getOwnPropertyDescriptor() {
        trapCount += 1;
        throw new Error("proxy getOwnPropertyDescriptor trap must not run");
      },
      get() {
        trapCount += 1;
        throw new Error("proxy get trap must not run");
      },
      has() {
        trapCount += 1;
        throw new Error("proxy has trap must not run");
      },
      ownKeys() {
        trapCount += 1;
        throw new Error("proxy ownKeys trap must not run");
      },
      getPrototypeOf() {
        trapCount += 1;
        throw new Error("proxy getPrototypeOf trap must not run");
      },
    });
  const makeRevokedProxyCtor = () => {
    const revocable = Proxy.revocable(function C() {}, {
      getOwnPropertyDescriptor() {
        trapCount += 1;
        throw new Error("revoked proxy trap must not run");
      },
    });
    revocable.revoke();
    return revocable.proxy;
  };

  for (const proxyKind of ["revoked", "live"] as const) {
    for (const realm of ["foreign", "frozen foreign", "local"] as const) {
      const protoTarget: object =
        realm === "local"
          ? Object.prototype
          : runInNewContext("Object.prototype");
      const originalDescriptors = Object.getOwnPropertyDescriptors(protoTarget);
      const existingChild: object = Object.create(protoTarget);
      try {
        const proxyCtor =
          proxyKind === "revoked"
            ? makeRevokedProxyCtor()
            : makeLiveProxyCtor();
        Reflect.set(protoTarget, "constructor", proxyCtor);
        if (realm === "frozen foreign") {
          Object.freeze(protoTarget);
        }
        const beforeKeys = Reflect.ownKeys(protoTarget);
        expect(
          emit(
            "before_provider_request",
            { payload: protoTarget, url: loopbackUrl },
            loopbackCtx,
          ),
          `${proxyKind} ${realm} request`,
        ).toBeUndefined();
        expect(
          emit(
            "before_provider_headers",
            { headers: protoTarget, url: loopbackUrl },
            loopbackCtx,
          ),
          `${proxyKind} ${realm} headers`,
        ).toBeUndefined();
        expect(Reflect.ownKeys(protoTarget)).toEqual(beforeKeys);
        expect(
          cacheFlags.map((flag) => Reflect.get(existingChild, flag)),
        ).toEqual([undefined, undefined]);
      } finally {
        if (realm === "local") {
          for (const flag of cacheFlags) {
            if (!Object.hasOwn(originalDescriptors, flag)) {
              Reflect.deleteProperty(protoTarget, flag);
            }
          }
          Object.defineProperties(protoTarget, originalDescriptors);
        }
      }
    }
  }

  const mutableHiddenRevoked: Record<string, unknown> = { max_tokens: 0.5 };
  Object.defineProperty(mutableHiddenRevoked, "constructor", {
    value: makeRevokedProxyCtor(),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const frozenHiddenRevoked: Record<string, unknown> = { max_tokens: 0.5 };
  Object.defineProperty(frozenHiddenRevoked, "constructor", {
    value: makeRevokedProxyCtor(),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  Object.freeze(frozenHiddenRevoked);
  const mutableEnumerableRevoked = {
    constructor: makeRevokedProxyCtor(),
    max_tokens: 0.5,
  };
  const frozenEnumerableRevoked = Object.freeze({
    constructor: makeRevokedProxyCtor(),
    max_tokens: 0.5,
  });
  const nullProtoRevoked: object = Object.assign(Object.create(null), {
    constructor: makeRevokedProxyCtor(),
    max_tokens: 0.5,
  });
  const mutableHiddenLive: Record<string, unknown> = { max_tokens: 0.5 };
  Object.defineProperty(mutableHiddenLive, "constructor", {
    value: makeLiveProxyCtor(),
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const frozenHiddenLive: Record<string, unknown> = { max_tokens: 0.5 };
  Object.defineProperty(frozenHiddenLive, "constructor", {
    value: makeLiveProxyCtor(),
    enumerable: false,
    configurable: false,
    writable: false,
  });
  Object.freeze(frozenHiddenLive);

  for (const ambiguousRecord of [
    mutableHiddenRevoked,
    frozenHiddenRevoked,
    mutableEnumerableRevoked,
    frozenEnumerableRevoked,
    nullProtoRevoked,
    mutableHiddenLive,
    frozenHiddenLive,
  ]) {
    const beforeKeys = Reflect.ownKeys(ambiguousRecord);
    expect(
      emit(
        "before_provider_request",
        { payload: ambiguousRecord, url: loopbackUrl },
        loopbackCtx,
      ),
    ).toBeUndefined();
    expect(
      emit(
        "before_provider_headers",
        { headers: ambiguousRecord, url: loopbackUrl },
        loopbackCtx,
      ),
    ).toBeUndefined();
    expect(Reflect.ownKeys(ambiguousRecord)).toEqual(beforeKeys);
  }
  expect(trapCount).toBe(0);

  // Positive controls: empty literal, non-function constructor keys, local
  // Object.create(null), and foreign Object.create(null) remain eligible.
  expect(emit("before_provider_request", { payload: {} })).toEqual({
    max_tokens: 64,
  });
  expect(
    emit("before_provider_request", {
      payload: { constructor: "foo", max_tokens: 0.5 },
    }),
  ).toEqual({
    constructor: "foo",
    max_tokens: 64,
  });
  const plainCtorHeaders: Record<string, string> = { constructor: "foo" };
  expect(
    emit(
      "before_provider_headers",
      { headers: plainCtorHeaders, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect(plainCtorHeaders).toEqual({
    constructor: "foo",
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });

  const emptyNullProto: object = Object.create(null);
  expect(emit("before_provider_request", { payload: emptyNullProto })).toEqual({
    max_tokens: 64,
  });
  expect(
    emit(
      "before_provider_headers",
      { headers: emptyNullProto, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect({ ...emptyNullProto }).toEqual({
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });

  const foreignEmptyNullProto: object = runInNewContext("Object.create(null)");
  expect(
    emit("before_provider_request", { payload: foreignEmptyNullProto }),
  ).toEqual({
    max_tokens: 64,
  });
  expect(
    emit(
      "before_provider_headers",
      { headers: foreignEmptyNullProto, url: loopbackUrl },
      loopbackCtx,
    ),
  ).toBeUndefined();
  expect({ ...foreignEmptyNullProto }).toEqual({
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });
});

it("ignores partially stripped and mutated Object.prototype instances across realms without polluting inherited lookups", async () => {
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 64 }),
  );
  const emit = await loadHooks(69);
  const loopbackUrl = "http://127.0.0.1:8000/v1/chat/completions";
  const loopbackCtx = {
    model: { provider: "omlx", baseUrl: "http://127.0.0.1:8000/v1" },
  };
  const cacheFlags = ["X-oMLX-Cache-Store", "X-oMLX-Cache"] as const;

  for (const mutation of [
    "delete-ctor-and-hasOwnProperty",
    "delete-ctor-and-zero-propertyIsEnumerable",
  ] as const) {
    for (const realm of ["foreign", "frozen foreign", "local"] as const) {
      const protoTarget: object =
        realm === "local"
          ? Object.prototype
          : runInNewContext("Object.prototype");
      const originalDescriptors = Object.getOwnPropertyDescriptors(protoTarget);
      const existingChild: object = Object.create(protoTarget);
      try {
        Reflect.deleteProperty(protoTarget, "constructor");
        if (mutation === "delete-ctor-and-hasOwnProperty") {
          Reflect.deleteProperty(protoTarget, "hasOwnProperty");
        } else {
          Reflect.set(protoTarget, "propertyIsEnumerable", 0);
        }
        if (realm === "frozen foreign") {
          Object.freeze(protoTarget);
        }
        const beforeKeys = Reflect.ownKeys(protoTarget);
        expect(
          emit(
            "before_provider_request",
            { payload: protoTarget, url: loopbackUrl },
            loopbackCtx,
          ),
          `${mutation} ${realm} request`,
        ).toBeUndefined();
        expect(
          emit(
            "before_provider_headers",
            { headers: protoTarget, url: loopbackUrl },
            loopbackCtx,
          ),
          `${mutation} ${realm} headers`,
        ).toBeUndefined();
        expect(Reflect.ownKeys(protoTarget)).toEqual(beforeKeys);
        expect(
          cacheFlags.map((flag) => Reflect.get(existingChild, flag)),
        ).toEqual([undefined, undefined]);
      } finally {
        if (realm === "local") {
          for (const flag of cacheFlags) {
            if (!Object.hasOwn(originalDescriptors, flag)) {
              Reflect.deleteProperty(protoTarget, flag);
            }
          }
          Object.defineProperties(protoTarget, originalDescriptors);
        }
      }
    }
  }

  // Foreign Object.prototype stripped down to an explicit two-method set or any
  // lone surviving built-in intrinsic (without assuming Annex B __proto__) is
  // rejected in both mutable and frozen states.
  const intrinsicMethodNames = [
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toString",
    "valueOf",
    "toLocaleString",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
  ];
  const foreignProtoProbe: object = runInNewContext("Object.prototype");
  const hasForeignProtoAccessor = Object.hasOwn(foreignProtoProbe, "__proto__");
  const retainedIntrinsicSets: string[][] = [
    ["toString", "valueOf"],
    ...intrinsicMethodNames.map((name) => [name]),
    ...(hasForeignProtoAccessor ? [["__proto__"]] : []),
  ];
  for (const keep of retainedIntrinsicSets) {
    for (const frozen of [false, true]) {
      const strippedProto: object = runInNewContext("Object.prototype");
      const existingChild: object = Object.create(strippedProto);
      for (const key of Reflect.ownKeys(strippedProto)) {
        if (typeof key !== "string" || !keep.includes(key)) {
          Reflect.deleteProperty(strippedProto, key);
        }
      }
      if (frozen) {
        Object.freeze(strippedProto);
      }
      const beforeKeys = Reflect.ownKeys(strippedProto);
      expect(beforeKeys).toEqual(keep);
      expect(
        emit(
          "before_provider_request",
          { payload: strippedProto, url: loopbackUrl },
          loopbackCtx,
        ),
        `keep=${keep.join(",")} frozen=${String(frozen)} request`,
      ).toBeUndefined();
      expect(
        emit(
          "before_provider_headers",
          { headers: strippedProto, url: loopbackUrl },
          loopbackCtx,
        ),
        `keep=${keep.join(",")} frozen=${String(frozen)} headers`,
      ).toBeUndefined();
      expect(Reflect.ownKeys(strippedProto)).toEqual(beforeKeys);
      expect(Object.keys(strippedProto)).toEqual([]);
      expect(
        cacheFlags.map((flag) => Reflect.get(existingChild, flag)),
      ).toEqual([undefined, undefined]);
    }
  }

  // Real null-prototype dictionaries with ordinary properties shadowing
  // Object.prototype names remain eligible in both local and foreign realms.
  const localShadowedNullProto: object = Object.assign(Object.create(null), {
    constructor: "foo",
    toString: "bar",
    hasOwnProperty: 1,
    propertyIsEnumerable: 0,
    max_tokens: 0.5,
  });
  expect(
    emit("before_provider_request", { payload: localShadowedNullProto }),
  ).toEqual({
    constructor: "foo",
    toString: "bar",
    hasOwnProperty: 1,
    propertyIsEnumerable: 0,
    max_tokens: 64,
  });

  const foreignShadowedNullProto: object = runInNewContext(`
    Object.assign(Object.create(null), {
      constructor: "foo",
      toString: "bar",
      hasOwnProperty: 1,
      propertyIsEnumerable: 0,
      max_tokens: 0.5,
    })
  `);
  expect(
    emit("before_provider_request", { payload: foreignShadowedNullProto }),
  ).toEqual({
    constructor: "foo",
    toString: "bar",
    hasOwnProperty: 1,
    propertyIsEnumerable: 0,
    max_tokens: 64,
  });

  // Genuine null-prototype dictionaries with non-enumerable user methods (such
  // as custom toString and valueOf) retain token capping, schema injection, and
  // loopback cache header writes without invoking the custom methods.
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({ max_tokens: 64, schema: { type: "object" } }),
  );
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  const schemaEmit = await loadHooks(70);
  let customMethodCalls = 0;
  const localCustomMethodsRecord: Record<string, unknown> = Object.create(null);
  localCustomMethodsRecord.max_tokens = 128;
  Object.defineProperties(localCustomMethodsRecord, {
    toString: {
      value() {
        customMethodCalls += 1;
        return "request";
      },
    },
    valueOf: {
      value() {
        customMethodCalls += 1;
        return 0;
      },
    },
  });
  const foreignCustomMethodsRecord: object = runInNewContext(
    `
      const record = Object.create(null);
      record.max_tokens = 128;
      Object.defineProperties(record, {
        toString: { value() { onCall(); return "request"; } },
        valueOf: { value() { onCall(); return 0; } },
      });
      record;
    `,
    {
      onCall: () => {
        customMethodCalls += 1;
      },
    },
  );

  for (const [realm, record] of [
    ["local", localCustomMethodsRecord],
    ["foreign", foreignCustomMethodsRecord],
  ] as const) {
    expect(
      schemaEmit(
        "before_provider_request",
        { payload: record, url: loopbackUrl },
        loopbackCtx,
      ),
      `${realm} null-prototype record with hidden user methods`,
    ).toEqual({
      max_tokens: 64,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema: { type: "object" },
        },
      },
    });
    expect(
      schemaEmit(
        "before_provider_headers",
        { headers: record, url: loopbackUrl },
        loopbackCtx,
      ),
    ).toBeUndefined();
    expect({ ...record }).toEqual({
      max_tokens: 128,
      "X-oMLX-Cache-Store": "off",
      "X-oMLX-Cache": "off",
    });
  }
  expect(customMethodCalls).toBe(0);
});

it("combines managed Kit priority with loopback cache policy and structured oMLX sampling", async () => {
  vi.stubEnv("LINGER_PI_SKYDIVE_PRIORITY", "background");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_STORE_OFF", "1");
  vi.stubEnv("LINGER_PI_OMLX_CACHE_OFF", "1");
  writeFileSync(
    path.join(directory, "structured.json"),
    JSON.stringify({
      schema: { type: "object" },
      local_model: true,
      top_p: 0.55,
      sampling_defaults: { top_k: 20, temperature: 0.7 },
    }),
  );
  const emit = await loadHooks();
  const model = {
    provider: "localmodels-lib-omlx-qwen36",
    api: "openai-completions",
    id: "Qwen3.6-35B-A3B",
    baseUrl: "http://127.0.0.1:8000/v1",
  };
  const headers = {};
  emit("before_provider_headers", { headers }, { model });
  expect(headers).toEqual({
    "X-Skydive-Priority": "background",
    "X-oMLX-Cache-Store": "off",
    "X-oMLX-Cache": "off",
  });
  const payload = { model: model.id, top_p: 0.9, temperature: 0.2 };
  expect(emit("before_provider_request", { payload }, { model })).toMatchObject(
    {
      response_format: { json_schema: { schema: { type: "object" } } },
      top_p: 0.55,
      temperature: 0.2,
      top_k: 20,
    },
  );
  const remoteHeaders = {};
  emit(
    "before_provider_headers",
    { headers: remoteHeaders },
    { model: { ...model, baseUrl: "https://kit.example/v1" } },
  );
  expect(remoteHeaders).toEqual({ "X-Skydive-Priority": "background" });
});

it("retains X-Skydive-Priority across session reloads and avoids OpenAI buildHeaders tombstones", async () => {
  const piAiDir = realpathSync(
    path.join(
      realpathSync(
        path.resolve(
          import.meta.dirname,
          "../node_modules/@earendil-works/pi-coding-agent",
        ),
      ),
      "../pi-ai",
    ),
  );
  const openaiEntry = createRequire(path.join(piAiDir, "package.json")).resolve(
    "openai",
  );
  const { buildHeaders } = (await import(
    pathToFileURL(path.join(path.dirname(openaiEntry), "internal/headers.mjs"))
      .href
  )) as {
    buildHeaders: (headers: Record<string, string | null | undefined>[]) => {
      values: Headers;
      nulls: Set<string>;
    };
  };

  vi.stubEnv("LINGER_PI_SKYDIVE_PRIORITY", "foreground");
  const emit1 = await loadHooks(101);
  // Consumed once at load so child processes never inherit it.
  expect(process.env.LINGER_PI_SKYDIVE_PRIORITY).toBeUndefined();

  // Session reload within the same resident process retains cached priority.
  const emit2 = await loadHooks(102);

  for (const [label, emit, modelHeaders, eventHeaders] of [
    [
      "load 1: model canonical + event lower",
      emit1,
      { "X-Skydive-Priority": "old" },
      { "x-skydive-priority": "old2" },
    ],
    [
      "load 2: event canonical + event lower",
      emit2,
      undefined,
      { "X-Skydive-Priority": "old", "x-skydive-priority": "old2" },
    ],
    [
      "load 2: model canonical + model lower",
      emit2,
      { "X-Skydive-Priority": "old", "x-skydive-priority": "old2" },
      {},
    ],
  ] as const) {
    const headers: Record<string, string | null | undefined> = {
      ...eventHeaders,
    };
    const model = {
      provider: "localmodels-lib-remote.0123456789abcdef01234567",
      id: "qwen4",
      api: "openai-completions",
      ...(modelHeaders ? { headers: modelHeaders } : {}),
    };
    emit("before_provider_headers", { headers }, { model });
    const built = buildHeaders([
      Object.assign({ ...(modelHeaders ?? {}) }, headers),
    ]);
    expect(built.values.get("x-skydive-priority"), label).toBe("foreground");
    expect(built.nulls.has("x-skydive-priority"), label).toBe(false);
  }

  // BYOK strips stray headers even on reload.
  const byokHeaders: Record<string, string | null | undefined> = {
    "X-Skydive-Priority": "foreground",
  };
  emit2(
    "before_provider_headers",
    { headers: byokHeaders },
    {
      model: {
        provider: "localmodels-byok",
        id: "demo",
        api: "openai-completions",
      },
    },
  );
  const byokBuilt = buildHeaders([byokHeaders]);
  expect(byokBuilt.values.get("x-skydive-priority")).toBeNull();
  expect(byokBuilt.nulls.has("x-skydive-priority")).toBe(true);

  // Explicit empty env clears cached priority on next load and strips stray headers.
  vi.stubEnv("LINGER_PI_SKYDIVE_PRIORITY", "");
  const emit3 = await loadHooks(103);
  const unsetHeaders: Record<string, string | null | undefined> = {
    "X-Skydive-Priority": "background",
  };
  emit3(
    "before_provider_headers",
    { headers: unsetHeaders },
    {
      model: {
        provider: "localmodels-lib-qwen",
        id: "qwen3.5",
        api: "openai-completions",
      },
    },
  );
  const unsetBuilt = buildHeaders([unsetHeaders]);
  expect(unsetBuilt.values.get("x-skydive-priority")).toBeNull();
  expect(unsetBuilt.nulls.has("x-skydive-priority")).toBe(true);
});
