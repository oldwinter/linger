import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

type Handler = (...args: unknown[]) => unknown;

interface MaskEdit {
  type: string;
  targetId: string;
  replacement: {
    content: Array<{ type: string; text: string }>;
  };
}

interface MaskTurnEndResult {
  entries: MaskEdit[];
}

interface SyntheticCompaction {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  details?: {
    zeroLlmUiCompaction?: boolean;
    maskedUiObservations?: number;
    readFiles?: string[];
    modifiedFiles?: string[];
  };
}

interface PiMcpExports {
  THINKING_GEAR_REACTION_TOKENS: number;
  resolveUiFeatures: (raw: unknown) => Record<string, boolean>;
  buildUiObservationMaskStub: (entry: Record<string, unknown>) => string;
  buildZeroLlmUiCompaction: (
    event: unknown,
    ctx: unknown,
    opts?: Record<string, unknown>,
  ) => SyntheticCompaction | undefined;
  registerThinkingBudgetGears: (
    pi: unknown,
    opts?: Record<string, unknown>,
  ) => boolean;
  registerUiObservationMasking: (
    pi: unknown,
    opts?: Record<string, unknown>,
  ) => boolean;
}

interface PiUiObsMetaExports {
  isLocalManagedModel: (model: unknown) => boolean;
  stripLeadingUiInvalidateBaselinesDirectives: (code: unknown) => string;
  extractUiExecObservationMeta: (event: unknown) => {
    windowObs: Array<{
      windowKey: string;
      snapshotId: string;
      baselineId: string | null;
      kind: string;
    }>;
  };
}

async function loadPiMcp(): Promise<PiMcpExports> {
  const url = new URL("../tools/pi-mcp.mjs", import.meta.url).href;
  return (await import(url)) as PiMcpExports;
}

async function loadPiUiObsMeta(): Promise<PiUiObsMetaExports> {
  const url = new URL("../tools/pi-ui-obs-meta.mjs", import.meta.url).href;
  return (await import(url)) as PiUiObsMetaExports;
}

it("masks historical ui_exec observations at watermark while preserving latest, unknown receipts, and zero-LLM synthetic compaction", async () => {
  const {
    buildUiObservationMaskStub,
    buildZeroLlmUiCompaction,
    registerUiObservationMasking,
  } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 4000 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);

  const bigObs = (idx: number, extra: Record<string, unknown> = {}) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: `Window obs #${idx} ` + "x".repeat(4000) },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
          ...extra,
        }),
      },
    ],
  });

  const obs1 = bigObs(1, {
    app_hint:
      "Finder (com.apple.finder): use await v.openItem(nameOrIdx) instead of Return.",
  });
  const obsUnknown = bigObs(2, {
    receipts: [{ server: "computer", method: "click", status: "unknown" }],
  });
  const obs3 = bigObs(3, {
    ui_state_ledger: "<ui_state_ledger>\nmemo.total=5192\n</ui_state_ledger>",
  });

  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");
  const res = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 15000, output: 100 } },
      toolResults: [obs3],
      toolResultEntryIds: ["e3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obsUnknown },
            messages: [obsUnknown],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
        ],
        contextMessages: [obs1, obsUnknown, obs3],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 19000 }),
    },
  ) as MaskTurnEndResult | undefined;

  // Only e1 should be masked at emergency watermark; e2 has unknown receipt and e3 is current turn.
  expect(res?.entries.length).toBe(1);
  const firstEdit = res?.entries[0];
  expect(firstEdit?.targetId).toBe("e1");
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "ui_exec obs #1 masked",
  );
  expect(firstEdit?.replacement.content[0]?.text).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );

  // Anti-KV-thrash epochal gate: between watermark (85%) and emergency (94%), a single
  // modest historical observation (<3 entries and <2000 saved tokens) does not bust KV cache.
  const deferred = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 17000, output: 100 } },
      toolResults: [obs3],
      toolResultEntryIds: ["e3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
        ],
        contextMessages: [obs1, obs3],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 17500 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(deferred).toBeUndefined();

  // Once 3 historical observations accumulate above watermark, one epochal sweep masks them together.
  const obs4 = bigObs(4);
  const obs5 = bigObs(5);
  const batched = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 17000, output: 100 } },
      toolResults: [obs5],
      toolResultEntryIds: ["e5"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: obs3 },
            messages: [obs3],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: obs4 },
            messages: [obs4],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: obs5 },
            messages: [obs5],
          },
        ],
        contextMessages: [obs1, obs3, obs4, obs5],
      },
    },
    {
      model: { contextWindow: 24000 },
      getContextUsage: () => ({ tokens: 17500 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(batched?.entries.map((e) => e.targetId)).toEqual(["e1", "e3", "e4"]);

  // Masking must never register a before_provider_request hook that returns a bogus payload.
  expect(handlers.get("before_provider_request")).toBeUndefined();

  // Dual-hook zero-LLM compaction produces deterministic summary preserving user prompts, app hints, and state ledger.
  const synthetic = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        messagesToSummarize: [
          { role: "user", content: "Export the report to /tmp/out.txt" },
          {
            role: "assistant",
            content: [{ type: "text", text: "Using CSV format per request." }],
          },
          obs1,
          obs3,
        ],
        firstKeptEntryId: "e3",
        tokensBefore: 18500,
      },
    },
    {},
    { enabled: true },
  );
  expect(synthetic).toBeDefined();
  expect(synthetic!.summary).toContain("Zero-LLM UI observation compaction");
  expect(synthetic!.summary).toContain("Export the report to /tmp/out.txt");
  expect(synthetic!.summary).toContain("Using CSV format per request.");
  expect(synthetic!.summary).toContain("<ui_state_ledger>");
  expect(synthetic!.summary).toContain("memo.total=5192");
  expect(synthetic!.summary).toContain(
    "Active app hint: Finder (com.apple.finder)",
  );
  expect(synthetic!.firstKeptEntryId).toBe("e3");

  // Mixed histories containing non-UI tool results defer to Pi's standard LLM compaction.
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          messagesToSummarize: [
            obs1,
            {
              role: "toolResult",
              toolName: "bash",
              isError: false,
              content: [{ type: "text", text: "important shell output" }],
            },
          ],
          firstKeptEntryId: "e3",
          tokensBefore: 18500,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();

  // Split-turn compaction inspects turnPrefixMessages, preserves fileOps, and caps previousSummary.
  const longPreviousSummary = "PREV_HEAD_" + "p".repeat(3000) + "_PREV_TAIL";
  const splitSynthetic = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        isSplitTurn: true,
        previousSummary: longPreviousSummary,
        messagesToSummarize: [obs1],
        turnPrefixMessages: [
          { role: "user", content: "Continue filling invoice #42" },
          obs3,
        ],
        fileOps: {
          read: new Set(["/tmp/input.csv", "/tmp/report.txt"]),
          written: new Set(["/tmp/report.txt"]),
          edited: new Set(["/tmp/notes.md"]),
        },
        firstKeptEntryId: "e4",
        tokensBefore: 21000,
      },
    },
    {},
    { enabled: true },
  );
  expect(splitSynthetic).toBeDefined();
  expect(splitSynthetic!.summary).toContain("Continue filling invoice #42");
  expect(splitSynthetic!.summary).toContain("memo.total=5192");
  expect(splitSynthetic!.summary).toContain("_PREV_TAIL");
  expect(splitSynthetic!.summary).not.toContain("PREV_HEAD_");
  expect(splitSynthetic!.summary).toContain("<read-files>");
  expect(splitSynthetic!.summary).toContain("<modified-files>");
  expect(splitSynthetic!.details?.readFiles).toEqual(["/tmp/input.csv"]);
  expect(splitSynthetic!.details?.modifiedFiles).toEqual([
    "/tmp/notes.md",
    "/tmp/report.txt",
  ]);

  // Split-turn with non-UI tool or oversized prose in turnPrefixMessages defers to LLM compaction.
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          isSplitTurn: true,
          messagesToSummarize: [obs1],
          turnPrefixMessages: [
            {
              role: "toolResult",
              toolName: "bash",
              isError: false,
              content: [{ type: "text", text: "shell build output" }],
            },
          ],
          firstKeptEntryId: "e4",
          tokensBefore: 21000,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();
  expect(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          isSplitTurn: true,
          messagesToSummarize: [obs1],
          turnPrefixMessages: [{ role: "user", content: "w".repeat(3300) }],
          firstKeptEntryId: "e4",
          tokensBefore: 21000,
        },
      },
      {},
      { enabled: true },
    ),
  ).toBeUndefined();

  // Rollback (enabled: false) disables both masking and zero-LLM synthetic compaction.
  expect(registerUiObservationMasking(pi, { enabled: false })).toBe(false);
  expect(
    buildZeroLlmUiCompaction(
      { reason: "threshold", preparation: { messagesToSummarize: [obs1] } },
      {},
      { enabled: false },
    ),
  ).toBeUndefined();

  const stub = buildUiObservationMaskStub({
    seq: 1,
    charLen: 4200,
    imageCount: 1,
    isError: false,
    receipts: ["computer.click:confirmed"],
    generation: 2,
    summaryParsed: true,
  });
  expect(stub).toContain("computer.click:confirmed");
});

it("reads pre-resolved Go UI feature JSON with safe off fallback", async () => {
  const { resolveUiFeatures } = await loadPiMcp();
  expect(resolveUiFeatures(undefined).human_page_bg).toBe(true);
  expect(resolveUiFeatures("off").human_page_bg).toBe(false);
  expect(resolveUiFeatures(undefined).mask).toBe(true);
  expect(resolveUiFeatures("off").mask).toBe(false);
  expect(resolveUiFeatures("off").think_gears).toBe(false);
  const parsed = resolveUiFeatures(
    JSON.stringify({
      mask: false,
      think_gears: true,
      app_hints: false,
      human_page_bg: false,
    }),
  );
  expect(parsed.mask).toBe(false);
  expect(parsed.think_gears).toBe(true);
  expect(parsed.app_hints).toBe(false);
  expect(parsed.human_page_bg).toBe(false);
  expect(parsed.guide_v2).toBe(true);
});

it("applies reaction-gear thinking budgets only on local reasoning backends after clean ui_exec and never on BYOK or Turn 0", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  const bindBudget = (model: string, field = "fixture_budget") =>
    registerThinkingBudgetGears(pi, {
      enabled: true,
      budget: { model, field },
    });
  expect(registerThinkingBudgetGears(pi, { enabled: true })).toBe(false);
  expect(bindBudget("localmodels-lib-inkling/inkling-2-mini", "messages")).toBe(
    false,
  );
  expect(bindBudget("localmodels-lib-inkling/inkling-2-mini")).toBe(true);

  const emit = (event: string, payload: unknown, ctx?: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(event) ?? []) {
      last = fn(payload, ctx);
    }
    return last;
  };

  const localCtx = {
    model: {
      provider: "localmodels-lib-inkling",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18101/v1",
      id: "inkling-2-mini",
      reasoning: true,
    },
  };
  const cloudCtx = {
    model: { provider: "openai", id: "gpt-6.2-sol", reasoning: true },
  };
  const byokCtx = {
    model: {
      provider: "localmodels-byok",
      id: "claude-sonnet-4-6",
      reasoning: true,
    },
  };
  const legacyByokCtx = {
    model: {
      provider: "localmodels",
      id: "localmodels-byok",
      reasoning: true,
    },
  };
  const cleanUiResult = {
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: "window_id=1 ok" },
      { type: "text", text: JSON.stringify({ generation: 1, receipts: [] }) },
    ],
  };

  // Turn 0 is untouched for cloud, BYOK, and local models alike (preserves reasoning_effort).
  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx, localCtx]) {
    expect(
      emit("before_provider_request", { payload: { max_tokens: 4096 } }, ctx),
    ).toBeUndefined();
  }
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // Non-UI tool runs (e.g. bash) leave local requests untouched.
  emit("tool_result", {
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "ok" }],
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // After a clean ui_exec result, local backend shifts to reaction gear (96), while cloud and BYOK stay untouched.
  emit("tool_result", cleanUiResult);
  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx]) {
    expect(
      emit("before_provider_request", { payload: { max_tokens: 4096 } }, ctx),
    ).toBeUndefined();
  }

  for (const model of [
    { ...localCtx.model, id: "different" },
    { ...localCtx.model, provider: "polystrata" },
    { ...localCtx.model, api: "openai-responses" },
  ]) {
    expect(
      emit("before_provider_request", { payload: {} }, { model }),
    ).toBeUndefined();
  }
  expect(
    emit(
      "before_provider_request",
      { payload: { fixture_budget: 128 } },
      localCtx,
    ),
  ).toBeUndefined();
  const turn1 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096, messages: [] } },
    localCtx,
  ) as Record<string, unknown>;
  expect(turn1.fixture_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  expect(turn1.max_tokens).toBe(4096);
  expect("payload" in turn1).toBe(false);
  emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // After a bot_wall / error result, returns to unmodified planning effort (no reasoning_budget injected).
  emit("tool_result", {
    toolName: "mcp__computer__ui_exec",
    isError: true,
    content: [{ type: "text", text: "COMPUTER_BOT_WALL detected" }],
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // After recovery with a clean ui_exec, reaction gear resumes and HTTP 400 auto-disables that model.
  emit("tool_result", cleanUiResult);
  const turn3 = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx,
  ) as Record<string, unknown>;
  expect(turn3.fixture_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  emit("after_provider_response", { status: 400, headers: {} });
  emit("message_end", {
    message: { role: "assistant", stopReason: "error" },
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ),
  ).toBeUndefined();

  // OpenAI-compatible SDK throws HTTP 400 before after_provider_response fires: message_end structured status auto-disables.
  const localCtx2 = {
    model: {
      provider: "localmodels-lib-vllm",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18102/v1",
      id: "qwen3-8b",
      reasoning: true,
    },
  };
  handlers.clear();
  expect(bindBudget("localmodels-lib-vllm/qwen3-8b")).toBe(true);
  emit("tool_result", cleanUiResult);
  const firstVllm = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx2,
  ) as Record<string, unknown>;
  expect(firstVllm.fixture_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  emit("message_end", {
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: '400 {"error":{"code":"invalid_request_error"}}',
    },
  });
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx2,
    ),
  ).toBeUndefined();

  // JSON-only HTTP 400 error (no "400 " prefix, outer status field after nested error.code/type)
  // must not throw on missing state.tokens and must still auto-disable the model.
  const localCtxJson400 = {
    model: {
      provider: "localmodels-lib-omlx",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:18103/v1",
      id: "qwen3-14b",
      reasoning: true,
    },
  };
  handlers.clear();
  expect(bindBudget("localmodels-lib-omlx/qwen3-14b")).toBe(true);
  emit("tool_result", cleanUiResult);
  const firstOmlx = emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtxJson400,
  ) as Record<string, unknown>;
  expect(firstOmlx.fixture_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  expect(() =>
    emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage:
          '{"error":{"type":"invalid_request_error","code":"invalid_param"},"status":400}',
      },
    }),
  ).not.toThrow();
  expect(
    emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtxJson400,
    ),
  ).toBeUndefined();

  // Legacy provider aliases cannot opt in without an exact Kit selector.
  emit("tool_result", cleanUiResult);
  expect(
    emit(
      "before_provider_request",
      { payload: {} },
      { model: { ...localCtx.model, provider: "localmodels" } },
    ),
  ).toBeUndefined();

  // Rollback disables gears cleanly.
  expect(registerThinkingBudgetGears(pi, { enabled: false })).toBe(false);
});

it("guards thinking gears against cross-alias budgets, disabled thinking, structured JSON, stale 400 attribution, QuickJS state resets, and HTTP 422", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();

  const makeHarness = (modelSelector: string, field = "reasoning_budget") => {
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, fn: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    expect(
      registerThinkingBudgetGears(pi, {
        enabled: true,
        budget: { model: modelSelector, field },
      }),
    ).toBe(true);
    const emit = (event: string, payload: unknown, ctx?: unknown) => {
      let last: unknown;
      for (const fn of handlers.get(event) ?? []) {
        last = fn(payload, ctx);
      }
      return last;
    };
    return { emit };
  };

  const localCtx = {
    model: {
      provider: "localmodels-lib-omlx-qwen36",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8000/v1",
      id: "Qwen3.6-35B-A3B",
      reasoning: true,
    },
  };
  const cleanUiResult = {
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: "window_id=1 ok" },
      { type: "text", text: JSON.stringify({ generation: 2, receipts: [] }) },
    ],
  };

  // 1. Cross-alias budget keys, explicit thinking-disabled controls, and
  // structured json_schema payloads skip injection without blacklisting.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    for (const skippedPayload of [
      { reasoning_budget_tokens: 512, max_tokens: 4096 },
      { thinking_budget: 256, max_tokens: 4096 },
      { thinking_budget_tokens: 256, max_tokens: 4096 },
      { reasoning_effort: "none", max_tokens: 4096 },
      { reasoning_effort: "OFF", max_tokens: 4096 },
      { enable_thinking: false, max_tokens: 4096 },
      { chat_template_kwargs: { enable_thinking: false }, max_tokens: 4096 },
      { thinking: { type: "disabled" }, max_tokens: 4096 },
      { thinking: { type: "enabled", budget_tokens: 0 }, max_tokens: 4096 },
      {
        response_format: {
          type: "json_schema",
          json_schema: { name: "x", schema: { type: "object" } },
        },
        max_tokens: 4096,
      },
    ]) {
      expect(
        emit("before_provider_request", { payload: skippedPayload }, localCtx),
      ).toBeUndefined();
    }

    // Normal reaction turn still injects cleanly after all skipped cases.
    const injected = emit(
      "before_provider_request",
      { payload: { reasoning_effort: "medium", max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(injected.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);

    // Non-injected request followed by HTTP 400 (without an intervening
    // message_end) must NOT falsely disable the model via stale attribution.
    expect(
      emit(
        "before_provider_request",
        { payload: { reasoning_effort: "none", max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
    emit("after_provider_response", { status: 400, headers: {} });
    const stillActive = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(stillActive.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);

    // QuickJS state_reset=true returns to planning gear until next clean turn.
    emit("tool_result", {
      toolName: "mcp__computer__ui_exec",
      isError: false,
      content: [
        { type: "text", text: "window_id=1 reset" },
        {
          type: "text",
          text: JSON.stringify({
            generation: 3,
            state_reset: true,
            receipts: [],
          }),
        },
      ],
    });
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  // 2. HTTP 422 (FastAPI/oMLX extra_forbidden) auto-disables via
  // after_provider_response AND via message_end structured status.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget_tokens",
    );
    emit("tool_result", cleanUiResult);
    const first = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(first.reasoning_budget_tokens).toBe(THINKING_GEAR_REACTION_TOKENS);
    emit("after_provider_response", { status: 422, headers: {} });
    emit("message_end", {
      message: { role: "assistant", stopReason: "error" },
    });
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget_tokens",
    );
    emit("tool_result", cleanUiResult);
    const first = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(first.reasoning_budget_tokens).toBe(THINKING_GEAR_REACTION_TOKENS);
    emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage:
          '{"detail":[{"type":"extra_forbidden","loc":["body","reasoning_budget_tokens"]}],"status":422}',
      },
    });
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }
});

it("handles Pi wire thinking controls, json_object, and per-request FIFO attribution under interleaving warmup and streaming 422s", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();

  const makeHarness = (modelSelector: string, field = "reasoning_budget") => {
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, fn: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
    };
    expect(
      registerThinkingBudgetGears(pi, {
        enabled: true,
        budget: { model: modelSelector, field },
      }),
    ).toBe(true);
    const emit = (event: string, payload: unknown, ctx?: unknown) => {
      let last: unknown;
      for (const fn of handlers.get(event) ?? []) {
        last = fn(payload, ctx);
      }
      return last;
    };
    return { emit };
  };

  const localCtx = {
    model: {
      provider: "localmodels-lib-omlx-qwen36",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:8000/v1",
      id: "Qwen3.6-35B-A3B",
      reasoning: true,
    },
  };
  const cleanUiResult = {
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: "window_id=1 ok" },
      { type: "text", text: JSON.stringify({ generation: 2, receipts: [] }) },
    ],
  };

  // 1. P2-2: Pi wire controls (thinking_token_budget, thinking: "none",
  // reasoning.effort: "none", reasoning.enabled: false) and json_object skip injection.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    for (const payload of [
      { thinking_token_budget: 256, max_tokens: 4096 },
      { reasoning_token_budget: 256, max_tokens: 4096 },
      { thinking: "none", max_tokens: 4096 },
      { thinking: "disabled", max_tokens: 4096 },
      { thinking: "off", max_tokens: 4096 },
      { thinking: false, max_tokens: 4096 },
      { thinking: { enabled: false }, max_tokens: 4096 },
      { reasoning: { effort: "none" }, max_tokens: 4096 },
      { reasoning: { effort: "off" }, max_tokens: 4096 },
      { reasoning: { enabled: false }, max_tokens: 4096 },
      { response_format: { type: "json_object" }, max_tokens: 4096 },
      {
        text: { format: { type: "json_object" } },
        max_tokens: 4096,
      },
    ]) {
      expect(
        emit("before_provider_request", { payload }, localCtx),
        JSON.stringify(payload),
      ).toBeUndefined();
      emit("after_provider_response", { status: 200, headers: {} }, localCtx);
    }
    const normal = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(normal.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  }

  // 2. P2-3 Scenario 1a: 1-token warmup interleaved BEFORE injected request A's
  // HTTP 422 must NOT overwrite A's attribution; A's 422 disables future injection.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    const reqA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    // Concurrent 1-token warmup probe arrives before A's 422.
    expect(
      emit("before_provider_request", { payload: { max_tokens: 1 } }, localCtx),
    ).toBeUndefined();
    // A fails with HTTP 422, then warmup returns 200.
    emit("after_provider_response", { status: 422, headers: {} });
    emit("after_provider_response", { status: 200, headers: {} });
    // Next turn MUST NOT inject again.
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  // 3. P2-3 Scenario 1b: 1-token warmup interleaved before A's message_end 422 error.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    const reqA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    expect(
      emit("before_provider_request", { payload: { max_tokens: 1 } }, localCtx),
    ).toBeUndefined();
    emit("message_end", {
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: '{"status":422,"detail":"extra_forbidden"}',
      },
    });
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  // 4. P2-3 Scenario 2a & 2b: HTTP 422 for skipped request B during A's stream
  // must NOT disable A's model (both with and without prior status 200 event).
  for (const emitInitial200 of [true, false]) {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    const reqA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    if (emitInitial200) {
      emit("after_provider_response", { status: 200, headers: {} });
    }
    emit("message_start", { message: { role: "assistant" } });
    // Request B arrives during A's active stream and is skipped.
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
    // Request B receives HTTP 422 during A's stream.
    emit("after_provider_response", { status: 422, headers: {} });
    // Request A finishes cleanly.
    emit("message_end", {
      message: { role: "assistant", stopReason: "stop" },
    });
    // Next reaction turn MUST still inject 96.
    const nextTurn = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(nextTurn.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  }

  // 5. Bounded FIFO queue prevents unbounded growth on dropped responses and
  // isolates unrelated models when ctx.model is supplied.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    const otherModelCtx = {
      model: {
        provider: "openai",
        id: "gpt-4o",
        reasoning: false,
      },
    };
    emit("tool_result", cleanUiResult);
    for (let i = 0; i < 40; i += 1) {
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096, reasoning_effort: "none" } },
        localCtx,
      );
    }
    emit("tool_result", cleanUiResult);
    const injectedA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(injectedA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        otherModelCtx,
      ),
    ).toBeUndefined();
    // 422 attributed to otherModelCtx must NOT disable localCtx.
    emit(
      "after_provider_response",
      { status: 422, headers: {} },
      otherModelCtx,
    );
    const stillActive = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(stillActive.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    // 422 attributed to localCtx disables localCtx cleanly.
    emit("after_provider_response", { status: 422, headers: {} }, localCtx);
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  // 6. R3 P2-1a: Out-of-order 1-token warmup HTTP 200 BEFORE injected A fails
  // via message_start + message_end HTTP 422 must preserve A's attribution and
  // disable future reaction-gear injection.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    const reqA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    // Overlapping 1-token warmup completes FIRST with HTTP 200.
    expect(
      emit("before_provider_request", { payload: { max_tokens: 1 } }, localCtx),
    ).toBeUndefined();
    emit("after_provider_response", { status: 200, headers: {} }, localCtx);
    // Injected A fails pre-stream with HTTP 422 through message_start/message_end.
    const errMsg = {
      role: "assistant",
      stopReason: "error",
      errorMessage: JSON.stringify({ status: 422 }),
    };
    emit("message_start", { message: errMsg }, localCtx);
    emit("message_end", { message: errMsg }, localCtx);
    emit("agent_end", {});
    emit("agent_start", {});
    emit("tool_result", cleanUiResult);
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  // 7. R3 P2-1b: Out-of-order warmup HTTP 200 BEFORE injected A's direct
  // after_provider_response HTTP 422 also disables future injection.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    const reqA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    expect(
      emit("before_provider_request", { payload: { max_tokens: 1 } }, localCtx),
    ).toBeUndefined();
    emit("after_provider_response", { status: 200, headers: {} }, localCtx);
    emit("after_provider_response", { status: 422, headers: {} }, localCtx);
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  // 8. R3 P2-1c: When injected A gets HTTP 200 and streams cleanly while
  // warmup B is still in flight, B's late HTTP 422 on the next turn must NOT
  // disable the next injected request A2.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    const reqA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    expect(
      emit("before_provider_request", { payload: { max_tokens: 1 } }, localCtx),
    ).toBeUndefined();
    // A receives HTTP 200 and streams to completion.
    emit("after_provider_response", { status: 200, headers: {} }, localCtx);
    emit("message_start", { message: { role: "assistant" } }, localCtx);
    emit(
      "message_end",
      { message: { role: "assistant", stopReason: "stop" } },
      localCtx,
    );
    // Next turn sends injected A2; warmup B then returns a late HTTP 422.
    emit("tool_result", cleanUiResult);
    const reqA2 = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA2.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    emit("after_provider_response", { status: 422, headers: {} }, localCtx);
    // A2 finishes cleanly -> model MUST remain enabled on the following turn.
    emit("message_start", { message: { role: "assistant" } }, localCtx);
    emit(
      "message_end",
      { message: { role: "assistant", stopReason: "stop" } },
      localCtx,
    );
    const nextTurn = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(nextTurn.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  }

  // 9. R3 P2-1d: Consuming HTTP 200 followed by message_start for request A1
  // must NOT double-consume a second pending injected request A2.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    const reqA1 = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA1.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    const reqA2 = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(reqA2.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    // A1 receives 200 + message_start + message_end(stop).
    emit("after_provider_response", { status: 200, headers: {} }, localCtx);
    emit("message_start", { message: { role: "assistant" } }, localCtx);
    emit(
      "message_end",
      { message: { role: "assistant", stopReason: "stop" } },
      localCtx,
    );
    // A2 then fails pre-stream with 422 -> MUST still disable the model.
    const errA2 = {
      role: "assistant",
      stopReason: "error",
      errorMessage: JSON.stringify({ status: 422 }),
    };
    emit("message_start", { message: errA2 }, localCtx);
    emit("message_end", { message: errA2 }, localCtx);
    expect(
      emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ),
    ).toBeUndefined();
  }

  // 10. R3 P2-1e: An evicted warmup's late HTTP 422 must NOT disable an
  // unrelated newer injected request.
  {
    const { emit } = makeHarness(
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "reasoning_budget",
    );
    emit("tool_result", cleanUiResult);
    for (let i = 0; i < 18; i += 1) {
      expect(
        emit(
          "before_provider_request",
          { payload: { max_tokens: 1 } },
          localCtx,
        ),
      ).toBeUndefined();
    }
    const injectedA = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(injectedA.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
    // 17 warmups return 200, then the 18th (evicted) warmup returns late 422.
    for (let i = 0; i < 17; i += 1) {
      emit("after_provider_response", { status: 200, headers: {} }, localCtx);
    }
    emit("after_provider_response", { status: 422, headers: {} }, localCtx);
    // Injected A completes cleanly -> model must remain enabled.
    emit("message_start", { message: { role: "assistant" } }, localCtx);
    emit(
      "message_end",
      { message: { role: "assistant", stopReason: "stop" } },
      localCtx,
    );
    const nextTurn = emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) as Record<string, unknown>;
    expect(nextTurn.reasoning_budget).toBe(THINKING_GEAR_REACTION_TOKENS);
  }
});

it("attributes overlapping non-injected 200s, anonymous 422 orderings, and identified eviction counts cleanly in real Pi and hook traces", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();

  // 1. Real Pi OpenAI completions loopback: an overlapping non-injected
  // request (warmup, thinking-disabled with or without message events) that
  // returns HTTP 200 first must never mask an injected request's HTTP 422.
  const piPkgDir = realpathSync(
    path.resolve(
      import.meta.dirname,
      "../node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  const piAiUrl = pathToFileURL(
    path.resolve(piPkgDir, "../pi-ai/dist/api/openai-completions.js"),
  ).href;
  const { stream } = (await import(piAiUrl)) as {
    stream: (
      model: Record<string, unknown>,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => { result: () => Promise<Record<string, unknown>> };
  };

  for (const mode of ["none", "warm", "disabled", "disabled+message"]) {
    const handlers: Record<string, Handler> = {};
    let resolveSeen!: () => void;
    const seen = new Promise<void>((resolve) => {
      resolveSeen = resolve;
    });
    let resolveRelease!: () => void;
    const release = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    const server = createServer((req, res) => {
      void (async () => {
        let raw = "";
        for await (const chunk of req) {
          raw += String(chunk);
        }
        const body = JSON.parse(raw) as Record<string, unknown>;
        if (body.reasoning_budget === THINKING_GEAR_REACTION_TOKENS) {
          resolveSeen();
          await release;
          res.writeHead(422, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: "invalid option", status: 422 },
            }),
          );
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          );
        }
      })();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address() as AddressInfo;
      const model = {
        provider: "localmodels-lib-omlx-qwen36",
        id: "Qwen3.6",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        reasoning: true,
        thinkingLevelMap: { off: "none" },
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 8192,
      };
      expect(
        registerThinkingBudgetGears(
          {
            on(name: string, fn: Handler) {
              handlers[name] = fn;
            },
          },
          {
            enabled: true,
            budget: {
              field: "reasoning_budget",
              model: `${model.provider}/${model.id}`,
            },
          },
        ),
      ).toBe(true);
      const clean = () =>
        handlers.tool_result?.({
          toolName: "mcp__computer__ui_exec",
          content: [{ type: "text", text: "ok" }],
        });
      const runCall = (
        maxTokens: number,
        reasoningEffort: string | undefined,
      ) =>
        stream(
          model,
          {
            messages: [{ role: "user", content: "ok", timestamp: Date.now() }],
          },
          {
            apiKey: "fixture",
            maxTokens,
            reasoningEffort,
            maxRetries: 0,
            onPayload: (payload: unknown) =>
              handlers.before_provider_request?.({ payload }, { model }),
            onResponse: (response: unknown) => {
              handlers.after_provider_response?.(response, { model });
            },
          },
        ).result();

      clean();
      const injectedCall = runCall(4096, "high");
      await Promise.race([
        seen,
        injectedCall.then(() => {
          throw new Error(`expected injected request for mode ${mode}`);
        }),
      ]);
      if (mode !== "none") {
        const otherMsg = await runCall(mode === "warm" ? 1 : 4096, undefined);
        expect(otherMsg.stopReason).toBe("stop");
        if (mode === "disabled+message") {
          handlers.message_start?.({ message: otherMsg }, { model });
          handlers.message_end?.({ message: otherMsg }, { model });
        }
      }
      resolveRelease();
      const rejectedMsg = await injectedCall;
      expect(rejectedMsg.stopReason).toBe("error");
      handlers.message_start?.({ message: rejectedMsg }, { model });
      handlers.message_end?.({ message: rejectedMsg }, { model });
      handlers.agent_end?.({});
      handlers.agent_start?.({});
      clean();
      const nextPayload = handlers.before_provider_request?.(
        { payload: { max_tokens: 4096 } },
        { model },
      ) as Record<string, unknown> | undefined;
      expect(nextPayload?.reasoning_budget, mode).toBeUndefined();
    } finally {
      resolveRelease();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  // 2. Anonymous response-ordering matrix across warmups, thinking-disabled
  // calls, structured-output calls, explicit budgets, and overflow evictions.
  const model = {
    provider: "localmodels-lib-omlx-qwen36",
    id: "Qwen3.6",
    reasoning: true,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:8000/v1",
  };
  const runTrace = (seq: string) => {
    const handlers: Record<string, Handler> = {};
    expect(
      registerThinkingBudgetGears(
        {
          on(name: string, fn: Handler) {
            handlers[name] = fn;
          },
        },
        {
          enabled: true,
          budget: {
            field: "reasoning_budget",
            model: `${model.provider}/${model.id}`,
          },
        },
      ),
    ).toBe(true);
    const request = (payload: Record<string, unknown>) =>
      (
        handlers.before_provider_request?.({ payload }, { model }) as
          | Record<string, unknown>
          | undefined
      )?.reasoning_budget;
    const clean = () =>
      handlers.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
    const injected: Array<unknown> = [];
    for (const op of seq) {
      const msg = (error: boolean) => ({
        message: {
          role: "assistant",
          stopReason: error ? "error" : "stop",
          ...(error ? { errorMessage: JSON.stringify({ status: 422 }) } : {}),
        },
      });
      if (op === "T") clean();
      if (op === "I") injected.push(request({ max_tokens: 4096 }));
      if (op === "W") request({ max_tokens: 1 });
      if (op === "S") {
        request({ max_tokens: 4096, reasoning_effort: "none" });
      }
      if (op === "J") {
        request({
          max_tokens: 4096,
          response_format: { type: "json_object" },
        });
      }
      if (op === "B") {
        request({ max_tokens: 4096, reasoning_budget: 256 });
      }
      if (op === "O" || op === "R") {
        handlers.after_provider_response?.(
          { status: op === "O" ? 200 : 422, headers: {} },
          { model },
        );
      }
      if (op === "M" || op === "E") {
        handlers.message_start?.(msg(op === "E"), { model });
        handlers.message_end?.(msg(op === "E"), { model });
      }
    }
    handlers.agent_end?.({});
    handlers.agent_start?.({});
    clean();
    return {
      injected,
      next: request({ max_tokens: 4096 }) ?? null,
    };
  };

  for (const seq of [
    "TIE",
    "TIWOE",
    "TIIOME",
    "TISOE",
    "TISOME",
    "TIJOE",
    "TIJOME",
    "TIBOE",
    "TIBOME",
    "TSIOE",
    "TSIOME",
    "T" + "S".repeat(18) + "I" + "O".repeat(18) + "M".repeat(18) + "E",
    "TIWOR",
    "TIWRO",
  ]) {
    expect(runTrace(seq).next, seq).toBeNull();
  }

  for (const seq of [
    "WTIOMR",
    "WTIORM",
    "WTIR",
    "TIWORM",
    "T" + "W".repeat(18) + "I" + "O".repeat(17) + "ROM",
    "WTI" + "W".repeat(17) + "O".repeat(17) + "ROM",
    "WTI" + "W".repeat(32) + "O".repeat(32) + "ROM",
    "TSIREM",
  ]) {
    expect(runTrace(seq).next, seq).toBe(THINKING_GEAR_REACTION_TOKENS);
  }

  // 3. Evicted identified non-injected requests must decrement cleanly across
  // forward, reverse, and mixed non-warmup arrivals without swallowing a later
  // anonymous HTTP 422 on an injected call.
  for (const order of ["fifo", "reverse"] as const) {
    for (const kind of ["warmup", "disabled"] as const) {
      for (const count of [16, 17, 32, 128]) {
        const handlers: Record<string, Handler> = {};
        expect(
          registerThinkingBudgetGears(
            {
              on(name: string, fn: Handler) {
                handlers[name] = fn;
              },
            },
            {
              enabled: true,
              budget: {
                field: "reasoning_budget",
                model: `${model.provider}/${model.id}`,
              },
            },
          ),
        ).toBe(true);
        const nonInjectedPayload =
          kind === "warmup"
            ? { max_tokens: 1 }
            : { max_tokens: 4096, reasoning_effort: "none" };
        for (let i = 0; i < count; i += 1) {
          handlers.before_provider_request?.(
            { requestId: String(i), payload: nonInjectedPayload },
            { model },
          );
        }
        for (let i = 0; i < count; i += 1) {
          const id = order === "fifo" ? i : count - 1 - i;
          handlers.after_provider_response?.(
            { requestId: String(id), status: 200, headers: {} },
            { model },
          );
        }
        const clean = () =>
          handlers.tool_result?.({
            toolName: "mcp__computer__ui_exec",
            content: [{ type: "text", text: "ok" }],
          });
        clean();
        const initial = (
          handlers.before_provider_request?.(
            { payload: { max_tokens: 4096 } },
            { model },
          ) as Record<string, unknown> | undefined
        )?.reasoning_budget;
        expect(initial, `${order}/${kind}/${count}`).toBe(
          THINKING_GEAR_REACTION_TOKENS,
        );
        let swallowed = 0;
        for (let i = 0; i < count + 1; i += 1) {
          handlers.after_provider_response?.(
            { status: 422, headers: {} },
            { model },
          );
          clean();
          const next = (
            handlers.before_provider_request?.(
              { payload: { max_tokens: 4096 } },
              { model },
            ) as Record<string, unknown> | undefined
          )?.reasoning_budget;
          if (next !== THINKING_GEAR_REACTION_TOKENS) {
            break;
          }
          swallowed += 1;
        }
        expect(swallowed, `${order}/${kind}/${count}`).toBe(0);
      }
    }
  }

  // 4. Full real Pi 1.5.2 loopback overlap matrix: every combination of
  // overlapping non-injected request type (disabled, structured, warmup,
  // warmup+message, explicit budget), held-first ordering, and rejected target
  // resolves via per-request transport ownership without false disables or
  // missed rejections, even with spoofed budget text inside huge prompts or
  // retryable 500 -> 422 attempts.
  for (const other of [
    "disabled",
    "structured",
    "warm",
    "warm+message",
    "explicit",
  ] as const) {
    for (const first of ["injected", "other"] as const) {
      for (const rejected of ["injected", "other"] as const) {
        const warm = other.startsWith("warm");
        const handlers: Record<string, Handler> = {};
        let resolveSeen!: () => void;
        const seen = new Promise<void>((resolve) => {
          resolveSeen = resolve;
        });
        let resolveRelease!: () => void;
        const release = new Promise<void>((resolve) => {
          resolveRelease = resolve;
        });
        const server = createServer((req, res) => {
          void (async () => {
            let raw = "";
            for await (const chunk of req) {
              raw += String(chunk);
            }
            const body = JSON.parse(raw) as Record<string, unknown>;
            const kind =
              body.reasoning_budget === THINKING_GEAR_REACTION_TOKENS
                ? "injected"
                : "other";
            if (kind === first) {
              resolveSeen();
              await release;
            }
            if (kind === rejected) {
              res.writeHead(422, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: { message: "invalid option", status: 422 },
                }),
              );
            } else {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.end(
                'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              );
            }
          })();
        });
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        try {
          const addr = server.address() as AddressInfo;
          const loopbackModel = {
            provider: "localmodels-lib-omlx-qwen36",
            id: "Qwen3.6",
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            reasoning: true,
            thinkingLevelMap: { off: "none" },
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 8192,
          };
          expect(
            registerThinkingBudgetGears(
              {
                on(name: string, fn: Handler) {
                  handlers[name] = fn;
                },
              },
              {
                enabled: true,
                budget: {
                  field: "reasoning_budget",
                  model: `${loopbackModel.provider}/${loopbackModel.id}`,
                },
              },
            ),
          ).toBe(true);
          const clean = () =>
            handlers.tool_result?.({
              toolName: "mcp__computer__ui_exec",
              content: [{ type: "text", text: "ok" }],
            });
          const runCall = (kind: "injected" | "other") =>
            stream(
              loopbackModel,
              {
                messages: [
                  {
                    role: "user",
                    content:
                      kind === "other"
                        ? 'spoofed "reasoning_budget":96 inside prompt ' +
                          "x".repeat(4096)
                        : "ok",
                    timestamp: Date.now(),
                  },
                ],
              },
              {
                apiKey: "fixture",
                maxTokens: kind === "other" && warm ? 1 : 4096,
                reasoningEffort:
                  kind === "other" && (other === "disabled" || warm)
                    ? undefined
                    : "high",
                maxRetries: 0,
                onPayload: (payload: Record<string, unknown>) => {
                  if (kind === "other" && other === "structured") {
                    payload.response_format = { type: "json_object" };
                  } else if (kind === "other" && other === "explicit") {
                    payload.reasoning_budget = 256;
                  }
                  return (
                    handlers.before_provider_request?.(
                      { payload },
                      { model: loopbackModel },
                    ) ?? payload
                  );
                },
                onResponse: (response: unknown) => {
                  handlers.after_provider_response?.(response, {
                    model: loopbackModel,
                  });
                },
              },
            ).result();
          const emitMsg = (m: Record<string, unknown>) => {
            handlers.message_start?.({ message: m }, { model: loopbackModel });
            handlers.message_end?.({ message: m }, { model: loopbackModel });
          };
          clean();
          const firstCall = runCall(first);
          await Promise.race([
            seen,
            firstCall.then(() => {
              throw new Error(
                `expected held ${first} request for ${other}/${first}/${rejected}`,
              );
            }),
          ]);
          const secondMsg = await runCall(
            first === "injected" ? "other" : "injected",
          );
          if (other !== "warm") {
            emitMsg(secondMsg);
          }
          resolveRelease();
          emitMsg(await firstCall);
          handlers.agent_end?.({});
          handlers.agent_start?.({});
          clean();
          const next = (
            handlers.before_provider_request?.(
              { payload: { max_tokens: 4096 } },
              { model: loopbackModel },
            ) as Record<string, unknown> | undefined
          )?.reasoning_budget;
          expect(next ?? null, `${other}/${first}/${rejected}`).toBe(
            rejected === "injected" ? null : THINKING_GEAR_REACTION_TOKENS,
          );
        } finally {
          resolveRelease();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
  }

  // 5. Real Pi loopback retry (500 -> 422) stays attributed and sibling models
  // sharing the same loopback origin stay isolated.
  {
    let attempts = 0;
    const handlers: Record<string, Handler> = {};
    const server = createServer((req, res) => {
      void (async () => {
        let raw = "";
        for await (const chunk of req) {
          raw += String(chunk);
        }
        const body = JSON.parse(raw) as Record<string, unknown>;
        if (body.model === "Qwen3-8B") {
          res.writeHead(422, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: { message: "sibling model error", status: 422 },
            }),
          );
          return;
        }
        attempts += 1;
        if (attempts === 1) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "transient 500" } }));
          return;
        }
        res.writeHead(422, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "invalid budget", status: 422 },
          }),
        );
      })();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
      const primaryModel = {
        provider: "localmodels-lib-omlx-qwen36",
        id: "Qwen3.6",
        api: "openai-completions",
        baseUrl,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 8192,
      };
      const siblingModel = { ...primaryModel, id: "Qwen3-8B" };
      expect(
        registerThinkingBudgetGears(
          {
            on(name: string, fn: Handler) {
              handlers[name] = fn;
            },
          },
          {
            enabled: true,
            budget: {
              field: "reasoning_budget",
              model: `${primaryModel.provider}/${primaryModel.id}`,
            },
          },
        ),
      ).toBe(true);
      handlers.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
      // Sibling model on the same origin getting 422 with explicit 96 must not
      // disable the primary model.
      const sibMsg = await stream(
        siblingModel,
        { messages: [{ role: "user", content: "ok", timestamp: Date.now() }] },
        {
          apiKey: "fixture",
          maxTokens: 4096,
          maxRetries: 0,
          onPayload: (payload: Record<string, unknown>) => ({
            ...payload,
            reasoning_budget: THINKING_GEAR_REACTION_TOKENS,
          }),
        },
      ).result();
      expect(sibMsg.stopReason).toBe("error");
      // Primary model retries 500 -> 422 without re-running onPayload; the
      // second attempt's 422 must still disable future injection.
      const retryMsg = await stream(
        primaryModel,
        { messages: [{ role: "user", content: "ok", timestamp: Date.now() }] },
        {
          apiKey: "fixture",
          maxTokens: 4096,
          reasoningEffort: "high",
          maxRetries: 1,
          maxRetryDelayMs: 5,
          onPayload: (payload: unknown) =>
            handlers.before_provider_request?.(
              { payload },
              { model: primaryModel },
            ) ?? payload,
        },
      ).result();
      expect(attempts).toBe(2);
      expect(retryMsg.stopReason).toBe("error");
      handlers.message_start?.({ message: retryMsg }, { model: primaryModel });
      handlers.message_end?.({ message: retryMsg }, { model: primaryModel });
      handlers.agent_end?.({});
      handlers.agent_start?.({});
      handlers.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
      expect(
        handlers.before_provider_request?.(
          { payload: { max_tokens: 4096 } },
          { model: primaryModel },
        ),
      ).toBeUndefined();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 30_000);

it("skips keepOne masking in real Pi when post-edit fallback would trigger premature threshold auto-compaction", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();
  const piModule = (await import(
    new URL(
      "../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js",
      import.meta.url,
    ).href
  )) as {
    createAgentSession: (opts: Record<string, unknown>) => Promise<{
      session: {
        agent: { streamFunction: unknown };
        subscribe: (
          fn: (event: { type: string; reason?: string }) => void,
        ) => void;
        prompt: (text: string) => Promise<void>;
        dispose: () => Promise<void> | void;
      };
    }>;
    DefaultResourceLoader: new (opts: Record<string, unknown>) => {
      reload: () => Promise<void>;
    };
    SessionManager: {
      create: (
        cwd: string,
        sessionDir: string,
      ) => {
        getBranch: () => Array<{ type: string; targetId?: string }>;
      };
    };
    SettingsManager: {
      inMemory: (settings: Record<string, unknown>) => unknown;
    };
  };

  const root = mkdtempSync(path.join(os.tmpdir(), "linger-pi-keepone-"));
  try {
    const agentDir = path.join(root, "agent");
    const sessionDir = path.join(root, "sessions");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          localmodels: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "openai-completions",
            apiKey: "fixture",
            models: [
              { id: "test-model", contextWindow: 16000, maxTokens: 2048 },
            ],
          },
        },
      }),
    );

    const model = {
      id: "test-model",
      name: "test-model",
      api: "openai-completions",
      provider: "localmodels",
      baseUrl: "http://127.0.0.1:1/v1",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 16000,
      maxTokens: 2048,
    };

    let toolCallSeq = 0;
    const uiExecAndMaskingExtension = (pi: {
      on: (event: string, fn: Handler) => void;
      getSettings?: () => unknown;
      registerTool: (def: Record<string, unknown>) => void;
    }) => {
      pi.registerTool({
        name: "mcp__computer__ui_exec",
        label: "ui_exec",
        description: "Test UI observation tool",
        parameters: { type: "object", properties: {} },
        async execute() {
          toolCallSeq += 1;
          const payload =
            toolCallSeq === 1
              ? "Observation #1 " + "alpha ".repeat(1400)
              : "Observation #2 " + "beta ".repeat(4000);
          return {
            content: [
              { type: "text", text: payload },
              ...(toolCallSeq === 2
                ? [
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                    { type: "image", data: "AA==", mimeType: "image/png" },
                  ]
                : []),
              {
                type: "text",
                text: JSON.stringify({
                  generation: toolCallSeq,
                  receipts: [
                    {
                      server: "computer",
                      method: "observe",
                      status: "confirmed",
                    },
                  ],
                }),
              },
            ],
          };
        },
      });
      registerUiObservationMasking(pi, { enabled: true });
    };

    const resourceLoader = new piModule.DefaultResourceLoader({
      cwd: root,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [uiExecAndMaskingExtension],
    });
    await resourceLoader.reload();

    const sessionManager = piModule.SessionManager.create(root, sessionDir);
    // compactThreshold = 16000 - 2000 = 14000; watermark = 11900; emergency = 13160.
    const settingsManager = piModule.SettingsManager.inMemory({
      retry: { enabled: false },
      compaction: { enabled: true, reserveTokens: 2000, keepRecentTokens: 500 },
    });

    const { session } = await piModule.createAgentSession({
      cwd: root,
      agentDir,
      model,
      thinkingLevel: "off",
      resourceLoader,
      sessionManager,
      settingsManager,
    });

    const scriptedMessages = [
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        usage: {
          input: 500,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 560,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [
          {
            type: "toolCall",
            id: "call_ui_1",
            name: "mcp__computer__ui_exec",
            arguments: {},
          },
        ],
        timestamp: Date.now(),
      },
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "toolUse",
        usage: {
          input: 1200,
          output: 60,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1260,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [
          {
            type: "toolCall",
            id: "call_ui_2",
            name: "mcp__computer__ui_exec",
            arguments: {},
          },
        ],
        timestamp: Date.now(),
      },
      // Provider reports 13,400 tokens (above emergency 13,160, below compactThreshold 14,000),
      // while Pi's chars/4 + image fallback after masking only obs #1 still exceeds 14,000.
      {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        stopReason: "stop",
        usage: {
          input: 13300,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 13400,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        content: [{ type: "text", text: "Observed both UI states." }],
        timestamp: Date.now(),
      },
    ];

    session.agent.streamFunction = () => {
      const finalMessage = scriptedMessages.shift();
      if (!finalMessage) {
        throw new Error("unexpected extra model request");
      }
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: { ...finalMessage, content: [] } };
          yield {
            type: "done",
            reason: finalMessage.stopReason,
            message: finalMessage,
          };
        },
        result: async () => finalMessage,
      };
    };

    const compactions: string[] = [];
    session.subscribe((event) => {
      if (event.type === "compaction_start") {
        compactions.push(event.reason ?? "unknown");
      }
    });

    await session.prompt(
      "Inspect the desktop app state. " + "context ".repeat(2000),
    );
    await session.dispose();

    expect(toolCallSeq).toBe(2);
    expect(compactions).toEqual([]);
    const contextEdits = sessionManager
      .getBranch()
      .filter((entry) => entry.type === "context_edit");
    expect(contextEdits).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("uses Pi DEFAULT_COMPACTION_SETTINGS.reserveTokens when pi.getSettings() is unavailable", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);

  const bigObs = (idx: number) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: `Window obs #${idx} ` + "x".repeat(4000) },
      {
        type: "text",
        text: JSON.stringify({
          generation: idx,
          receipts: [
            { server: "computer", method: "observe", status: "confirmed" },
          ],
        }),
      },
    ],
  });

  const obs1 = bigObs(1);
  const obs2 = bigObs(2);
  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");

  // With Pi DEFAULT_COMPACTION_SETTINGS.reserveTokens (16384) and contextWindow=26384:
  // compactThreshold = 10000, emergencyTokens = 9400.
  // Projected 9500 triggers emergency keepOne masking because post-edit projection <= 10000.
  const res = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 9500, output: 50 } },
      toolResults: [obs2],
      toolResultEntryIds: ["e2"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obs2 },
            messages: [obs2],
          },
        ],
        contextMessages: [obs1, obs2],
      },
    },
    {
      model: { contextWindow: 26384 },
      getContextUsage: () => ({ tokens: 9500 }),
    },
  ) as MaskTurnEndResult | undefined;

  expect(res?.entries.map((e) => e.targetId)).toEqual(["e1"]);

  // When contextWindow <= DEFAULT_COMPACTION_SETTINGS.reserveTokens (16384),
  // compactThreshold <= 0 so masking safely no-ops.
  const noOp = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 9500, output: 50 } },
      toolResults: [obs2],
      toolResultEntryIds: ["e2"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: obs1 },
            messages: [obs1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: obs2 },
            messages: [obs2],
          },
        ],
        contextMessages: [obs1, obs2],
      },
    },
    {
      model: { contextWindow: 16384 },
      getContextUsage: () => ({ tokens: 15000 }),
    },
  ) as MaskTurnEndResult | undefined;

  expect(noOp).toBeUndefined();
});

it("preserves local UI prefixes until context pressure and respects projection overflow", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 16384 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);
  const turnEnd = handlers.get("turn_end")?.[0];
  expect(turnEnd).toBeTypeOf("function");

  const makeObs = (idx: number, chars: number) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text:
          `window_id=10 pid=55 snapshot_id=s${idx}\n- [1] Button "Ok_${idx}" ` +
          "x".repeat(chars),
      },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
        }),
      },
    ],
  });

  // Small observations below the watermark leave the prefix intact.
  const small1 = makeObs(1, 2000);
  const small2 = makeObs(2, 2000);
  const small3 = makeObs(3, 2000);
  const small4 = makeObs(4, 2000);
  const smallLatest = makeObs(5, 2000);
  const smallRes = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 37500, output: 100 } },
      toolResults: [smallLatest],
      toolResultEntryIds: ["s5"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "s1", type: "message", message: small1 },
            messages: [small1],
          },
          {
            sourceEntry: { id: "s2", type: "message", message: small2 },
            messages: [small2],
          },
          {
            sourceEntry: { id: "s3", type: "message", message: small3 },
            messages: [small3],
          },
          {
            sourceEntry: { id: "s4", type: "message", message: small4 },
            messages: [small4],
          },
          {
            sourceEntry: { id: "s5", type: "message", message: smallLatest },
            messages: [smallLatest],
          },
        ],
        contextMessages: [small1, small2, small3, small4, smallLatest],
      },
    },
    {
      model: {
        provider: "localmodels-lib-qwen4-35b-a3b",
        id: "qwen4-35b-a3b",
        contextWindow: 131072,
      },
      getContextUsage: () => ({ tokens: 38000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(smallRes).toBeUndefined();

  // Enough history to reclaim several thousand tokens on each turn.
  const big1 = makeObs(1, 8000);
  const big2 = makeObs(2, 8000);
  const big3 = makeObs(3, 8000);
  const big4 = makeObs(4, 8000);
  const big5 = makeObs(5, 8000);
  const big6 = makeObs(6, 4000);
  const bigEntries = [
    {
      sourceEntry: { id: "b1", type: "message", message: big1 },
      messages: [big1],
    },
    {
      sourceEntry: { id: "b2", type: "message", message: big2 },
      messages: [big2],
    },
    {
      sourceEntry: { id: "b3", type: "message", message: big3 },
      messages: [big3],
    },
    {
      sourceEntry: { id: "b4", type: "message", message: big4 },
      messages: [big4],
    },
    {
      sourceEntry: { id: "b5", type: "message", message: big5 },
      messages: [big5],
    },
    {
      sourceEntry: { id: "b6", type: "message", message: big6 },
      messages: [big6],
    },
  ];
  const bigEvent = {
    message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
    toolResults: [big6],
    toolResultEntryIds: ["b6"],
    context: {
      contextEntries: bigEntries,
      contextMessages: [big1, big2, big3, big4, big5, big6],
    },
  };

  const model = {
    provider: "localmodels-lib-qwen4-35b-a3b",
    id: "qwen4-35b-a3b",
    contextWindow: 131072,
  };
  const watermark = Math.floor((model.contextWindow - 16384) * 0.85);
  for (const tokens of [35000, 36000, 42000, watermark - 1]) {
    expect(
      turnEnd!(bigEvent, {
        model,
        getContextUsage: () => ({ tokens }),
      }),
    ).toBeUndefined();
  }
  const localSweep = turnEnd!(bigEvent, {
    model,
    getContextUsage: () => ({ tokens: watermark }),
  }) as MaskTurnEndResult | undefined;
  expect(localSweep?.entries.map((e) => e.targetId)).toEqual([
    "b1",
    "b2",
    "b3",
    "b4",
    "b5",
  ]);

  // Cloud and BYOK providers (including legacy localmodels/localmodels-byok) on 128K-200K windows
  // remain on the 85% watermark (untouched at 42K).
  for (const model of [
    { provider: "anthropic", id: "claude-sonnet-4", contextWindow: 200000 },
    { provider: "localmodels-byok", id: "gpt-5", contextWindow: 131072 },
    {
      provider: "localmodels",
      id: "localmodels-byok/gpt-5",
      contextWindow: 131072,
    },
    {
      provider: "localmodels",
      id: "localmodels/localmodels-byok",
      contextWindow: 131072,
    },
  ]) {
    const cloudRes = turnEnd!(bigEvent, {
      model,
      getContextUsage: () => ({ tokens: 42000 }),
    }) as MaskTurnEndResult | undefined;
    expect(cloudRes).toBeUndefined();
  }

  // Masking must still honor compactThreshold when baseProjectionTokens diverges
  // above compactThreshold (90K reported usage vs ~120K recomputed projection; compactThreshold = 114688):
  // keepTwo saves ~4,740 (leaving ~115,300 > 114,688) so it must fall through to keepOne (~109,320 <= 114,688).
  const m1 = makeObs(21, 6400);
  const m2 = makeObs(22, 6400);
  const m3 = makeObs(23, 6400);
  const m4 = makeObs(24, 24000);
  const m5 = makeObs(25, 24000);
  const divergePad = { role: "user", content: "u".repeat(412200) };
  const contextMessages = [divergePad, m1, m2, m3, m4, m5];
  const withDivergentEstimate = (tokens: number) =>
    turnEnd!(
      {
        message: {
          stopReason: "toolUse",
          usage: { input: 89000, output: 100 },
        },
        toolResults: [m5],
        toolResultEntryIds: ["m5"],
        context: {
          contextEntries: contextMessages.map((message, index) => ({
            sourceEntry: { id: `m${index}`, type: "message", message },
            messages: [message],
          })),
          contextMessages,
        },
      },
      { model, getContextUsage: () => ({ tokens }) },
    ) as MaskTurnEndResult | undefined;
  // Before editing, Pi trusts current usage over the character estimate.
  expect(withDivergentEstimate(90000)).toBeUndefined();
  // After editing, Pi re-estimates the whole projection, which must still fit.
  const divergeRes = withDivergentEstimate(watermark);
  expect(divergeRes?.entries.map((e) => e.targetId)).toEqual([
    "m1",
    "m2",
    "m3",
    "m4",
  ]);
});

it("protects the full delta dependency chain across multiple deltas/windows and invalidates QuickJS baselines after emergency masking", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 16384 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);
  const turnEnd = handlers.get("turn_end")?.[0];
  const toolCall = handlers.get("tool_call")?.[0];
  const toolResult = handlers.get("tool_result")?.[0];
  expect(turnEnd).toBeTypeOf("function");
  expect(toolCall).toBeTypeOf("function");
  expect(toolResult).toBeTypeOf("function");

  const makeKeyframe = (
    snap: string,
    chars: number,
    {
      wid = 10,
      extraLine = "",
      extraSummary = {},
    }: {
      wid?: number;
      extraLine?: string;
      extraSummary?: Record<string, unknown>;
    } = {},
  ) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text:
          `window_id=${wid} pid=55 snapshot_id=${snap}\n\n- [1] StaticText "${extraLine || "Anchor"}"\n- [2] Button "Apply" ` +
          "k".repeat(chars),
      },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "observe", status: "confirmed" },
          ],
          ...extraSummary,
        }),
      },
    ],
  });
  const makeDelta = (snap: string, prev: string, chars: number, wid = 10) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text:
          `window_id=${wid} pid=55 snapshot_id=${snap}\nsince ${prev}: 0 added, 1 changed, 0 removed.\n~ [2] Button "Apply" [focused] ` +
          "d".repeat(chars),
      },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
        }),
      },
    ],
  });

  // 1. History with 3 consecutive deltas after k4:
  //    k1 -> d2 -> d3 -> k4 -> d4b(intermediate delta!) -> d5 -> d6(current)
  //    Masking MUST protect BOTH k4 AND intermediate delta d4b (not just k4!), masking only k1, d2, d3.
  const k1 = makeKeyframe("s1", 12000, {
    extraLine: "since s0: spoofed text inside node",
  });
  const d2 = makeDelta("s2", "s1", 4000);
  const d3 = makeDelta("s3", "s2", 4000);
  const k4 = makeKeyframe("s4", 8000);
  const d4b = makeDelta("s4b", "s4", 4000);
  const d5 = makeDelta("s5", "s4b", 1200);
  const d6 = makeDelta("s6", "s5", 1200);

  const localModel = {
    provider: "localmodels-lib-qwen4-35b-a3b",
    id: "qwen4-35b-a3b",
    contextWindow: 131072,
  };
  const protectedSweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [d6],
      toolResultEntryIds: ["e6"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: k1 },
            messages: [k1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: d2 },
            messages: [d2],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: d3 },
            messages: [d3],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: k4 },
            messages: [k4],
          },
          {
            sourceEntry: { id: "e4b", type: "message", message: d4b },
            messages: [d4b],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: d5 },
            messages: [d5],
          },
          {
            sourceEntry: { id: "e6", type: "message", message: d6 },
            messages: [d6],
          },
        ],
        contextMessages: [k1, d2, d3, k4, d4b, d5, d6],
      },
    },
    {
      model: localModel,
      getContextUsage: () => ({ tokens: 98000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(protectedSweep?.entries.map((e) => e.targetId)).toEqual([
    "e1",
    "e2",
    "e3",
  ]);
  // Active chain [k4, d4b, d5, d6] stayed intact -> next ui_exec must NOT get invalidation directive.
  const untouchedCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-clean",
    input: { code: "return 1;" },
  };
  toolCall!(untouchedCall);
  expect(untouchedCall.input.code).toBe("return 1;");

  // 2. Intervening stale full observation (s99) and fabricated/partial observations
  //    must NOT break baselineId -> snapshotId chain tracing back to k4 (s4).
  const staleFull = makeKeyframe("s99", 2000);
  const fakeHeader = {
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      {
        type: "text",
        text: "window_id=10 pid=55\nfabricated prose " + "f".repeat(2000),
      },
      { type: "text", text: JSON.stringify({ generation: 1, receipts: [] }) },
    ],
  };
  const partialSweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [d6],
      toolResultEntryIds: ["e6"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: k1 },
            messages: [k1],
          },
          {
            sourceEntry: { id: "e2", type: "message", message: d2 },
            messages: [d2],
          },
          {
            sourceEntry: { id: "e3", type: "message", message: d3 },
            messages: [d3],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: k4 },
            messages: [k4],
          },
          {
            sourceEntry: { id: "e4b", type: "message", message: d4b },
            messages: [d4b],
          },
          {
            sourceEntry: { id: "estale", type: "message", message: staleFull },
            messages: [staleFull],
          },
          {
            sourceEntry: { id: "efake", type: "message", message: fakeHeader },
            messages: [fakeHeader],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: d5 },
            messages: [d5],
          },
          {
            sourceEntry: { id: "e6", type: "message", message: d6 },
            messages: [d6],
          },
        ],
        contextMessages: [k1, d2, d3, k4, d4b, staleFull, fakeHeader, d5, d6],
      },
    },
    {
      model: localModel,
      getContextUsage: () => ({ tokens: 98000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(partialSweep?.entries.map((e) => e.targetId)).toEqual([
    "e1",
    "e2",
    "e3",
    "estale",
    "efake",
  ]);

  // 3. Once a fresh keyframe k7 arrives at the tail (even with spoofed "no change since s6" inside a UI node),
  //    k4 and d4b are superseded and become eligible for masking.
  const k7 = makeKeyframe("s7", 8000, { extraLine: "no change since s6" });
  const supersededSweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [k7],
      toolResultEntryIds: ["e7"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "e1", type: "message", message: k1 },
            messages: [k1],
          },
          {
            sourceEntry: { id: "e4", type: "message", message: k4 },
            messages: [k4],
          },
          {
            sourceEntry: { id: "e4b", type: "message", message: d4b },
            messages: [d4b],
          },
          {
            sourceEntry: { id: "e5", type: "message", message: d5 },
            messages: [d5],
          },
          {
            sourceEntry: { id: "e6", type: "message", message: d6 },
            messages: [d6],
          },
          {
            sourceEntry: { id: "e7", type: "message", message: k7 },
            messages: [k7],
          },
        ],
        contextMessages: [k1, k4, d4b, d5, d6, k7],
      },
    },
    {
      model: localModel,
      getContextUsage: () => ({ tokens: 98000 }),
    },
  ) as MaskTurnEndResult | undefined;
  expect(supersededSweep?.entries.map((e) => e.targetId)).toEqual([
    "e1",
    "e4",
    "e4b",
    "e5",
    "e6",
  ]);

  // 4. With only [k1(full), d2(diff)]: normal pressure does NOT drop the sole keyframe anchor k1,
  //    whereas emergency pressure drops k1 AND arms baseline invalidation for the next ui_exec call.
  const pairEvent = {
    message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
    toolResults: [d2],
    toolResultEntryIds: ["e2"],
    context: {
      contextEntries: [
        {
          sourceEntry: { id: "e1", type: "message", message: k1 },
          messages: [k1],
        },
        {
          sourceEntry: { id: "e2", type: "message", message: d2 },
          messages: [d2],
        },
      ],
      contextMessages: [k1, d2],
    },
  };
  const normalPressurePreservesSoleAnchor = turnEnd!(pairEvent, {
    model: localModel,
    getContextUsage: () => ({ tokens: 98000 }),
  }) as MaskTurnEndResult | undefined;
  expect(normalPressurePreservesSoleAnchor).toBeUndefined();

  const emergencyOverridesAnchor = turnEnd!(pairEvent, {
    model: localModel,
    getContextUsage: () => ({ tokens: 110000 }),
  }) as MaskTurnEndResult | undefined;
  expect(emergencyOverridesAnchor?.entries.map((e) => e.targetId)).toEqual([
    "e1",
  ]);

  // Next ui_exec gets the invalidation directive; if that call errors, invalidation stays armed
  // until a successful ui_exec completes.
  const failedCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-err",
    input: { code: "return await ui.window(55, 10).observe();" },
  };
  toolCall!(failedCall);
  expect(failedCall.input.code).toBe(
    "/* __linger_invalidate_baselines__:55:10 */\nreturn await ui.window(55, 10).observe();",
  );
  toolResult!({
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-err",
    isError: true,
    content: [],
  });

  const retryCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-ok",
    input: { code: "return await ui.window(55, 10).observe();" },
  };
  toolCall!(retryCall);
  expect(retryCall.input.code).toBe(
    "/* __linger_invalidate_baselines__:55:10 */\nreturn await ui.window(55, 10).observe();",
  );
  toolResult!({
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-ok",
    isError: false,
    content: [],
  });

  const afterSuccessCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-next",
    input: { code: "return await ui.window(55, 10).observe();" },
  };
  toolCall!(afterSuccessCall);
  expect(afterSuccessCall.input.code).toBe(
    "return await ui.window(55, 10).observe();",
  );
});

it("prefers trusted window_obs (including empty []) over guest text when tracing runtime baseline chains", async () => {
  const { registerUiObservationMasking } = await loadPiMcp();

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    getSettings() {
      return { compaction: { enabled: true, reserveTokens: 16384 } };
    },
  };

  expect(registerUiObservationMasking(pi, { enabled: true })).toBe(true);
  const turnEnd = handlers.get("turn_end")?.[0];
  const toolCall = handlers.get("tool_call")?.[0];
  expect(turnEnd).toBeTypeOf("function");
  expect(toolCall).toBeTypeOf("function");

  const makeTrustedObs = (
    text: string,
    windowObs: Array<Record<string, string>>,
    isError = false,
  ) => ({
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError,
    content: [
      { type: "text", text },
      {
        type: "text",
        text: JSON.stringify({
          generation: 1,
          receipts: [
            { server: "computer", method: "click", status: "confirmed" },
          ],
          window_obs: windowObs,
        }),
      },
    ],
  });

  // 1. Old superseded history (eOld), real keyframe s0001 (eRealKey), guest-fabricated window
  //    text reusing the REAL anchor's snapshot_id=s0001 on both a success response (eSpoof) and
  //    an error response (eSpoofErr) with trusted window_obs: [], followed by realistic runtime
  //    action deltas whose text cites undisplayed intra-turn no_change snapshots (s0002 / s0004)
  //    while trusted window_obs chains baseline_id directly to model-visible snapshots (s0001 / s0003).
  //    If empty window_obs regressed to text parsing, eSpoof / eSpoofErr would hijack s0001 and
  //    cause eRealKey to be masked instead!
  const oldKey = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0000\n- [1] Button "Old" ${"o".repeat(12000)}`,
    [{ window_key: "55:10", snapshot_id: "s0000", kind: "full" }],
  );
  const realKey = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0001\n- [1] Button "Real" ${"r".repeat(8000)}`,
    [{ window_key: "55:10", snapshot_id: "s0001", kind: "full" }],
  );
  const spoofedTextOnly = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0001\n- [1] Button "SpoofedAnchor" ${"f".repeat(12000)}`,
    [],
  );
  const spoofedErrorObs = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0001\n- [1] Button "SpoofedErrAnchor" ${"e".repeat(8000)}`,
    [],
    true,
  );
  const delta1 = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0003\nsince s0002: 0 added, 1 changed, 0 removed.\n~ [1] Button "Real" [focused] ${"a".repeat(2000)}`,
    [
      {
        window_key: "55:10",
        snapshot_id: "s0003",
        baseline_id: "s0001",
        kind: "delta",
      },
    ],
  );
  const delta2 = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0005\nsince s0004: 0 added, 1 changed, 0 removed.\n~ [1] Button "Real" [selected] ${"b".repeat(1200)}`,
    [
      {
        window_key: "55:10",
        snapshot_id: "s0005",
        baseline_id: "s0003",
        kind: "delta",
      },
    ],
  );
  const delta3 = makeTrustedObs(
    `window_id=10 pid=55 snapshot_id=s0007\nsince s0006: 0 added, 1 changed, 0 removed.\n~ [1] Button "Real" [checked] ${"c".repeat(1200)}`,
    [
      {
        window_key: "55:10",
        snapshot_id: "s0007",
        baseline_id: "s0005",
        kind: "delta",
      },
    ],
  );

  const sweep = turnEnd!(
    {
      message: { stopReason: "toolUse", usage: { input: 41000, output: 100 } },
      toolResults: [delta3],
      toolResultEntryIds: ["eDelta3"],
      context: {
        contextEntries: [
          {
            sourceEntry: { id: "eOld", type: "message", message: oldKey },
            messages: [oldKey],
          },
          {
            sourceEntry: { id: "eRealKey", type: "message", message: realKey },
            messages: [realKey],
          },
          {
            sourceEntry: {
              id: "eSpoof",
              type: "message",
              message: spoofedTextOnly,
            },
            messages: [spoofedTextOnly],
          },
          {
            sourceEntry: {
              id: "eSpoofErr",
              type: "message",
              message: spoofedErrorObs,
            },
            messages: [spoofedErrorObs],
          },
          {
            sourceEntry: { id: "eDelta1", type: "message", message: delta1 },
            messages: [delta1],
          },
          {
            sourceEntry: { id: "eDelta2", type: "message", message: delta2 },
            messages: [delta2],
          },
          {
            sourceEntry: { id: "eDelta3", type: "message", message: delta3 },
            messages: [delta3],
          },
        ],
        contextMessages: [
          oldKey,
          realKey,
          spoofedTextOnly,
          spoofedErrorObs,
          delta1,
          delta2,
          delta3,
        ],
      },
    },
    {
      model: {
        provider: "localmodels-lib-qwen4-35b-a3b",
        id: "qwen4-35b-a3b",
        contextWindow: 131072,
      },
      getContextUsage: () => ({ tokens: 98000 }),
    },
  ) as MaskTurnEndResult | undefined;

  // Trusted window_obs: [] prevents both eSpoof and eSpoofErr from hijacking snapshot_id=s0001,
  // while trusted baseline_id links (s0007 -> s0005 -> s0003 -> s0001) protect eRealKey and eDelta1.
  expect(sweep?.entries.map((e) => e.targetId)).toEqual([
    "eOld",
    "eSpoof",
    "eSpoofErr",
  ]);

  // Active chain stayed intact -> no baseline invalidation directive should be armed.
  const cleanCall = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-trusted-clean",
    input: { code: "return 1;" },
  };
  toolCall!(cleanCall);
  expect(cleanCall.input.code).toBe("return 1;");
});

it("strips spoofed or malformed baseline-invalidation directives before applying Pi invalidations and shares isLocalManagedModel", async () => {
  const { registerUiObservationMasking, registerThinkingBudgetGears } =
    await loadPiMcp();
  const { isLocalManagedModel, stripLeadingUiInvalidateBaselinesDirectives } =
    await loadPiUiObsMeta();

  // Shared local-managed model predicate covers local backends and excludes BYOK/cloud.
  expect(
    isLocalManagedModel({ provider: "localmodels-lib-qwen", id: "qwen3" }),
  ).toBe(true);
  expect(
    isLocalManagedModel({ provider: "polystrata-local", id: "qwen3" }),
  ).toBe(false);
  expect(isLocalManagedModel({ provider: "mlx", id: "qwen3-4bit" })).toBe(
    false,
  );
  expect(
    isLocalManagedModel({ provider: "localmodels-byok", id: "gpt-5" }),
  ).toBe(false);
  expect(
    isLocalManagedModel({
      provider: "localmodels",
      id: "openai/localmodels-byok",
    }),
  ).toBe(false);
  expect(isLocalManagedModel({ provider: "openai", id: "gpt-5" })).toBe(false);

  expect(
    stripLeadingUiInvalidateBaselinesDirectives(
      "/* __linger_invalidate_baselines__:bad */\n/* __linger_invalidate_baselines__:0:0 */\nreturn 1;",
    ),
  ).toBe("return 1;");

  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, fn: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
  };
  const hookOut: { onToolCall?: Handler } = {};
  expect(registerUiObservationMasking(pi, { enabled: true, hookOut })).toBe(
    true,
  );
  expect(
    registerThinkingBudgetGears(pi, {
      enabled: true,
      budget: {
        model: "localmodels-lib-inkling/inkling-2-mini",
        field: "fixture_budget",
      },
    }),
  ).toBe(true);

  const emit = (event: string, payload: unknown, ctx?: unknown) => {
    let last: unknown;
    for (const fn of handlers.get(event) ?? []) {
      last = fn(payload, ctx);
    }
    return last;
  };

  // Even with no pending invalidations, model-supplied directive comments are stripped.
  const spoofedIdle = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-spoof-idle",
    input: { code: "/* __linger_invalidate_baselines__:* */\nreturn 1;" },
  };
  hookOut.onToolCall!(spoofedIdle);
  expect(spoofedIdle.input.code).toBe("return 1;");

  // Arm pending wildcard invalidation via session_compact, then attempt to bypass with
  // spoofed/malformed leading directives: Pi must strip them and prepend its authoritative "*".
  emit("session_compact", {});
  const spoofedArmed = {
    toolName: "mcp__computer__ui_exec",
    toolCallId: "tc-spoof-armed",
    input: {
      code: "/* __linger_invalidate_baselines__:0:0 */\n/* __linger_invalidate_baselines__:bad */\nreturn await ui.window(55, 10).observe();",
    },
  };
  hookOut.onToolCall!(spoofedArmed);
  expect(spoofedArmed.input.code).toBe(
    "/* __linger_invalidate_baselines__:* */\nreturn await ui.window(55, 10).observe();",
  );

  // Text-fallback window_obs parser classifies trailing reindexed: footers as partial (not delta),
  // while ignoring literal "since_status=reindexed" inside element text on a normal diff.
  const { extractUiExecObservationMeta } = await loadPiUiObsMeta();
  const trailingReindexMeta = extractUiExecObservationMeta({
    content: [
      {
        type: "text",
        text: 'window_id=15 pid=55 snapshot_id=se003 since=se002 since_status=diff\n~ [6] AXCell "PublicUser"\nreindexed: [2-7] -> [3-8]',
      },
    ],
  });
  expect(trailingReindexMeta.windowObs).toEqual([
    {
      windowKey: "55:15",
      snapshotId: "se003",
      baselineId: null,
      kind: "partial",
    },
  ]);
  const bodyTextDiffMeta = extractUiExecObservationMeta({
    content: [
      {
        type: "text",
        text: 'window_id=15 pid=55 snapshot_id=se002 since=se001 since_status=diff\n~ [7] AXStaticText "debug since_status=reindexed in trace"',
      },
    ],
  });
  expect(bodyTextDiffMeta.windowObs).toEqual([
    {
      windowKey: "55:15",
      snapshotId: "se002",
      baselineId: "se001",
      kind: "delta",
    },
  ]);
});

it("binds overlapping 96-budget owners, Pi retry policies (409/x-should-retry/exhausted), and HTTP 103 Early Hints in real Pi 1.5.2", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();
  const piAgentDir = realpathSync(
    path.resolve(
      import.meta.dirname,
      "../node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  const { stream } = (await import(
    pathToFileURL(
      path.resolve(piAgentDir, "../pi-ai/dist/api/openai-completions.js"),
    ).href
  )) as {
    stream: (
      model: Record<string, unknown>,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => { result: () => Promise<Record<string, unknown>> };
  };

  interface GearHandle {
    h: Record<string, Handler>;
    model: Record<string, unknown>;
    next: () => unknown;
  }
  const makeGear = (model: Record<string, unknown>): GearHandle => {
    const h: Record<string, Handler> = {};
    expect(
      registerThinkingBudgetGears(
        {
          on(name: string, fn: Handler) {
            h[name] = fn;
          },
        },
        {
          enabled: true,
          budget: {
            field: "reasoning_budget",
            model: `${String(model.provider)}/${String(model.id)}`,
          },
        },
      ),
    ).toBe(true);
    const clean = () =>
      h.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
    clean();
    return {
      h,
      model,
      next() {
        h.agent_end?.({});
        h.agent_start?.({});
        clean();
        const out = h.before_provider_request?.(
          { payload: { max_tokens: 4096 } },
          { model },
        ) as Record<string, unknown> | undefined;
        h.session_shutdown?.({});
        return out?.reasoning_budget ?? null;
      },
    };
  };

  // 1. Shared-96 ownership matrix (distinct providers, same-provider instances,
  // explicit 96, sibling, separate paths, explicit 256), Pi 1.5.2 retry policy
  // (500, 409, 408, 429, 403+x-should-retry:true, 500+x-should-retry:false,
  // exhausted 500, socket destroy), and interim HTTP 103 Early Hints (103->422,
  // 103->400, 103->200).
  const modes = [
    "explicit96",
    "providers",
    "sibling",
    "retry",
    "exhausted",
    "exhausted-no-retry-header",
    "net",
    "separate-paths",
    "explicit256",
    "same-provider-instances",
    "409",
    "408",
    "429",
    "403-retry",
    "103-422",
    "103-400",
    "103-200",
  ] as const;

  for (const mode of modes) {
    for (const rejected of ["A", "B"] as const) {
      const retryCode = (
        {
          retry: 500,
          "409": 409,
          "408": 408,
          "429": 429,
          "403-retry": 403,
        } as Record<string, number | undefined>
      )[mode];
      const is103 = mode.startsWith("103-");
      const single = Boolean(retryCode) || is103;
      const isExhausted =
        mode === "exhausted" ||
        mode === "exhausted-no-retry-header" ||
        mode === "net";
      if ((single && rejected === "B") || (isExhausted && rejected === "A")) {
        continue;
      }
      let resolveSeen!: () => void;
      const seen = new Promise<void>((resolve) => {
        resolveSeen = resolve;
      });
      let resolveRelease!: () => void;
      const release = new Promise<void>((resolve) => {
        resolveRelease = resolve;
      });
      let wireCount = 0;
      const server = createServer((req, res) => {
        void (async () => {
          let raw = "";
          for await (const bytes of req) {
            raw += String(bytes);
          }
          const parsed = JSON.parse(raw) as {
            messages: Array<{ content: string }>;
          };
          const who = parsed.messages.at(-1)?.content ?? "";
          const firstAttempt = wireCount === 0;
          wireCount += 1;
          let code: number;
          if (who === "A" && mode === "net") {
            code = 0;
          } else if (
            who === "A" &&
            (mode === "exhausted" ||
              mode === "exhausted-no-retry-header" ||
              (retryCode && firstAttempt))
          ) {
            code = retryCode ?? 500;
          } else if (is103) {
            code = Number(mode.slice(4));
          } else {
            code = who === rejected ? 422 : 200;
          }
          if (who === "A") {
            resolveSeen();
            await release;
          }
          if (code === 0) {
            req.socket.destroy();
            return;
          }
          if (is103) {
            res.writeEarlyHints({
              link: "</style.css>; rel=preload; as=style",
            });
          }
          if (code === 403) {
            res.setHeader("x-should-retry", "true");
          }
          if (who === "A" && mode === "exhausted-no-retry-header") {
            res.setHeader("x-should-retry", "false");
          }
          if (code !== 200) {
            res.setHeader("retry-after-ms", "1");
            res.writeHead(code, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ error: { message: "fixture", status: code } }),
            );
          } else {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          }
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const a = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const explicit =
          single ||
          mode === "explicit96" ||
          mode === "explicit256" ||
          isExhausted ||
          mode === "retry";
        const b = explicit
          ? a
          : makeGear({
              ...a.model,
              provider:
                mode === "same-provider-instances"
                  ? a.model.provider
                  : "localmodels-lib-b",
              id: mode === "sibling" ? "other" : "qwen",
              baseUrl:
                mode === "separate-paths"
                  ? `${String(a.model.baseUrl)}b`
                  : a.model.baseUrl,
            });
        const runCall = async (target: GearHandle, who: "A" | "B") => {
          const msg = await stream(
            target.model,
            {
              messages: [{ role: "user", content: who, timestamp: Date.now() }],
            },
            {
              apiKey: "fixture",
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries:
                retryCode || mode === "exhausted-no-retry-header" ? 1 : 0,
              maxRetryDelayMs: 5,
              onPayload: (payload: Record<string, unknown>) => {
                if (who === "B" && explicit) {
                  payload.reasoning_budget =
                    mode === "explicit256"
                      ? 256
                      : THINKING_GEAR_REACTION_TOKENS;
                }
                return (
                  target.h.before_provider_request?.(
                    { payload },
                    { model: target.model },
                  ) ?? payload
                );
              },
              onResponse: (r: unknown) =>
                target.h.after_provider_response?.(r, { model: target.model }),
            },
          ).result();
          target.h.message_start?.({ message: msg }, { model: target.model });
          target.h.message_end?.({ message: msg }, { model: target.model });
        };
        const callA = runCall(a, "A");
        await Promise.race([
          seen,
          callA.then(() => {
            throw new Error(`missing request A for ${mode}/${rejected}`);
          }),
        ]);
        if (single || isExhausted) {
          resolveRelease();
          await callA;
        }
        if (!single) {
          await runCall(b, "B");
        }
        resolveRelease();
        await callA;

        const next = [a.next(), ...(explicit ? [] : [b.next()])];
        const expectADisabled =
          mode === "103-200"
            ? false
            : is103 || (rejected === "A" && !isExhausted);
        const expected = [
          expectADisabled ? null : THINKING_GEAR_REACTION_TOKENS,
          ...(explicit
            ? []
            : [rejected === "B" ? null : THINKING_GEAR_REACTION_TOKENS]),
        ];
        expect(next, `${mode}/${rejected}`).toEqual(expected);
      } finally {
        resolveRelease();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }
  // 2. Byte-for-byte identical wire bodies (same user prompt, same model, same
  // 96) stay isolated across explicit96, distinct providers, same-provider
  // instances, and exhausted 500.
  for (const mode of [
    "explicit96",
    "providers",
    "same-provider-instances",
    "exhausted",
  ] as const) {
    for (const rejected of ["A", "B"] as const) {
      if (mode === "exhausted" && rejected === "A") continue;
      let reqIndex = 0;
      let resolveSeen!: () => void;
      const seen = new Promise<void>((resolve) => {
        resolveSeen = resolve;
      });
      let resolveRelease!: () => void;
      const release = new Promise<void>((resolve) => {
        resolveRelease = resolve;
      });
      const server = createServer((req, res) => {
        void (async () => {
          for await (const chunk of req) {
            void chunk;
          }
          reqIndex += 1;
          const who = reqIndex === 1 ? "A" : "B";
          if (who === "A") {
            resolveSeen();
            await release;
          }
          const code =
            who === "A" && mode === "exhausted"
              ? 500
              : who === rejected
                ? 422
                : 200;
          if (code !== 200) {
            res.writeHead(code, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ error: { message: "fixture", status: code } }),
            );
          } else {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          }
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const a = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const explicit = mode === "explicit96" || mode === "exhausted";
        const b = explicit
          ? a
          : makeGear({
              ...a.model,
              provider:
                mode === "same-provider-instances"
                  ? a.model.provider
                  : "localmodels-lib-b",
            });
        const runIdentical = async (target: GearHandle, who: "A" | "B") => {
          const msg = await stream(
            target.model,
            {
              messages: [{ role: "user", content: "same", timestamp: 12345 }],
            },
            {
              apiKey: "fixture",
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: 0,
              onPayload: (payload: Record<string, unknown>) => {
                if (who === "B" && explicit) {
                  payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
                }
                return (
                  target.h.before_provider_request?.(
                    { payload },
                    { model: target.model },
                  ) ?? payload
                );
              },
              onResponse: (r: unknown) =>
                target.h.after_provider_response?.(r, { model: target.model }),
            },
          ).result();
          target.h.message_start?.({ message: msg }, { model: target.model });
          target.h.message_end?.({ message: msg }, { model: target.model });
        };
        const callA = runIdentical(a, "A");
        await seen;
        if (mode === "exhausted") {
          resolveRelease();
          await callA;
        }
        await runIdentical(b, "B");
        resolveRelease();
        await callA;
        const next = [a.next(), ...(explicit ? [] : [b.next()])];
        const expected = [
          rejected === "A" && mode !== "exhausted"
            ? null
            : THINKING_GEAR_REACTION_TOKENS,
          ...(explicit
            ? []
            : [rejected === "B" ? null : THINKING_GEAR_REACTION_TOKENS]),
        ];
        expect(next, `identical/${mode}/${rejected}`).toEqual(expected);
      } finally {
        resolveRelease();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 3. A 409 retry sleeping in backoff on the same gear instance is not
  // canceled by an intervening explicit-96 422 and still disables on its own
  // final 422 attempt.
  {
    let aAttempts = 0;
    let resolveFirstAttempt!: () => void;
    const firstAttemptDone = new Promise<void>((resolve) => {
      resolveFirstAttempt = resolve;
    });
    const server = createServer((req, res) => {
      void (async () => {
        let raw = "";
        for await (const chunk of req) {
          raw += String(chunk);
        }
        const parsed = JSON.parse(raw) as {
          messages: Array<{ content: string }>;
        };
        const who = parsed.messages.at(-1)?.content ?? "";
        if (who === "A") {
          aAttempts += 1;
          if (aAttempts === 1) {
            res.writeHead(409, {
              "content-type": "application/json",
              "retry-after-ms": "40",
            });
            res.end(JSON.stringify({ error: { message: "conflict" } }));
            resolveFirstAttempt();
            return;
          }
        }
        res.writeHead(422, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: { message: "rejected", status: 422 } }),
        );
      })();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address() as AddressInfo;
      const g = makeGear({
        provider: "localmodels-lib-a",
        id: "qwen",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 8192,
      });
      const runOne = async (who: "A" | "B", explicit: boolean) => {
        const msg = await stream(
          g.model,
          { messages: [{ role: "user", content: who, timestamp: Date.now() }] },
          {
            apiKey: "fixture",
            maxTokens: 4096,
            reasoningEffort: "high",
            maxRetries: explicit ? 0 : 1,
            maxRetryDelayMs: 200,
            onPayload: (payload: Record<string, unknown>) => {
              if (explicit) {
                payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
              }
              return (
                g.h.before_provider_request?.(
                  { payload },
                  { model: g.model },
                ) ?? payload
              );
            },
          },
        ).result();
        g.h.message_start?.({ message: msg }, { model: g.model });
        g.h.message_end?.({ message: msg }, { model: g.model });
      };
      const callA = runOne("A", false);
      await firstAttemptDone;
      await runOne("B", true);
      await callA;
      expect(aAttempts).toBe(2);
      expect(g.next()).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  // 4. Verify in a clean Node process with --expose-gc that all six undici
  // diagnostic channels return to zero subscribers after explicit shutdown and
  // after garbage collection of abandoned registrations.
  const thinkGearsUrl = pathToFileURL(
    path.resolve(import.meta.dirname, "../tools/pi-think-gears.mjs"),
  ).href;
  const gcScript = `
    import assert from "node:assert/strict";
    import dc from "node:diagnostics_channel";
    import { registerThinkingBudgetGears } from ${JSON.stringify(thinkGearsUrl)};
    const channels = [
      "undici:request:create",
      "undici:request:bodyChunkSent",
      "undici:request:bodySent",
      "undici:request:headers",
      "undici:request:trailers",
      "undici:request:error",
    ];
    const bindManagedOption = (budget) => () => budget;
    const assertZero = (label) => {
      for (const name of channels) {
        assert.equal(dc.hasSubscribers(name), false, label + ":" + name);
      }
    };
    for (let i = 0; i < 25; i += 1) {
      const h = {};
      const model = { provider: "localmodels-lib-a", id: "qwen", baseUrl: "http://127.0.0.1:" + (31000 + i) + "/v1", reasoning: true };
      registerThinkingBudgetGears({ on: (k, f) => (h[k] = f) }, { enabled: true, budget: { field: "reasoning_budget", model: "localmodels-lib-a/qwen" } }, { bindManagedOption });
      h.tool_result({ toolName: "mcp__computer__ui_exec", content: [{ type: "text", text: "ok" }] });
      h.before_provider_request({ payload: { model: "qwen", max_tokens: 4096 } }, { model });
      h.session_shutdown();
    }
    assertZero("after-shutdown");
    for (let i = 0; i < 25; i += 1) {
      const h = {};
      const model = { provider: "localmodels-lib-a", id: "qwen", baseUrl: "http://127.0.0.1:" + (41000 + i) + "/v1", reasoning: true };
      registerThinkingBudgetGears({ on: (k, f) => (h[k] = f) }, { enabled: true, budget: { field: "reasoning_budget", model: "localmodels-lib-a/qwen" } }, { bindManagedOption });
      h.tool_result({ toolName: "mcp__computer__ui_exec", content: [{ type: "text", text: "ok" }] });
      h.before_provider_request({ payload: { model: "qwen", max_tokens: 4096 } }, { model });
    }
    for (let i = 0; i < 10; i += 1) {
      globalThis.gc();
      await new Promise((r) => setTimeout(r, 15));
    }
    assertZero("after-gc");
  `;
  execFileSync(
    process.execPath,
    ["--expose-gc", "--input-type=module", "-e", gcScript],
    { stdio: "pipe", timeout: 15_000 },
  );
}, 60_000);

it("preserves concurrent identical-body dispatch order, isolates live retries from unrelated terminal errors, and avoids extra toJSON evaluations in real Pi 1.5.2", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();
  const piAgentDir = realpathSync(
    path.resolve(
      import.meta.dirname,
      "../node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  const { stream } = (await import(
    pathToFileURL(
      path.resolve(piAgentDir, "../pi-ai/dist/api/openai-completions.js"),
    ).href
  )) as {
    stream: (
      model: Record<string, unknown>,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => { result: () => Promise<Record<string, unknown>> };
  };

  interface GearHandle {
    h: Record<string, Handler>;
    model: Record<string, unknown>;
    next: () => unknown;
  }
  const makeGear = (model: Record<string, unknown>): GearHandle => {
    const h: Record<string, Handler> = {};
    expect(
      registerThinkingBudgetGears(
        {
          on(name: string, fn: Handler) {
            h[name] = fn;
          },
        },
        {
          enabled: true,
          budget: {
            field: "reasoning_budget",
            model: `${String(model.provider)}/${String(model.id)}`,
          },
        },
      ),
    ).toBe(true);
    const clean = () =>
      h.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
    clean();
    return {
      h,
      model,
      next() {
        h.agent_end?.({});
        h.agent_start?.({});
        clean();
        const out = h.before_provider_request?.(
          { payload: { max_tokens: 4096 } },
          { model },
        ) as Record<string, unknown> | undefined;
        h.session_shutdown?.({});
        return out?.reasoning_budget ?? null;
      },
    };
  };

  const delayMs = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  // 1. Concurrent identical-body dispatch: explicit-first, injected-first,
  // distinct providers with delayed fetch, and same-provider registrations
  // with delayed fetch and async ExtensionRunner-style onPayload chaining.
  for (const mode of [
    "explicit-first",
    "injected-first",
    "providers",
    "same-provider-instances",
    "providers-async-runner",
  ] as const) {
    for (const reject of ["A", "B"] as const) {
      const bodies: string[] = [];
      const server = createServer((req, res) => {
        void (async () => {
          let raw = "";
          for await (const chunk of req) {
            raw += String(chunk);
          }
          bodies.push(raw);
          const id = String(req.headers["x-who"] ?? "");
          const status = id === reject ? 422 : 200;
          if (status === 200) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          } else {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "fixture", status } }));
          }
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const baseModel = {
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        };
        const a = makeGear(baseModel);
        const separate =
          mode === "providers" ||
          mode === "same-provider-instances" ||
          mode === "providers-async-runner";
        const b = separate
          ? makeGear({
              ...baseModel,
              provider:
                mode === "same-provider-instances"
                  ? baseModel.provider
                  : "localmodels-lib-b",
            })
          : a;

        const runOne = async (target: GearHandle, id: "A" | "B") => {
          const delayed = separate && id === "A";
          const msg = await stream(
            target.model,
            {
              messages: [{ role: "user", content: "same", timestamp: 12345 }],
            },
            {
              apiKey: "fixture",
              headers: { "x-who": id },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: 0,
              ...(delayed
                ? {
                    fetch: async (...args: Parameters<typeof fetch>) => {
                      await delayMs(45);
                      return fetch(...args);
                    },
                  }
                : {}),
              onPayload: async (payload: Record<string, unknown>) => {
                if (mode === "providers-async-runner") {
                  await Promise.resolve();
                }
                if (id === "B" && !separate) {
                  payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
                }
                const out = target.h.before_provider_request?.(
                  { payload },
                  { model: target.model },
                );
                if (mode === "providers-async-runner") {
                  await Promise.resolve();
                }
                return out ?? payload;
              },
              onResponse: (r: unknown) =>
                target.h.after_provider_response?.(r, { model: target.model }),
            },
          ).result();
          target.h.message_start?.({ message: msg }, { model: target.model });
          target.h.message_end?.({ message: msg }, { model: target.model });
        };

        if (mode === "explicit-first") {
          await Promise.all([runOne(b, "B"), runOne(a, "A")]);
        } else {
          await Promise.all([runOne(a, "A"), runOne(b, "B")]);
        }
        expect(new Set(bodies).size, `${mode}/${reject} identical wire`).toBe(
          1,
        );
        const next = [a.next(), ...(separate ? [b.next()] : [])];
        const expected = [
          reject === "A" ? null : THINKING_GEAR_REACTION_TOKENS,
          ...(separate
            ? [reject === "B" ? null : THINKING_GEAR_REACTION_TOKENS]
            : []),
        ];
        expect(next, `${mode}/${reject}`).toEqual(expected);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 2. Live retry isolation: an unrelated terminal error during A's 409
  // backoff (explicit 96 -> 422, explicit 96 -> exhausted 500, explicit
  // 256 -> 422, or concurrent explicit 96 retry on identical body over
  // keep-alive) must never retire A's live retry decision.
  for (const mode of [
    "retry96",
    "retry500",
    "retry256",
    "both-retry-same-body",
  ] as const) {
    for (const aFinalStatus of [422, 200] as const) {
      let resolveFirstA!: () => void;
      const firstADone = new Promise<void>((resolve) => {
        resolveFirstA = resolve;
      });
      let aHits = 0;
      let bHits = 0;
      const server = createServer((req, res) => {
        void (async () => {
          for await (const chunk of req) {
            void chunk;
          }
          const id = String(req.headers["x-who"] ?? "");
          if (id === "A") {
            aHits += 1;
            if (aHits === 1) {
              res.writeHead(409, {
                "content-type": "application/json",
                "retry-after-ms": "120",
              });
              res.end(
                JSON.stringify({ error: { message: "retry", status: 409 } }),
              );
              resolveFirstA();
              return;
            }
            if (aFinalStatus === 200) {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.end(
                'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              );
            } else {
              res.writeHead(422, { "content-type": "application/json" });
              res.end(
                JSON.stringify({ error: { message: "rejected", status: 422 } }),
              );
            }
            return;
          }
          bHits += 1;
          if (mode === "both-retry-same-body" && bHits === 1) {
            res.writeHead(409, {
              "content-type": "application/json",
              "retry-after-ms": "20",
            });
            res.end(
              JSON.stringify({ error: { message: "retry-b", status: 409 } }),
            );
            return;
          }
          const bStatus = mode === "retry500" ? 500 : 422;
          res.writeHead(bStatus, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: { message: "b-err", status: bStatus } }),
          );
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const g = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const runCall = async (id: "A" | "B") => {
          const sameBody = mode === "both-retry-same-body";
          const msg = await stream(
            g.model,
            {
              messages: [
                {
                  role: "user",
                  content: sameBody ? "same" : id,
                  timestamp: 12345,
                },
              ],
            },
            {
              apiKey: "fixture",
              headers: { "x-who": id },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: id === "A" || mode === "both-retry-same-body" ? 1 : 0,
              maxRetryDelayMs: 500,
              onPayload: (payload: Record<string, unknown>) => {
                if (id === "B") {
                  payload.reasoning_budget =
                    mode === "retry256" ? 256 : THINKING_GEAR_REACTION_TOKENS;
                }
                return (
                  g.h.before_provider_request?.(
                    { payload },
                    { model: g.model },
                  ) ?? payload
                );
              },
              onResponse: (r: unknown) =>
                g.h.after_provider_response?.(r, { model: g.model }),
            },
          ).result();
          g.h.message_start?.({ message: msg }, { model: g.model });
          g.h.message_end?.({ message: msg }, { model: g.model });
        };

        const callA = runCall("A");
        await firstADone;
        await runCall("B");
        await callA;
        expect(aHits, `${mode}/${aFinalStatus} aHits`).toBe(2);
        expect(g.next(), `${mode}/${aFinalStatus}`).toBe(
          aFinalStatus === 422 ? null : THINKING_GEAR_REACTION_TOKENS,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 3. Zero extra toJSON evaluations: nested stateful metadata.toJSON() and
  // top-level payload.toJSON() must execute exactly once on the wire (identical
  // to bypassing the hook) for both injected and explicit 96 payloads.
  for (const mode of [
    "serial-control",
    "serial-injected",
    "serial-explicit",
    "serial-top-level",
  ] as const) {
    const wireParts: Array<string | undefined> = [];
    const server = createServer((req, res) => {
      void (async () => {
        let raw = "";
        for await (const chunk of req) {
          raw += String(chunk);
        }
        const parsed = JSON.parse(raw) as {
          metadata?: { part?: string };
          topPart?: string;
        };
        wireParts.push(parsed.metadata?.part ?? parsed.topPart);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      })();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address() as AddressInfo;
      const g = makeGear({
        provider: "localmodels-lib-a",
        id: "qwen",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 8192,
      });
      let calls = 0;
      const msg = await stream(
        g.model,
        { messages: [{ role: "user", content: "same", timestamp: 12345 }] },
        {
          apiKey: "fixture",
          maxTokens: 4096,
          reasoningEffort: "high",
          maxRetries: 0,
          onPayload: (payload: Record<string, unknown>) => {
            if (mode === "serial-top-level") {
              payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
              payload.toJSON = () => ({
                ...payload,
                toJSON: undefined,
                topPart: String(++calls),
              });
            } else {
              payload.metadata = {
                toJSON() {
                  return { part: String(++calls) };
                },
              };
            }
            if (mode === "serial-control" || mode === "serial-explicit") {
              payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
            }
            if (mode === "serial-control") return payload;
            const out = g.h.before_provider_request?.(
              { payload },
              { model: g.model },
            );
            expect(calls, `${mode} before serialization`).toBe(0);
            return out ?? payload;
          },
          onResponse: (r: unknown) =>
            g.h.after_provider_response?.(r, { model: g.model }),
        },
      ).result();
      g.h.message_start?.({ message: msg }, { model: g.model });
      g.h.message_end?.({ message: msg }, { model: g.model });
      expect(calls, `${mode} total toJSON calls`).toBe(1);
      expect(wireParts, `${mode} wire part`).toEqual(["1"]);
      expect(g.next(), `${mode} next`).toBe(THINKING_GEAR_REACTION_TOKENS);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 60_000);

it("isolates shared-promise waiters, timer-joined retry completions, and disabled/sibling/unhooked providers in real Pi 1.5.2", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();
  const piAgentDir = realpathSync(
    path.resolve(
      import.meta.dirname,
      "../node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  const { stream } = (await import(
    pathToFileURL(
      path.resolve(piAgentDir, "../pi-ai/dist/api/openai-completions.js"),
    ).href
  )) as {
    stream: (
      model: Record<string, unknown>,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => { result: () => Promise<Record<string, unknown>> };
  };

  interface GearHandle {
    h: Record<string, Handler>;
    model: Record<string, unknown>;
    next: () => unknown;
  }
  const makeGear = (model: Record<string, unknown>): GearHandle => {
    const h: Record<string, Handler> = {};
    expect(
      registerThinkingBudgetGears(
        {
          on(name: string, fn: Handler) {
            h[name] = fn;
          },
        },
        {
          enabled: true,
          budget: {
            field: "reasoning_budget",
            model: `${String(model.provider)}/${String(model.id)}`,
          },
        },
      ),
    ).toBe(true);
    const clean = () =>
      h.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
    clean();
    return {
      h,
      model,
      next() {
        h.agent_end?.({});
        h.agent_start?.({});
        clean();
        const out = h.before_provider_request?.(
          { payload: { max_tokens: 4096 } },
          { model },
        ) as Record<string, unknown> | undefined;
        h.session_shutdown?.({});
        return out?.reasoning_budget ?? null;
      },
    };
  };

  const makeDeferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  const delayMs = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  // 1. Shared-promise ownership isolation: resolving a promise awaited by
  // another concurrent request (whether created by the waiter, created before
  // both calls, or resolved from inside an async onPayload after a shared
  // readiness signal) must never transfer request identity between calls.
  for (const mode of [
    "explicit-first",
    "injected-first",
    "preexisting-gate",
    "resolve-in-onpayload",
  ] as const) {
    for (const reject of ["A", "B"] as const) {
      const firstId =
        mode === "explicit-first" || mode === "resolve-in-onpayload"
          ? "B"
          : "A";
      const bodies: string[] = [];
      let gate = mode === "preexisting-gate" ? makeDeferred() : null;
      const waiterReady = makeDeferred();
      const server = createServer((req, res) => {
        void (async () => {
          let raw = "";
          for await (const chunk of req) {
            raw += String(chunk);
          }
          bodies.push(raw);
          const id = String(req.headers["x-who"] ?? "");
          const status = id === reject ? 422 : 200;
          if (status === 200) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          } else {
            res.writeHead(422, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ error: { message: "fixture", status: 422 } }),
            );
          }
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const a = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const runCall = async (id: "A" | "B") => {
          const msg = await stream(
            a.model,
            {
              messages: [{ role: "user", content: "same", timestamp: 12345 }],
            },
            {
              apiKey: "fixture",
              headers: { "x-who": id },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: 0,
              fetch: async (...args: Parameters<typeof fetch>) => {
                if (id === firstId) {
                  if (mode !== "preexisting-gate") {
                    gate = makeDeferred();
                    waiterReady.resolve();
                  }
                  await gate?.promise;
                } else {
                  await delayMs(5);
                  if (mode !== "resolve-in-onpayload") {
                    gate?.resolve();
                  }
                  await delayMs(30);
                }
                return fetch(...args);
              },
              onPayload: async (payload: Record<string, unknown>) => {
                if (id === "B") {
                  payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
                }
                const out =
                  a.h.before_provider_request?.(
                    { payload },
                    { model: a.model },
                  ) ?? payload;
                if (mode === "resolve-in-onpayload" && id !== firstId) {
                  await waiterReady.promise;
                  gate?.resolve();
                }
                return out;
              },
              onResponse: (r: unknown) =>
                a.h.after_provider_response?.(r, { model: a.model }),
            },
          ).result();
          a.h.message_start?.({ message: msg }, { model: a.model });
          a.h.message_end?.({ message: msg }, { model: a.model });
        };

        if (mode === "resolve-in-onpayload") {
          const firstCall = runCall(firstId);
          await waiterReady.promise;
          await Promise.all([firstCall, runCall(firstId === "A" ? "B" : "A")]);
        } else {
          await Promise.all([
            runCall(firstId),
            runCall(firstId === "A" ? "B" : "A"),
          ]);
        }
        expect(new Set(bodies).size, `${mode}/${reject} identical wire`).toBe(
          1,
        );
        expect(a.next(), `${mode}/${reject}`).toBe(
          reject === "A" ? null : THINKING_GEAR_REACTION_TOKENS,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 2. Uncorrelated error completion (Promise.all timer join settling after
  // result) must never retire another request's live retry backoff.
  for (const firstStatus of [409, 429, 500, 403] as const) {
    for (const aFinalStatus of [422, 200] as const) {
      const seen = makeDeferred();
      let aHits = 0;
      const server = createServer((req, res) => {
        void (async () => {
          for await (const chunk of req) {
            void chunk;
          }
          const id = String(req.headers["x-who"] ?? "");
          let status: number;
          if (id === "A") {
            aHits += 1;
            status = aHits === 1 ? firstStatus : aFinalStatus;
          } else {
            status = 500;
          }
          if (status === 200) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          } else {
            res.writeHead(status, {
              "content-type": "application/json",
              "retry-after-ms": "150",
              ...(status === 403 ? { "x-should-retry": "true" } : {}),
            });
            res.end(JSON.stringify({ error: { message: "fixture", status } }));
          }
          if (id === "A" && aHits === 1) seen.resolve();
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const a = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const runCall = async (id: "A" | "B") => {
          const result = stream(
            a.model,
            { messages: [{ role: "user", content: id, timestamp: 12345 }] },
            {
              apiKey: "fixture",
              headers: { "x-who": id },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: id === "A" ? 1 : 0,
              maxRetryDelayMs: 500,
              onPayload: (payload: Record<string, unknown>) => {
                if (id === "B") {
                  payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
                }
                return (
                  a.h.before_provider_request?.(
                    { payload },
                    { model: a.model },
                  ) ?? payload
                );
              },
              onResponse: (r: unknown) =>
                a.h.after_provider_response?.(r, { model: a.model }),
            },
          ).result();
          const msg =
            id === "B"
              ? (await Promise.all([result, delayMs(50)]))[0]
              : await result;
          a.h.message_start?.({ message: msg }, { model: a.model });
          a.h.message_end?.({ message: msg }, { model: a.model });
        };

        const callA = runCall("A");
        await seen.promise;
        await runCall("B");
        await callA;
        expect(aHits, `retry/${firstStatus}/${aFinalStatus} aHits`).toBe(2);
        expect(a.next(), `retry/${firstStatus}/${aFinalStatus}`).toBe(
          aFinalStatus === 422 ? null : THINKING_GEAR_REACTION_TOKENS,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 3. Disabled providers, sibling providers outside the negotiated selector,
  // and unhooked POSTs with distinct prompts (or disabled thinking) must never
  // claim another provider's pending injection.
  for (const mode of [
    "disabled-distinct",
    "disabled-same",
    "sibling-distinct",
    "sibling-same",
    "unhooked-distinct",
    "unhooked-thinking-off",
  ] as const) {
    for (const reject of ["A", "B"] as const) {
      const server = createServer((req, res) => {
        void (async () => {
          for await (const chunk of req) {
            void chunk;
          }
          const id = String(req.headers["x-who"] ?? "");
          const status = id === reject || id === "C" ? 422 : 200;
          if (status === 200) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          } else {
            res.writeHead(422, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ error: { message: "fixture", status: 422 } }),
            );
          }
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const a = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const modelB = { ...a.model, provider: "localmodels-lib-b" };
        const isDisabled = mode.startsWith("disabled");
        const isUnhooked = mode.startsWith("unhooked");
        const samePrompt =
          mode === "disabled-same" ||
          mode === "sibling-same" ||
          mode === "unhooked-thinking-off";
        const b = isDisabled ? makeGear(modelB) : { h: a.h, model: modelB };

        const runStream = async (id: "A" | "B" | "C") => {
          const target = id === "A" ? a : b;
          const content = id === "C" ? "C" : samePrompt ? "same" : id;
          const msg = await stream(
            target.model,
            { messages: [{ role: "user", content, timestamp: 12345 }] },
            {
              apiKey: "fixture",
              headers: { "x-who": id },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: 0,
              fetch: async (...args: Parameters<typeof fetch>) => {
                if (id === "A") await delayMs(60);
                return fetch(...args);
              },
              onPayload: (payload: Record<string, unknown>) => {
                if (id === "B") {
                  payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
                }
                return (
                  target.h.before_provider_request?.(
                    { payload },
                    { model: target.model },
                  ) ?? payload
                );
              },
              onResponse: (r: unknown) =>
                target.h.after_provider_response?.(r, { model: target.model }),
            },
          ).result();
          target.h.message_start?.({ message: msg }, { model: target.model });
          target.h.message_end?.({ message: msg }, { model: target.model });
        };

        if (isDisabled) await runStream("C");
        if (isUnhooked) {
          const unhookedBody =
            mode === "unhooked-thinking-off"
              ? {
                  model: "qwen",
                  messages: [
                    { role: "user", content: "same", timestamp: 12345 },
                  ],
                  reasoning_budget: THINKING_GEAR_REACTION_TOKENS,
                  enable_thinking: false,
                  max_tokens: 4096,
                }
              : {
                  model: "qwen",
                  messages: [{ role: "user", content: "B", timestamp: 12345 }],
                  reasoning_budget: THINKING_GEAR_REACTION_TOKENS,
                  max_tokens: 4096,
                };
          await Promise.all([
            runStream("A"),
            (async () => {
              await delayMs(10);
              const res = await fetch(
                `${String(a.model.baseUrl)}/chat/completions`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-who": "B",
                  },
                  body: JSON.stringify(unhookedBody),
                },
              );
              await res.text();
            })(),
          ]);
        } else {
          await Promise.all([runStream("A"), runStream("B")]);
        }

        const expected = reject === "A" ? null : THINKING_GEAR_REACTION_TOKENS;
        expect(a.next(), `${mode}/${reject}`).toBe(expected);
        if (isDisabled) b.h.session_shutdown?.({});
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 4. Prompt content hashing must never invoke nested toJSON or getters on
  // message objects.
  for (const kind of ["message-tojson", "message-getter"] as const) {
    let calls = 0;
    const server = createServer((req, res) => {
      void (async () => {
        for await (const chunk of req) {
          void chunk;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      })();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address() as AddressInfo;
      const g = makeGear({
        provider: "localmodels-lib-a",
        id: "qwen",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 8192,
      });
      const msg = await stream(
        g.model,
        { messages: [{ role: "user", content: "hi", timestamp: 12345 }] },
        {
          apiKey: "fixture",
          maxTokens: 4096,
          reasoningEffort: "high",
          maxRetries: 0,
          onPayload: (payload: Record<string, unknown>) => {
            const firstMsg = (
              payload.messages as Array<Record<string, unknown>>
            )[0];
            if (!firstMsg) throw new Error("missing first message");
            if (kind === "message-tojson") {
              firstMsg.extra = {
                toJSON() {
                  calls += 1;
                  return calls;
                },
              };
            } else {
              Object.defineProperty(firstMsg, "extra", {
                enumerable: true,
                get() {
                  calls += 1;
                  return calls;
                },
              });
            }
            const out = g.h.before_provider_request?.(
              { payload },
              { model: g.model },
            );
            expect(calls, `${kind} before serialization`).toBe(0);
            return out ?? payload;
          },
          onResponse: (r: unknown) =>
            g.h.after_provider_response?.(r, { model: g.model }),
        },
      ).result();
      g.h.message_start?.({ message: msg }, { model: g.model });
      g.h.message_end?.({ message: msg }, { model: g.model });
      expect(calls, `${kind} total calls`).toBe(1);
      expect(g.next(), `${kind} next`).toBe(THINKING_GEAR_REACTION_TOKENS);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 60_000);

it("preserves direct transport ownership across joined timers, readiness signals, unhashable prompts, and accessor-backed wire controls in real Pi 1.5.2", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();
  const piAgentDir = realpathSync(
    path.resolve(
      import.meta.dirname,
      "../node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  const { stream } = (await import(
    pathToFileURL(
      path.resolve(piAgentDir, "../pi-ai/dist/api/openai-completions.js"),
    ).href
  )) as {
    stream: (
      model: Record<string, unknown>,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => { result: () => Promise<Record<string, unknown>> };
  };

  interface GearHandle {
    h: Record<string, Handler>;
    model: Record<string, unknown>;
    next: () => unknown;
  }
  const makeGear = (model: Record<string, unknown>): GearHandle => {
    const h: Record<string, Handler> = {};
    expect(
      registerThinkingBudgetGears(
        {
          on(name: string, fn: Handler) {
            h[name] = fn;
          },
        },
        {
          enabled: true,
          budget: {
            field: "reasoning_budget",
            model: `${String(model.provider)}/${String(model.id)}`,
          },
        },
      ),
    ).toBe(true);
    const clean = () =>
      h.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
    clean();
    return {
      h,
      model,
      next() {
        h.agent_end?.({});
        h.agent_start?.({});
        clean();
        const out = h.before_provider_request?.(
          { payload: { max_tokens: 4096 } },
          { model },
        ) as Record<string, unknown> | undefined;
        h.session_shutdown?.({});
        return out?.reasoning_budget ?? null;
      },
    };
  };

  const makeDeferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };

  const delayMs = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  // 1. Joined-timer retry isolation: awaiting a timer created during A's
  // payload hook inside B's Promise.all completion must never retire A's
  // live retry across 409, 429, 500, or 403 (x-should-retry: true).
  for (const mode of ["retry-control", "retry-join"] as const) {
    for (const firstStatus of [409, 429, 500, 403] as const) {
      const seen = makeDeferred();
      let aTimer: Promise<void> | undefined;
      let attempts = 0;
      const server = createServer((req, res) => {
        void (async () => {
          for await (const chunk of req) {
            void chunk;
          }
          const id = String(req.headers["x-who"] ?? "");
          if (id === "A") attempts += 1;
          const status = id === "B" ? 500 : attempts === 1 ? firstStatus : 422;
          res.writeHead(status, {
            "content-type": "application/json",
            "retry-after-ms": "180",
            ...(status === 403 ? { "x-should-retry": "true" } : {}),
          });
          res.end(JSON.stringify({ error: { message: "fixture", status } }));
          if (id === "A" && attempts === 1) seen.resolve();
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const a = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const runCall = async (id: "A" | "B") => {
          const result = stream(
            a.model,
            { messages: [{ role: "user", content: id, timestamp: 12345 }] },
            {
              apiKey: "fixture",
              headers: { "x-who": id },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: id === "A" ? 1 : 0,
              maxRetryDelayMs: 500,
              onPayload: (payload: Record<string, unknown>) => {
                if (id === "B") {
                  payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
                }
                const out =
                  a.h.before_provider_request?.(
                    { payload },
                    { model: a.model },
                  ) ?? payload;
                if (id === "A") aTimer = delayMs(80);
                return out;
              },
              onResponse: (r: unknown) =>
                a.h.after_provider_response?.(r, { model: a.model }),
            },
          ).result();
          const msg =
            id === "B"
              ? (
                  await Promise.all([
                    result,
                    mode === "retry-join" && aTimer ? aTimer : delayMs(80),
                  ])
                )[0]
              : await result;
          a.h.message_start?.({ message: msg }, { model: a.model });
          a.h.message_end?.({ message: msg }, { model: a.model });
        };

        const callA = runCall("A");
        await seen.promise;
        await runCall("B");
        await callA;
        expect(attempts, `${mode}/${firstStatus} attempts`).toBe(2);
        expect(a.next(), `${mode}/${firstStatus}`).toBeNull();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 2. Readiness signals and unhashable prompts (message getter / nested
  // toJSON) must never allow an independent unhooked POST with a distinct
  // prompt to claim A's injected attempt.
  for (const mode of [
    "plain",
    "signal",
    "fetch-created-signal",
    "getter",
    "tojson",
  ] as const) {
    for (const reject of ["A", "B"] as const) {
      const seen = makeDeferred();
      let fetchReady: Promise<void> | undefined;
      let calls = 0;
      let atHook = 0;
      const server = createServer((req, res) => {
        void (async () => {
          for await (const chunk of req) {
            void chunk;
          }
          const id = String(req.headers["x-who"] ?? "");
          const status = id === reject ? 422 : 200;
          if (status === 200) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          } else {
            res.writeHead(422, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ error: { message: "fixture", status: 422 } }),
            );
          }
        })();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = server.address() as AddressInfo;
        const a = makeGear({
          provider: "localmodels-lib-a",
          id: "qwen",
          api: "openai-completions",
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 8192,
        });
        const callA = (async () => {
          const msg = await stream(
            a.model,
            { messages: [{ role: "user", content: "A", timestamp: 12345 }] },
            {
              apiKey: "fixture",
              headers: { "x-who": "A" },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: 0,
              fetch: async (...args: Parameters<typeof fetch>) => {
                if (mode === "signal") {
                  seen.resolve();
                } else if (mode === "fetch-created-signal") {
                  const inner = makeDeferred();
                  fetchReady = inner.promise;
                  seen.resolve();
                  inner.resolve();
                }
                await delayMs(65);
                return fetch(...args);
              },
              onPayload: (payload: Record<string, unknown>) => {
                const firstMsg = (
                  payload.messages as Array<Record<string, unknown>>
                )[0];
                if (!firstMsg) throw new Error("missing first message");
                if (mode === "getter") {
                  Object.defineProperty(firstMsg, "extra", {
                    enumerable: true,
                    get() {
                      calls += 1;
                      return 7;
                    },
                  });
                } else if (mode === "tojson") {
                  firstMsg.extra = {
                    toJSON() {
                      calls += 1;
                      return 7;
                    },
                  };
                }
                const out =
                  a.h.before_provider_request?.(
                    { payload },
                    { model: a.model },
                  ) ?? payload;
                atHook = calls;
                return out;
              },
              onResponse: (r: unknown) =>
                a.h.after_provider_response?.(r, { model: a.model }),
            },
          ).result();
          a.h.message_start?.({ message: msg }, { model: a.model });
          a.h.message_end?.({ message: msg }, { model: a.model });
        })();

        if (mode === "signal" || mode === "fetch-created-signal") {
          await seen.promise;
          if (fetchReady) await fetchReady;
        } else {
          await delayMs(10);
        }
        const res = await fetch(`${String(a.model.baseUrl)}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-who": "B" },
          body: JSON.stringify({
            model: "qwen",
            messages: [{ role: "user", content: "B" }],
            reasoning_budget: THINKING_GEAR_REACTION_TOKENS,
            max_tokens: 4096,
          }),
        });
        await res.text();
        await callA;

        if (mode === "getter" || mode === "tojson") {
          expect(atHook, `${mode}/${reject} before serialization`).toBe(0);
          expect(calls, `${mode}/${reject} total evaluations`).toBe(1);
        }
        expect(a.next(), `${mode}/${reject}`).toBe(
          reject === "A" ? null : THINKING_GEAR_REACTION_TOKENS,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  }

  // 3. Excluded, disabled, explicit-getter, and injected payloads must never
  // evaluate stateful accessors during before_provider_request or alter wire
  // controls on serialization.
  for (const mode of [
    "access-control",
    "access-control-nested",
    "access-sibling",
    "access-sibling-nested",
    "access-disabled",
    "access-disabled-nested",
    "access-enabled-explicit",
    "access-enabled-explicit-nested",
    "access-injected-extra",
  ] as const) {
    const disabled = mode.includes("disabled");
    const nested = mode.endsWith("nested");
    const injectedExtra = mode === "access-injected-extra";
    const wire: Array<{
      id: string;
      budget: unknown;
      enableThinking: unknown;
      extra: unknown;
    }> = [];
    let calls = 0;
    let atHook = 0;
    const server = createServer((req, res) => {
      void (async () => {
        let body = "";
        for await (const chunk of req) {
          body += String(chunk);
        }
        const id = String(req.headers["x-who"] ?? "");
        const parsed = JSON.parse(body) as {
          reasoning_budget?: unknown;
          chat_template_kwargs?: { enable_thinking?: unknown };
          extra?: unknown;
        };
        wire.push({
          id,
          budget: parsed.reasoning_budget,
          enableThinking: parsed.chat_template_kwargs?.enable_thinking,
          extra: parsed.extra,
        });
        if (id === "C") {
          res.writeHead(422, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: { message: "fixture", status: 422 } }),
          );
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          );
        }
      })();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address() as AddressInfo;
      const a = makeGear({
        provider: "localmodels-lib-a",
        id: "qwen",
        api: "openai-completions",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 8192,
      });
      const otherModel = { ...a.model, provider: "localmodels-lib-b" };
      const b = disabled
        ? makeGear(otherModel)
        : mode.startsWith("access-sibling")
          ? { h: a.h, model: otherModel }
          : a;

      const runCall = async (id: "B" | "C") => {
        const msg = await stream(
          b.model,
          { messages: [{ role: "user", content: id, timestamp: 12345 }] },
          {
            apiKey: "fixture",
            headers: { "x-who": id },
            maxTokens: 4096,
            reasoningEffort: "high",
            maxRetries: 0,
            onPayload: (payload: Record<string, unknown>) => {
              if (id === "B") {
                if (injectedExtra) {
                  Object.defineProperty(payload, "extra", {
                    enumerable: true,
                    get() {
                      calls += 1;
                      return calls;
                    },
                  });
                } else if (nested) {
                  payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
                  payload.chat_template_kwargs = {
                    get enable_thinking() {
                      calls += 1;
                      return calls === 1;
                    },
                  };
                } else {
                  Object.defineProperty(payload, "reasoning_budget", {
                    enumerable: true,
                    get() {
                      calls += 1;
                      return 95 + calls;
                    },
                  });
                }
                if (mode.startsWith("access-control")) return payload;
              }
              const out =
                b.h.before_provider_request?.(
                  { payload },
                  { model: b.model },
                ) ?? payload;
              atHook = calls;
              return out;
            },
            onResponse: (r: unknown) =>
              b.h.after_provider_response?.(r, { model: b.model }),
          },
        ).result();
        b.h.message_start?.({ message: msg }, { model: b.model });
        b.h.message_end?.({ message: msg }, { model: b.model });
      };

      if (disabled) await runCall("C");
      await runCall("B");
      const last = wire.at(-1);
      expect(atHook, `${mode} before serialization`).toBe(0);
      expect(calls, `${mode} total getter calls`).toBe(1);
      expect(last?.budget, `${mode} wire budget`).toBe(
        THINKING_GEAR_REACTION_TOKENS,
      );
      if (nested) {
        expect(last?.enableThinking, `${mode} wire enable_thinking`).toBe(true);
      }
      if (injectedExtra) {
        expect(last?.extra, `${mode} wire extra`).toBe(1);
      }
      a.h.session_shutdown?.({});
      if (disabled) b.h.session_shutdown?.({});
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 60_000);

it("preserves transport ownership across nested requests, payload copies, nextTick dispatch, lazy caps, serializer keys, frozen options, and POST redirects in real Pi 1.5.2", async () => {
  const { THINKING_GEAR_REACTION_TOKENS, registerThinkingBudgetGears } =
    await loadPiMcp();
  const piAgentDir = realpathSync(
    path.resolve(
      import.meta.dirname,
      "../node_modules/@earendil-works/pi-coding-agent",
    ),
  );
  const { stream } = (await import(
    pathToFileURL(
      path.resolve(piAgentDir, "../pi-ai/dist/api/openai-completions.js"),
    ).href
  )) as {
    stream: (
      model: Record<string, unknown>,
      context: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => { result: () => Promise<Record<string, unknown>> };
  };
  interface ExtensionRunnerLike {
    getModel: () => Record<string, unknown>;
    onError: (fn: (err: { error: unknown }) => void) => void;
    emitBeforeProviderRequest: (
      payload: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
  }
  const { ExtensionRunner } = (await import(
    pathToFileURL(path.resolve(piAgentDir, "dist/core/extensions/runner.js"))
      .href
  )) as {
    ExtensionRunner: new (
      extensions: Array<{
        path: string;
        handlers: Map<string, Handler[]>;
      }>,
      context: Record<string, unknown>,
      cwd: string,
    ) => ExtensionRunnerLike;
  };

  interface GearHandle {
    h: Record<string, Handler>;
    model: Record<string, unknown>;
    next: () => unknown;
  }
  const makeGear = (model: Record<string, unknown>): GearHandle => {
    const h: Record<string, Handler> = {};
    expect(
      registerThinkingBudgetGears(
        {
          on(name: string, fn: Handler) {
            h[name] = fn;
          },
        },
        {
          enabled: true,
          budget: {
            field: "reasoning_budget",
            model: `${String(model.provider)}/${String(model.id)}`,
          },
        },
      ),
    ).toBe(true);
    const clean = () =>
      h.tool_result?.({
        toolName: "mcp__computer__ui_exec",
        content: [{ type: "text", text: "ok" }],
      });
    clean();
    return {
      h,
      model,
      next() {
        h.agent_end?.({});
        h.agent_start?.({});
        clean();
        const out = h.before_provider_request?.(
          { payload: { max_tokens: 4096 } },
          { model },
        ) as Record<string, unknown> | undefined;
        h.session_shutdown?.({});
        return out?.reasoning_budget ?? null;
      },
    };
  };

  const makeModel = (port: number): Record<string, unknown> => ({
    id: "qwen",
    provider: "localmodels-lib-a",
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65536,
    maxTokens: 8192,
  });

  const makeRunner = (
    model: Record<string, unknown>,
    fns: Handler[],
    errors: unknown[],
  ): ExtensionRunnerLike => {
    const extensions = fns.map((fn) => ({
      path: "fixture",
      handlers: new Map<string, Handler[]>([["before_provider_request", [fn]]]),
    }));
    const runner = new ExtensionRunner(extensions, {}, process.cwd());
    runner.getModel = () => model;
    runner.onError((err) => errors.push(err.error));
    return runner;
  };

  // 1. Full 11-mode ExtensionRunner matrix across both HTTP 422 and HTTP 400
  // and both rejection polarities (A rejected vs B/control rejected).
  const coreModes = [
    "plain",
    "hints",
    "nested",
    "copy",
    "tick",
    "warmup",
    "key-control",
    "key",
    "frozen",
    "remove",
    "redirect",
  ] as const;
  for (const rejectCode of [422, 400] as const) {
    for (const mode of coreModes) {
      for (const reject of ["A", "B"] as const) {
        const wire: Array<{
          id: string;
          model: unknown;
          budget: unknown;
          status: number;
        }> = [];
        const errors: unknown[] = [];
        const server = createServer((req, res) => {
          void (async () => {
            let raw = "";
            for await (const chunk of req) {
              raw += String(chunk);
            }
            const id = String(req.headers["x-who"] ?? "");
            const parsed = JSON.parse(raw) as {
              model?: unknown;
              reasoning_budget?: unknown;
            };
            const status =
              mode === "redirect" && wire.length === 0
                ? 307
                : id === reject
                  ? rejectCode
                  : 200;
            wire.push({
              id,
              model: parsed.model,
              budget: parsed.reasoning_budget ?? null,
              status,
            });
            if (mode === "hints") {
              res.writeEarlyHints({
                link: "</style.css>; rel=preload; as=style",
              });
            }
            if (status === 307) {
              res.writeHead(307, {
                location: "/v1/deployment/chat/completions",
              });
              res.end();
            } else if (status === 200) {
              res.writeHead(200, { "content-type": "text/event-stream" });
              res.end(
                'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
              );
            } else {
              res.writeHead(status, { "content-type": "application/json" });
              res.end(
                JSON.stringify({ error: { message: "fixture", status } }),
              );
            }
          })();
        });
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        const addr = server.address() as AddressInfo;
        const a = makeGear(makeModel(addr.port));
        const { h, model } = a;
        let calls = 0;
        let atHook = 0;
        const postNestedWarmup = async () => {
          const m = { ...model, id: "other" };
          return stream(
            m,
            { messages: [{ role: "user", content: "B", timestamp: 12346 }] },
            {
              apiKey: "fixture",
              headers: { "x-who": "B" },
              maxTokens: 1,
              maxRetries: 0,
              onPayload: (payload: Record<string, unknown>) =>
                h.before_provider_request?.({ payload }, { model: m }) ??
                payload,
              onResponse: (r: unknown) =>
                h.after_provider_response?.(r, { model: m }),
            },
          ).result();
        };
        const prepare: Handler = (ev) => {
          const payload = (ev as { payload: Record<string, unknown> }).payload;
          if (mode === "warmup") {
            delete payload.max_completion_tokens;
            Object.defineProperty(payload, "max_tokens", {
              enumerable: true,
              get() {
                calls += 1;
                return 1;
              },
            });
          } else if (mode === "key" || mode === "key-control") {
            if (mode === "key-control") {
              payload.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
            }
            payload.toJSON = function toJSON(
              this: Record<string, unknown>,
              key?: string,
            ) {
              calls += 1;
              return { ...this, model: key === "" ? "qwen" : "fallback" };
            };
          } else if (mode === "frozen") {
            Object.freeze(
              Object.assign(payload, { reasoning_budget: undefined }),
            );
          }
        };
        const later: Handler = (ev) => {
          const payload = (ev as { payload: Record<string, unknown> }).payload;
          atHook = calls;
          if (mode === "copy") return { ...payload, temperature: 0.7 };
          if (mode === "remove") delete payload.reasoning_budget;
          return undefined;
        };
        const gearHook = h.before_provider_request;
        if (!gearHook) throw new Error("missing before_provider_request hook");
        const runner = makeRunner(model, [prepare, gearHook, later], errors);
        try {
          const msg = await stream(
            model,
            { messages: [{ role: "user", content: "A", timestamp: 12345 }] },
            {
              apiKey: "fixture",
              headers: { "x-who": "A" },
              maxTokens: 4096,
              reasoningEffort: "high",
              maxRetries: 0,
              fetch: async (...args: Parameters<typeof fetch>) => {
                if (mode === "nested") await postNestedWarmup();
                if (mode === "tick") {
                  return new Promise<Response>((resolve, rejectPromise) => {
                    process.nextTick(() => {
                      fetch(...args).then(resolve, rejectPromise);
                    });
                  });
                }
                return fetch(...args);
              },
              onPayload: (p: Record<string, unknown>) =>
                runner.emitBeforeProviderRequest(p),
              onResponse: (r: unknown) =>
                h.after_provider_response?.(r, { model }),
            },
          ).result();
          h.message_start?.({ message: msg }, { model });
          h.message_end?.({ message: msg }, { model });
          const next = a.next();
          const noBudget = mode === "warmup" || mode === "remove";
          const sent = wire.at(-1);
          const expected =
            reject === "A" &&
            sent?.budget === THINKING_GEAR_REACTION_TOKENS &&
            !noBudget &&
            mode !== "key-control"
              ? null
              : THINKING_GEAR_REACTION_TOKENS;
          const label = `${rejectCode}/${mode}/${reject}`;
          expect(errors, `${label} extension errors`).toEqual([]);
          expect(sent?.model, `${label} wire model`).toBe("qwen");
          expect(sent?.budget, `${label} wire budget`).toBe(
            noBudget ? null : THINKING_GEAR_REACTION_TOKENS,
          );
          expect(next, `${label} next budget`).toBe(expected);
          if (mode === "warmup" || mode === "key" || mode === "key-control") {
            expect(atHook, `${label} before serialization`).toBe(0);
            expect(calls, `${label} total evaluations`).toBe(1);
          }
        } finally {
          h.session_shutdown?.({});
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
  }

  // 2. Targeted edge variants: nested bare fetch & explicit-96 stream,
  // copy-first + copy-retry + copy-remove + sync fetch, lazy
  // max_completion_tokens, frozen explicit budget, and 308 / chained /
  // outside-basePath POST redirects.
  interface EdgeSpec {
    name: string;
    reject?: "A" | "B";
    maxRetries?: number;
    directSyncFetch?: boolean;
    expectedNext: number | null;
    expectedCalls?: number;
    expectedWireBudget?: number | null;
    serverStep?: (ctx: { id: string; wireLen: number; aAttempts: number }) => {
      status: number;
      location?: string;
      headers?: Record<string, string>;
    };
    makeExtensions?: (gearHook: Handler) => Handler[];
    prepare?: (payload: Record<string, unknown>, inc: () => void) => void;
    later?: (payload: Record<string, unknown>) => unknown;
    onFetch?: (
      args: Parameters<typeof fetch>,
      ctx: { h: Record<string, Handler>; model: Record<string, unknown> },
    ) => Promise<Response>;
  }

  const edgeSpecs: EdgeSpec[] = [
    {
      name: "nested-bare-other/A",
      reject: "A",
      expectedNext: null,
      onFetch: async (args, { model }) => {
        const res = await fetch(`${String(model.baseUrl)}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-who": "B" },
          body: JSON.stringify({
            model: "other",
            messages: [{ role: "user", content: "B" }],
            max_tokens: 1,
          }),
        });
        await res.text();
        return fetch(...args);
      },
    },
    {
      name: "nested-bare-other/B",
      reject: "B",
      expectedNext: THINKING_GEAR_REACTION_TOKENS,
      onFetch: async (args, { model }) => {
        const res = await fetch(`${String(model.baseUrl)}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-who": "B" },
          body: JSON.stringify({
            model: "other",
            messages: [{ role: "user", content: "B" }],
            max_tokens: 1,
          }),
        });
        await res.text();
        return fetch(...args);
      },
    },
    {
      name: "nested-bare-same-model-diff-prompt/B",
      reject: "B",
      expectedNext: THINKING_GEAR_REACTION_TOKENS,
      onFetch: async (args, { model }) => {
        const res = await fetch(`${String(model.baseUrl)}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-who": "B" },
          body: JSON.stringify({
            model: "qwen",
            messages: [{ role: "user", content: "B" }],
            reasoning_budget: THINKING_GEAR_REACTION_TOKENS,
            max_tokens: 4096,
          }),
        });
        await res.text();
        return fetch(...args);
      },
    },
    {
      name: "nested-pi-explicit96-same-prompt/B",
      reject: "B",
      expectedNext: THINKING_GEAR_REACTION_TOKENS,
      onFetch: async (args, { h, model }) => {
        await stream(
          model,
          { messages: [{ role: "user", content: "A", timestamp: 12345 }] },
          {
            apiKey: "fixture",
            headers: { "x-who": "B" },
            maxTokens: 4096,
            reasoningEffort: "high",
            maxRetries: 0,
            onPayload: (p: Record<string, unknown>) => {
              p.reasoning_budget = THINKING_GEAR_REACTION_TOKENS;
              return (
                h.before_provider_request?.({ payload: p }, { model }) ?? p
              );
            },
            onResponse: (r: unknown) =>
              h.after_provider_response?.(r, { model }),
          },
        ).result();
        return fetch(...args);
      },
    },
    {
      name: "copy-gear-first",
      reject: "A",
      expectedNext: null,
      makeExtensions: (gearHook) => [
        gearHook,
        (ev) => ({
          ...(ev as { payload: Record<string, unknown> }).payload,
          temperature: 0.7,
        }),
      ],
    },
    {
      name: "copy-retry-409-422",
      reject: "A",
      maxRetries: 1,
      expectedNext: null,
      later: (p) => ({ ...p, temperature: 0.7 }),
      serverStep: ({ aAttempts }) =>
        aAttempts === 1
          ? { status: 409, headers: { "retry-after-ms": "10" } }
          : { status: 422 },
    },
    {
      name: "copy-remove",
      reject: "A",
      expectedNext: THINKING_GEAR_REACTION_TOKENS,
      expectedWireBudget: null,
      later: (p) => {
        const clone = { ...p };
        delete clone.reasoning_budget;
        return clone;
      },
    },
    {
      name: "copy-direct-sync-fetch",
      reject: "A",
      directSyncFetch: true,
      expectedNext: null,
      later: (p) => ({ ...p, temperature: 0.7 }),
    },
    {
      name: "warmup-max_completion_tokens-accessor",
      reject: "A",
      expectedNext: THINKING_GEAR_REACTION_TOKENS,
      expectedCalls: 1,
      expectedWireBudget: null,
      prepare: (p, inc) => {
        delete p.max_tokens;
        Object.defineProperty(p, "max_completion_tokens", {
          enumerable: true,
          get() {
            inc();
            return 1;
          },
        });
      },
    },
    {
      name: "frozen-explicit-128",
      reject: "A",
      expectedNext: THINKING_GEAR_REACTION_TOKENS,
      expectedWireBudget: 128,
      prepare: (p) => {
        Object.freeze(Object.assign(p, { reasoning_budget: 128 }));
      },
    },
    {
      name: "redirect-308-422",
      reject: "A",
      expectedNext: null,
      serverStep: ({ wireLen }) =>
        wireLen === 0
          ? { status: 308, location: "/v1/deployment/chat/completions" }
          : { status: 422 },
    },
    {
      name: "redirect-307-308-422-chain",
      reject: "A",
      expectedNext: null,
      serverStep: ({ wireLen }) =>
        wireLen === 0
          ? { status: 307, location: "/v1/hop1/chat/completions" }
          : wireLen === 1
            ? { status: 308, location: "/v1/hop2/chat/completions" }
            : { status: 422 },
    },
    {
      name: "redirect-outside-basePath-422",
      reject: "A",
      expectedNext: THINKING_GEAR_REACTION_TOKENS,
      serverStep: ({ wireLen }) =>
        wireLen === 0
          ? { status: 307, location: "/v2/chat/completions" }
          : { status: 422 },
    },
  ];

  for (const spec of edgeSpecs) {
    const wire: Array<{ id: string; budget: unknown; status: number }> = [];
    const errors: unknown[] = [];
    let aAttempts = 0;
    const server = createServer((req, res) => {
      void (async () => {
        let raw = "";
        for await (const chunk of req) {
          raw += String(chunk);
        }
        const id = String(req.headers["x-who"] ?? "A");
        const parsed = JSON.parse(raw) as { reasoning_budget?: unknown };
        if (id === "A") aAttempts += 1;
        const step = spec.serverStep
          ? spec.serverStep({ id, wireLen: wire.length, aAttempts })
          : { status: id === spec.reject ? 422 : 200 };
        wire.push({
          id,
          budget: parsed.reasoning_budget ?? null,
          status: step.status,
        });
        if (step.status === 307 || step.status === 308) {
          res.writeHead(step.status, { location: step.location ?? "/v1/next" });
          res.end();
        } else if (step.status === 200) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            'data: {"id":"ok","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          );
        } else {
          res.writeHead(step.status, {
            "content-type": "application/json",
            ...(step.headers ?? {}),
          });
          res.end(
            JSON.stringify({
              error: { message: "fixture", status: step.status },
            }),
          );
        }
      })();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address() as AddressInfo;
    const a = makeGear(makeModel(addr.port));
    const { h, model } = a;
    let calls = 0;
    let atHook = 0;
    const gearHook = h.before_provider_request;
    if (!gearHook) throw new Error("missing before_provider_request hook");
    const fns = spec.makeExtensions
      ? spec.makeExtensions(gearHook)
      : [
          (ev: unknown) => {
            spec.prepare?.(
              (ev as { payload: Record<string, unknown> }).payload,
              () => {
                calls += 1;
              },
            );
          },
          gearHook,
          (ev: unknown) => {
            atHook = calls;
            return spec.later?.(
              (ev as { payload: Record<string, unknown> }).payload,
            );
          },
        ];
    const runner = makeRunner(model, fns, errors);
    try {
      if (spec.directSyncFetch) {
        const out = await runner.emitBeforeProviderRequest({
          model: "qwen",
          messages: [{ role: "user", content: "A" }],
          max_tokens: 4096,
        });
        const res = await fetch(`${String(model.baseUrl)}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-who": "A" },
          body: JSON.stringify(out),
        });
        await res.text();
      } else {
        const msg = await stream(
          model,
          { messages: [{ role: "user", content: "A", timestamp: 12345 }] },
          {
            apiKey: "fixture",
            headers: { "x-who": "A" },
            maxTokens: 4096,
            reasoningEffort: "high",
            maxRetries: spec.maxRetries ?? 0,
            maxRetryDelayMs: 50,
            fetch: async (...args: Parameters<typeof fetch>) =>
              spec.onFetch ? spec.onFetch(args, { h, model }) : fetch(...args),
            onPayload: (p: Record<string, unknown>) =>
              runner.emitBeforeProviderRequest(p),
            onResponse: (r: unknown) =>
              h.after_provider_response?.(r, { model }),
          },
        ).result();
        h.message_start?.({ message: msg }, { model });
        h.message_end?.({ message: msg }, { model });
      }
      expect(errors, `${spec.name} extension errors`).toEqual([]);
      expect(a.next(), `${spec.name} next budget`).toBe(spec.expectedNext);
      if (spec.expectedCalls !== undefined) {
        expect(atHook, `${spec.name} before serialization`).toBe(0);
        expect(calls, `${spec.name} total evaluations`).toBe(
          spec.expectedCalls,
        );
      }
      if (spec.expectedWireBudget !== undefined) {
        expect(wire.at(-1)?.budget, `${spec.name} wire budget`).toBe(
          spec.expectedWireBudget,
        );
      }
    } finally {
      h.session_shutdown?.({});
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
}, 60_000);
