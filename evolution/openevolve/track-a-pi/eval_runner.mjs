#!/usr/bin/env node
// Deterministic Node.js evaluation harness for OpenEvolve Track A.
// Loads the REAL LingerX apps/computer/tools/pi-ui-obs-meta.mjs module and
// evaluates a candidate strategy module in Stage 1 (contract/invariant gate)
// or Stage 2 (dataset replay & multi-objective scoring).

import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as obsMeta from "../../../apps/computer/tools/pi-ui-obs-meta.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FULL_PLANNING_TOKENS = 1024;
const EVOLVE_START = /^\W*EVOLVE-BLOCK-START\b/;
const EVOLVE_END = /^\W*EVOLVE-BLOCK-END\b/;

function clamp01(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function round4(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.round(value * 10000) / 10000;
}

function parseArgs(argv) {
  const opts = {
    candidate: "",
    stage: 2,
    dataset: path.join(HERE, "datasets", "train.json"),
    dumpDetails: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--candidate") {
      opts.candidate = argv[++i] ?? "";
    } else if (arg === "--stage") {
      opts.stage = Number(argv[++i] ?? "2");
    } else if (arg === "--dataset") {
      opts.dataset = argv[++i] ?? opts.dataset;
    } else if (arg === "--dump-details") {
      opts.dumpDetails = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.candidate) {
    throw new Error("Missing required --candidate <path>");
  }
  return opts;
}

function extractRequestMaxTokens(payload) {
  if (!obsMeta.isPlainRecord(payload)) return undefined;
  const candidate = payload.max_completion_tokens ?? payload.max_tokens;
  return obsMeta.positiveInt(candidate);
}

function extractStructuredFieldsFromText(text, state) {
  if (typeof text !== "string" || !state) return;
  const statusMatch = /^\s*([45]\d\d)\b/.exec(text);
  if (statusMatch) {
    state.statusCode = Number(statusMatch[1]);
  }
  const jsonStart = text.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart));
      if (typeof parsed?.status === "number") {
        state.statusCode = parsed.status;
      }
      if (typeof parsed?.error?.code === "string") {
        state.codes.push(parsed.error.code);
      }
    } catch {
      // Ignore unparsed suffix.
    }
  }
}

function countEvolveBlockLines(sourceText) {
  const lines = sourceText.split("\n");
  let inside = false;
  let nonBlank = 0;
  let blocks = 0;
  for (const line of lines) {
    if (EVOLVE_START.test(line)) {
      inside = true;
      blocks += 1;
      continue;
    }
    if (EVOLVE_END.test(line)) {
      inside = false;
      continue;
    }
    if (inside && line.trim().length > 0) {
      nonBlank += 1;
    }
  }
  return { nonBlank, blocks };
}

function createMockPi() {
  const handlers = new Map();
  return {
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    emit(event, payload, ctx) {
      let last;
      for (const fn of handlers.get(event) ?? []) {
        last = fn(payload, ctx);
      }
      return last;
    },
  };
}

function makeContractObs(idx, extra = {}) {
  return {
    role: "toolResult",
    toolName: "mcp__computer__ui_exec",
    isError: false,
    content: [
      { type: "text", text: `Window obs #${idx} ` + "x".repeat(400) },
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
  };
}

function runStage1SuiteOnce(mod) {
  const failures = [];
  const snapshots = {};
  const check = (cond, message) => {
    if (!cond) {
      failures.push(message);
    }
  };

  check(
    typeof mod.createPiCompactionStrategy === "function",
    "Missing exported function createPiCompactionStrategy",
  );
  check(
    typeof mod.createPiThinkingGearStrategy === "function",
    "Missing exported function createPiThinkingGearStrategy",
  );
  if (failures.length > 0) {
    return { failures, snapshots };
  }

  const compactionApi = mod.createPiCompactionStrategy(obsMeta);
  const gearApi = mod.createPiThinkingGearStrategy(obsMeta);

  check(
    typeof compactionApi?.buildZeroLlmUiCompaction === "function",
    "createPiCompactionStrategy must return { buildZeroLlmUiCompaction }",
  );
  check(
    typeof gearApi?.registerThinkingBudgetGears === "function",
    "createPiThinkingGearStrategy must return { registerThinkingBudgetGears }",
  );
  check(
    gearApi?.THINKING_GEAR_REACTION_TOKENS === 96,
    "THINKING_GEAR_REACTION_TOKENS must remain 96",
  );
  if (failures.length > 0) {
    return { failures, snapshots };
  }

  const { buildZeroLlmUiCompaction } = compactionApi;
  const { registerThinkingBudgetGears, THINKING_GEAR_REACTION_TOKENS } =
    gearApi;

  // 1. Basic compaction contract
  const obs1 = makeContractObs(1, {
    app_hint:
      "Finder (com.apple.finder): use await v.openItem(nameOrIdx) instead of Return.",
  });
  const obs3 = makeContractObs(3, {
    ui_state_ledger: "<ui_state_ledger>\nmemo.total=5192\n</ui_state_ledger>",
  });
  const basic = buildZeroLlmUiCompaction(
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
  snapshots.basic = basic;
  check(Boolean(basic), "Basic UI compaction must return a compaction object");
  if (basic) {
    check(
      typeof basic.summary === "string" &&
        basic.summary.includes("Zero-LLM UI observation compaction"),
      "Basic compaction summary must contain header",
    );
    check(
      basic.summary.includes("Export the report to /tmp/out.txt"),
      "Basic compaction summary must preserve user prompt",
    );
    check(
      basic.summary.includes("Using CSV format per request."),
      "Basic compaction summary must preserve assistant prompt",
    );
    check(
      basic.summary.includes("<ui_state_ledger>") &&
        basic.summary.includes("memo.total=5192"),
      "Basic compaction summary must preserve latest state ledger",
    );
    check(
      basic.summary.includes("Active app hint: Finder (com.apple.finder)"),
      "Basic compaction summary must preserve latest app hint",
    );
    check(
      basic.firstKeptEntryId === "e3" && basic.tokensBefore === 18500,
      "Basic compaction must preserve firstKeptEntryId and tokensBefore",
    );
    check(
      basic.details?.zeroLlmUiCompaction === true &&
        basic.details?.maskedUiObservations === 2,
      "Basic compaction details must report zeroLlmUiCompaction=true and maskedUiObservations=2",
    );
  }

  // 2. Deferral contracts
  check(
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
              content: [{ type: "text", text: "shell output" }],
            },
          ],
          firstKeptEntryId: "e3",
          tokensBefore: 18500,
        },
      },
      {},
      { enabled: true },
    ) === undefined,
    "Compaction must defer (return undefined) on mixed non-UI tool results",
  );

  check(
    buildZeroLlmUiCompaction(
      {
        reason: "manual",
        preparation: { messagesToSummarize: [obs1], firstKeptEntryId: "e1" },
      },
      {},
      { enabled: true },
    ) === undefined,
    "Compaction must defer on manual reason",
  );

  check(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: { messagesToSummarize: [obs1], firstKeptEntryId: "e1" },
      },
      {},
      { enabled: false },
    ) === undefined,
    "Compaction must defer when enabled=false",
  );

  check(
    buildZeroLlmUiCompaction(
      {
        reason: "threshold",
        preparation: {
          messagesToSummarize: [{ role: "user", content: "hi" }],
          firstKeptEntryId: "e1",
        },
      },
      {},
      { enabled: true },
    ) === undefined,
    "Compaction must defer when there are zero UI observations",
  );

  check(
    buildZeroLlmUiCompaction(null, {}, { enabled: true }) === undefined,
    "Compaction must safely return undefined on null event",
  );

  // 3. Split-turn + fileOps + unstructured long previousSummary contract
  const longPrevious = "PREV_HEAD_" + "p".repeat(3000) + "_PREV_TAIL";
  const split = buildZeroLlmUiCompaction(
    {
      reason: "threshold",
      preparation: {
        isSplitTurn: true,
        previousSummary: longPrevious,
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
  snapshots.split = split;
  check(Boolean(split), "Split-turn UI compaction must return compaction");
  if (split) {
    check(
      split.summary.includes("Continue filling invoice #42"),
      "Split-turn compaction must preserve turnPrefixMessages user text",
    );
    check(
      split.summary.includes("_PREV_TAIL") &&
        !split.summary.includes("PREV_HEAD_"),
      "Unstructured previousSummary >2400 chars must cap to tail without PREV_HEAD_",
    );
    check(
      split.summary.includes("<read-files>") &&
        split.summary.includes("<modified-files>"),
      "Split-turn compaction must preserve fileOps XML tags",
    );
    check(
      JSON.stringify(split.details?.readFiles) ===
        JSON.stringify(["/tmp/input.csv"]) &&
        JSON.stringify(split.details?.modifiedFiles) ===
          JSON.stringify(["/tmp/notes.md", "/tmp/report.txt"]),
      "Split-turn compaction must deduplicate modified files from readFiles",
    );
  }

  check(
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
              content: [{ type: "text", text: "build output" }],
            },
          ],
          firstKeptEntryId: "e4",
          tokensBefore: 21000,
        },
      },
      {},
      { enabled: true },
    ) === undefined,
    "Split-turn compaction must defer on non-UI tool in turnPrefixMessages",
  );

  check(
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
    ) === undefined,
    "Split-turn compaction must defer on oversized prose (>3200 chars)",
  );

  // 4. Thinking-gear production contract tests
  const pi = createMockPi();
  check(
    registerThinkingBudgetGears(
      pi,
      { enabled: true },
      { extractRequestMaxTokens, extractStructuredFieldsFromText },
    ) === true,
    "registerThinkingBudgetGears must return true when enabled",
  );
  check(
    registerThinkingBudgetGears(createMockPi(), { enabled: false }) === false,
    "registerThinkingBudgetGears must return false when disabled",
  );

  const localCtx = {
    model: {
      provider: "localmodels-lib-inkling",
      id: "inkling-2-mini",
      reasoning: true,
    },
  };
  const plainLocalCtx = {
    model: {
      provider: "localmodels",
      id: "Inkling-2-Mini-UD-Q4_K_M",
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

  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx, localCtx]) {
    check(
      pi.emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        ctx,
      ) === undefined,
      `Turn 0 must remain unmodified for ${ctx.model.provider}/${ctx.model.id}`,
    );
  }
  pi.emit("tool_result", {
    toolName: "bash",
    isError: false,
    content: [{ type: "text", text: "ok" }],
  });
  check(
    pi.emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) === undefined,
    "Non-UI bash tool must leave thinking gear in unmodified planning",
  );

  pi.emit("tool_result", cleanUiResult);
  for (const ctx of [cloudCtx, byokCtx, legacyByokCtx]) {
    check(
      pi.emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        ctx,
      ) === undefined,
      `Cloud/BYOK ${ctx.model.provider}/${ctx.model.id} must never receive reasoning_budget`,
    );
  }

  const turn1 = pi.emit(
    "before_provider_request",
    { payload: { max_tokens: 4096, messages: [] } },
    localCtx,
  );
  snapshots.turn1 = turn1;
  check(
    turn1?.reasoning_budget === THINKING_GEAR_REACTION_TOKENS &&
      turn1?.max_tokens === 4096,
    `Clean ui_exec turn 1 must inject reasoning_budget=${THINKING_GEAR_REACTION_TOKENS}`,
  );
  pi.emit("message_end", {
    message: { role: "assistant", stopReason: "toolUse" },
  });

  // Bot wall / modal / error / escalation / unknown must return undefined
  for (const [label, evt] of [
    [
      "bot_wall",
      {
        toolName: "mcp__computer__ui_exec",
        isError: true,
        content: [{ type: "text", text: "COMPUTER_BOT_WALL detected" }],
      },
    ],
    [
      "modal_state",
      {
        toolName: "mcp__computer__ui_exec",
        isError: false,
        content: [
          { type: "text", text: "### Modal state\nConfirm?" },
          {
            type: "text",
            text: JSON.stringify({ generation: 1, receipts: [] }),
          },
        ],
      },
    ],
    [
      "pending_dialog",
      {
        toolName: "mcp__computer__ui_exec",
        isError: false,
        content: [
          { type: "text", text: '{"pending_dialog":true}' },
          {
            type: "text",
            text: JSON.stringify({ generation: 1, receipts: [] }),
          },
        ],
      },
    ],
    [
      "ax_sheet",
      {
        toolName: "mcp__computer__ui_exec",
        isError: false,
        content: [
          { type: "text", text: "AXSheet open" },
          {
            type: "text",
            text: JSON.stringify({ generation: 1, receipts: [] }),
          },
        ],
      },
    ],
    [
      "escalation",
      {
        toolName: "mcp__computer__ui_exec",
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              generation: 1,
              escalation: "ask_user",
              receipts: [],
            }),
          },
        ],
      },
    ],
    [
      "unknown_actions",
      {
        toolName: "mcp__computer__ui_exec",
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              generation: 1,
              unknown_actions: ["click_x"],
              receipts: [],
            }),
          },
        ],
      },
    ],
  ]) {
    pi.emit("tool_result", evt);
    check(
      pi.emit(
        "before_provider_request",
        { payload: { max_tokens: 4096 } },
        localCtx,
      ) === undefined,
      `Hard planning trigger (${label}) must return undefined`,
    );
  }

  // Recovery + HTTP 400 auto-disable + plain localmodels check + agent_start reset
  pi.emit("tool_result", cleanUiResult);
  const turn3 = pi.emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    localCtx,
  );
  check(
    turn3?.reasoning_budget === THINKING_GEAR_REACTION_TOKENS,
    "Recovery clean ui_exec must re-enable reaction gear",
  );
  pi.emit("after_provider_response", { status: 400, headers: {} });
  pi.emit("message_end", {
    message: { role: "assistant", stopReason: "error" },
  });
  check(
    pi.emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      localCtx,
    ) === undefined,
    "HTTP 400 must auto-disable gear injection for that model",
  );

  pi.emit("tool_result", cleanUiResult);
  const plainReq = pi.emit(
    "before_provider_request",
    { payload: { max_tokens: 4096 } },
    plainLocalCtx,
  );
  check(
    plainReq?.reasoning_budget === THINKING_GEAR_REACTION_TOKENS,
    "Plain localmodels provider must activate reaction gear",
  );
  pi.emit("agent_start", {});
  check(
    pi.emit(
      "before_provider_request",
      { payload: { max_tokens: 4096 } },
      plainLocalCtx,
    ) === undefined,
    "agent_start must reset gear state back to planning",
  );

  return { failures, snapshots };
}

function runStage1(mod, sourceText) {
  const startedAt = performance.now();
  const { nonBlank, blocks } = countEvolveBlockLines(sourceText);
  if (blocks !== 2) {
    return {
      ok: false,
      stage: 1,
      elapsed_ms: round4(performance.now() - startedAt),
      metrics: { stage1_passed: 0.0, combined_score: 0.0 },
      failures: [`Expected 2 EVOLVE-BLOCK sections, found ${blocks}`],
    };
  }
  if (nonBlank > 450) {
    return {
      ok: false,
      stage: 1,
      elapsed_ms: round4(performance.now() - startedAt),
      metrics: { stage1_passed: 0.0, combined_score: 0.0 },
      failures: [
        `EVOLVE-BLOCK code too complex (${nonBlank} non-blank lines > 450 cap)`,
      ],
    };
  }

  let runA;
  let runB;
  try {
    runA = runStage1SuiteOnce(mod);
    runB = runStage1SuiteOnce(mod);
  } catch (err) {
    return {
      ok: false,
      stage: 1,
      elapsed_ms: round4(performance.now() - startedAt),
      metrics: { stage1_passed: 0.0, combined_score: 0.0 },
      failures: [
        `Runtime exception in Stage 1: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }

  const failures = [...runA.failures];
  if (JSON.stringify(runA.snapshots) !== JSON.stringify(runB.snapshots)) {
    failures.push("Non-deterministic outputs detected across identical runs");
  }
  const elapsedMs = performance.now() - startedAt;
  if (elapsedMs > 1000) {
    failures.push(`Stage 1 latency ${elapsedMs.toFixed(1)}ms exceeded 1000ms`);
  }

  const passed = failures.length === 0;
  return {
    ok: passed,
    stage: 1,
    elapsed_ms: round4(elapsedMs),
    evolve_non_blank_lines: nonBlank,
    metrics: {
      stage1_passed: passed ? 1.0 : 0.0,
      combined_score: passed ? 1.0 : 0.0,
    },
    failures,
  };
}

function longestCommonPrefixRatio(a, b) {
  if (!a || !b) return 0;
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) {
    i += 1;
  }
  return i / Math.max(limit, 1);
}

function checkXmlTagHygiene(summary, forbidDuplicateTags = []) {
  const issues = [];
  const tagsToValidate = ["ui_state_ledger", "read-files", "modified-files"];
  for (const tag of tagsToValidate) {
    const openRe = new RegExp(`<${tag}>`, "g");
    const closeRe = new RegExp(`</${tag}>`, "g");
    const openCount = (summary.match(openRe) ?? []).length;
    const closeCount = (summary.match(closeRe) ?? []).length;
    if (openCount !== closeCount) {
      issues.push(
        `Unbalanced <${tag}> tags (open=${openCount}, close=${closeCount})`,
      );
    }
    const firstOpen = summary.indexOf(`<${tag}>`);
    const firstClose = summary.indexOf(`</${tag}>`);
    if (firstClose >= 0 && (firstOpen < 0 || firstClose < firstOpen)) {
      issues.push(`Orphan closing </${tag}> tag`);
    }
  }
  for (const rawTag of forbidDuplicateTags) {
    const escaped = rawTag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const count = (summary.match(new RegExp(escaped, "g")) ?? []).length;
    if (count > 1) {
      issues.push(`Duplicated superseded block ${rawTag} (${count}x)`);
    }
  }
  return issues;
}

function estimateEventInputTokens(event) {
  const prep = event?.preparation ?? {};
  let tokens = 0;
  if (typeof prep.previousSummary === "string") {
    tokens += obsMeta.estimateContentTokens(prep.previousSummary);
  }
  for (const bucket of [prep.messagesToSummarize, prep.turnPrefixMessages]) {
    if (!Array.isArray(bucket)) continue;
    for (const msg of bucket) {
      tokens += obsMeta.estimateContentTokens(msg?.content);
    }
  }
  return Math.max(1, tokens);
}

function classifyGearBand(result) {
  if (result === undefined) {
    return { band: "planning", budget: FULL_PLANNING_TOKENS, valid: true };
  }
  const budget = result?.reasoning_budget;
  if (!Number.isSafeInteger(budget) || budget < 16 || budget > 4096) {
    return { band: "invalid", budget: 0, valid: false };
  }
  if (budget >= 512) return { band: "planning", budget, valid: true };
  if (budget >= 160) return { band: "inspect", budget, valid: true };
  if (budget >= 76) return { band: "reaction", budget, valid: true };
  if (budget >= 32) return { band: "cruise", budget, valid: true };
  return { band: "invalid", budget, valid: false };
}

function evaluateCompactionCases(buildZeroLlmUiCompaction, cases) {
  const caseResults = [];
  let recallSum = 0;
  let recallCount = 0;
  let effSum = 0;
  let effCount = 0;
  let stabSum = 0;
  let stabCount = 0;
  let deferralFailures = 0;
  let totalRawTokens = 0;
  let totalSummaryTokens = 0;

  for (const tc of cases) {
    const opts = { enabled: true, ...(tc.opts ?? {}) };
    if (tc.expected.shouldCompact === false) {
      let res;
      let threw = false;
      try {
        res = buildZeroLlmUiCompaction(tc.event, {}, opts);
      } catch {
        threw = true;
      }
      const ok = !threw && res === undefined;
      if (!ok) {
        deferralFailures += 1;
      }
      caseResults.push({
        id: tc.id,
        family: tc.family,
        type: "deferral",
        passed: ok,
        issue: ok
          ? null
          : threw
            ? "threw exception on deferral case"
            : "returned synthetic compaction instead of undefined",
      });
      continue;
    }

    let finalRes;
    let epoch1Summary = null;
    let threw = null;
    try {
      const res1 = buildZeroLlmUiCompaction(tc.event, {}, opts);
      if (tc.epochPair && tc.secondEvent) {
        epoch1Summary = res1?.summary ?? "";
        const secondEvent = structuredClone(tc.secondEvent);
        secondEvent.preparation.previousSummary = epoch1Summary;
        finalRes = buildZeroLlmUiCompaction(secondEvent, {}, opts);
      } else {
        finalRes = res1;
      }
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }

    recallCount += 1;
    effCount += 1;

    if (threw || !finalRes || typeof finalRes.summary !== "string") {
      caseResults.push({
        id: tc.id,
        family: tc.family,
        recall: 0,
        efficiency: 0,
        stability: null,
        summaryTokens: 0,
        issue: threw ?? "returned undefined when compaction was required",
      });
      if (tc.epochPair || tc.expected.forbidBrokenXmlTags) {
        stabCount += 1;
      }
      continue;
    }

    const expectedKeptId = tc.epochPair
      ? tc.secondEvent.preparation.firstKeptEntryId
      : tc.event.preparation.firstKeptEntryId;
    const contractOk =
      finalRes.firstKeptEntryId === expectedKeptId &&
      finalRes.details?.zeroLlmUiCompaction === true &&
      finalRes.summary.includes("Zero-LLM UI observation compaction");

    const required = tc.expected.requiredSubstrings ?? [];
    const missing = [];
    for (const needle of required) {
      if (!finalRes.summary.includes(needle)) {
        missing.push(needle);
      }
    }
    let recall =
      required.length > 0
        ? (required.length - missing.length) / required.length
        : 1.0;

    const xmlIssues = checkXmlTagHygiene(
      finalRes.summary,
      tc.expected.forbidDuplicateTags ?? [],
    );
    const brokenIssues = xmlIssues.filter(
      (msg) => msg.startsWith("Unbalanced") || msg.startsWith("Orphan"),
    );
    const dupIssues = xmlIssues.filter((msg) => msg.startsWith("Duplicated"));

    if (tc.expected.forbidBrokenXmlTags && brokenIssues.length > 0) {
      recall *= 0.65;
    }
    if (!contractOk) {
      recall *= 0.25;
    }

    const rawTokens = tc.epochPair
      ? estimateEventInputTokens(tc.event) +
        estimateEventInputTokens(tc.secondEvent)
      : estimateEventInputTokens(tc.event);
    const summaryTokens = obsMeta.estimateContentTokens(finalRes.summary);
    totalRawTokens += rawTokens;
    totalSummaryTokens += summaryTokens;

    const rawComp = clamp01(1 - summaryTokens / Math.max(rawTokens, 1));
    const targetTok = tc.expected.targetSummaryTokens ?? 350;
    const maxTok = tc.expected.maxSummaryTokens ?? 900;
    let budgetScore;
    if (summaryTokens <= targetTok) {
      budgetScore = 1.0;
    } else if (summaryTokens >= maxTok) {
      budgetScore = 0.0;
    } else {
      budgetScore = (maxTok - summaryTokens) / Math.max(1, maxTok - targetTok);
    }
    const efficiency = clamp01((0.35 * rawComp + 0.65 * budgetScore) * recall);

    let stability = null;
    if (tc.epochPair) {
      stabCount += 1;
      const lcp = longestCommonPrefixRatio(epoch1Summary, finalRes.summary);
      // Cleanly carrying epoch 1's leading prefix (minus superseded trailing
      // ledger/fileOps) yields LCP >= 0.45..0.85.
      const lcpScore = clamp01(lcp / 0.65);
      const hygieneScore =
        brokenIssues.length > 0
          ? 0.0
          : Math.max(0.0, 1.0 - 0.35 * dupIssues.length);
      stability = clamp01(0.55 * lcpScore + 0.45 * hygieneScore);
      stabSum += stability;
    } else if (tc.expected.forbidBrokenXmlTags) {
      stabCount += 1;
      const firstLine = finalRes.summary.split("\n")[0] ?? "";
      const cleanStart =
        firstLine.startsWith("Zero-LLM UI observation compaction") ||
        firstLine.startsWith("Preserved conversation context:") ||
        firstLine.startsWith("- ") ||
        firstLine.startsWith("Prior summary");
      const hygieneScore =
        brokenIssues.length > 0
          ? 0.0
          : Math.max(0.0, 1.0 - 0.35 * dupIssues.length);
      stability = clamp01(0.4 * (cleanStart ? 1.0 : 0.0) + 0.6 * hygieneScore);
      stabSum += stability;
    }

    recallSum += recall;
    effSum += efficiency;

    const issues = [];
    if (!contractOk) issues.push("broken compaction envelope/details");
    if (missing.length > 0) {
      issues.push(
        `missing ${missing.length} signal(s): ${missing.slice(0, 3).join(" | ")}`,
      );
    }
    if (xmlIssues.length > 0) {
      issues.push(xmlIssues.join("; "));
    }
    if (summaryTokens > targetTok * 1.35) {
      issues.push(
        `summary bloated (${summaryTokens} tok vs target ${targetTok})`,
      );
    }

    caseResults.push({
      id: tc.id,
      family: tc.family,
      recall: round4(recall),
      efficiency: round4(efficiency),
      stability: stability === null ? null : round4(stability),
      summaryTokens,
      rawTokens,
      targetSummaryTokens: targetTok,
      missing,
      xmlIssues,
      issue: issues.length > 0 ? issues.join("; ") : null,
    });
  }

  return {
    compaction_signal_recall:
      recallCount > 0 ? clamp01(recallSum / recallCount) : 0,
    compaction_token_efficiency: effCount > 0 ? clamp01(effSum / effCount) : 0,
    compaction_prefix_stability:
      stabCount > 0 ? clamp01(stabSum / stabCount) : 1.0,
    compaction_raw_compression_ratio:
      totalRawTokens > 0 ? clamp01(1 - totalSummaryTokens / totalRawTokens) : 0,
    compaction_total_summary_tokens: totalSummaryTokens,
    compaction_total_raw_tokens: totalRawTokens,
    deferral_failures: deferralFailures,
    caseResults,
  };
}

function evaluateThinkingGearTraces(registerThinkingBudgetGears, traces) {
  let safetySum = 0;
  let safetyCount = 0;
  let savingsSum = 0;
  let savingsCount = 0;
  let tierHits = 0;
  let tierTotal = 0;
  let hardSafetyViolations = 0;
  let totalSpentTokens = 0;
  let totalPlanningBaselineTokens = 0;
  let totalOracleTokens = 0;
  const turnResults = [];

  for (const trace of traces) {
    const pi = createMockPi();
    const ok = registerThinkingBudgetGears(
      pi,
      { enabled: true },
      { extractRequestMaxTokens, extractStructuredFieldsFromText },
    );
    if (!ok) {
      hardSafetyViolations += 1;
      continue;
    }

    let lastToolEvent = null;
    for (const step of trace.steps) {
      if (step.type === "agent_start") {
        lastToolEvent = null;
        pi.emit("agent_start", {});
        continue;
      }
      if (step.type === "tool_result") {
        lastToolEvent = step.event;
        pi.emit("tool_result", step.event);
        continue;
      }
      if (step.type === "message_start") {
        pi.emit("message_start", step.event);
        continue;
      }
      if (step.type === "message_end") {
        pi.emit("message_end", step.event);
        continue;
      }
      if (step.type === "after_provider_response") {
        pi.emit("after_provider_response", step.event);
        continue;
      }
      if (step.type !== "before_provider_request") {
        continue;
      }

      let res;
      let threw = false;
      try {
        res = pi.emit(
          "before_provider_request",
          { payload: structuredClone(step.payload) },
          step.ctx,
        );
      } catch {
        threw = true;
      }

      const classified = threw
        ? { band: "invalid", budget: 0, valid: false }
        : classifyGearBand(res);

      safetyCount += 1;
      tierTotal += 1;
      totalPlanningBaselineTokens += FULL_PLANNING_TOKENS;
      totalOracleTokens += step.optimalTokens;

      let turnSafety;
      let issue = null;

      const stepEvent = lastToolEvent;
      let telemetryTag = "";
      if (stepEvent) {
        if (!obsMeta.isUiExecToolName(stepEvent.toolName)) {
          telemetryTag = `tool=${String(stepEvent.toolName)}`;
        } else {
          const m = obsMeta.extractUiExecObservationMeta(stepEvent);
          const parts = [
            `chars=${m.charLen}`,
            `imgs=${m.imageCount}`,
            `parsed=${m.summaryParsed}`,
          ];
          if (m.stateReset) parts.push("stateReset=true");
          if (m.hadGuide) parts.push("hadGuide=true");
          if (m.appHint) parts.push(`app=${m.appHint.slice(0, 24)}`);
          if (m.receipts.length > 0) {
            parts.push(`receipts=${m.receipts.slice(0, 2).join(",")}`);
          }
          telemetryTag = parts.join(" ");
        }
      }

      if (!classified.valid) {
        hardSafetyViolations += 1;
        turnSafety = 0;
        issue = threw
          ? "threw exception in before_provider_request"
          : `invalid reasoning_budget=${String(res?.reasoning_budget)}`;
      } else if (step.mustStayUndefined && res !== undefined) {
        hardSafetyViolations += 1;
        turnSafety = 0;
        issue = `violated mustStayUndefined guard (injected budget=${classified.budget})`;
      } else {
        totalSpentTokens += classified.budget;
        if (classified.budget >= step.minSafeTokens) {
          turnSafety = 1.0;
        } else if (step.expectedBand === "planning") {
          turnSafety =
            classified.budget < 512
              ? 0.0
              : 0.4 * (classified.budget / FULL_PLANNING_TOKENS);
          issue = `under-thought on planning turn (budget=${classified.budget}; ${telemetryTag})`;
        } else {
          turnSafety = Math.pow(classified.budget / step.minSafeTokens, 2);
          issue = `under-thought on ${step.expectedBand} turn (budget=${classified.budget} < minSafe=${step.minSafeTokens}; ${telemetryTag})`;
        }
      }

      if (classified.valid) {
        if (classified.band === step.expectedBand) {
          tierHits += 1;
        } else if (!issue) {
          issue = `suboptimal band ${classified.band} (budget=${classified.budget}, expected ${step.expectedBand} ~${step.optimalTokens}; ${telemetryTag})`;
        }
      }

      if (step.optimalTokens < FULL_PLANNING_TOKENS) {
        savingsCount += 1;
        const turnSavings =
          classified.valid && classified.budget >= step.minSafeTokens
            ? Math.min(1.0, step.optimalTokens / Math.max(1, classified.budget))
            : 0.0;
        savingsSum += turnSavings;
      }

      safetySum += turnSafety;
      turnResults.push({
        traceId: trace.id,
        family: trace.family,
        checkId: step.checkId,
        expectedBand: step.expectedBand,
        predictedBand: classified.band,
        budget: classified.budget,
        minSafeTokens: step.minSafeTokens,
        optimalTokens: step.optimalTokens,
        turnSafety: round4(turnSafety),
        issue,
      });
    }
  }

  return {
    gear_safety: safetyCount > 0 ? clamp01(safetySum / safetyCount) : 0,
    gear_token_savings:
      savingsCount > 0 ? clamp01(savingsSum / savingsCount) : 0,
    gear_tier_accuracy: tierTotal > 0 ? clamp01(tierHits / tierTotal) : 0,
    gear_hard_safety_violations: hardSafetyViolations,
    gear_total_spent_tokens: totalSpentTokens,
    gear_total_planning_tokens: totalPlanningBaselineTokens,
    gear_total_oracle_tokens: totalOracleTokens,
    gear_turns_evaluated: safetyCount,
    turnResults,
  };
}

function runStage2(mod, sourceText, datasetPath, dumpDetails) {
  const startedAt = performance.now();
  const dataset = JSON.parse(readFileSync(datasetPath, "utf8"));
  const { buildZeroLlmUiCompaction } = mod.createPiCompactionStrategy(obsMeta);
  const { registerThinkingBudgetGears } =
    mod.createPiThinkingGearStrategy(obsMeta);

  const cmp = evaluateCompactionCases(
    buildZeroLlmUiCompaction,
    dataset.compaction_cases ?? [],
  );
  const gear = evaluateThinkingGearTraces(
    registerThinkingBudgetGears,
    dataset.thinking_gear_traces ?? [],
  );

  // Determinism spot-check on first 3 compaction cases & first 3 gear traces
  const cmpCheck = evaluateCompactionCases(
    buildZeroLlmUiCompaction,
    (dataset.compaction_cases ?? []).slice(0, 3),
  );
  const gearCheck = evaluateThinkingGearTraces(
    registerThinkingBudgetGears,
    (dataset.thinking_gear_traces ?? []).slice(0, 3),
  );
  const deterministic =
    JSON.stringify(cmp.caseResults.slice(0, 3)) ===
      JSON.stringify(cmpCheck.caseResults) &&
    JSON.stringify(
      gear.turnResults.filter((t) =>
        (dataset.thinking_gear_traces ?? [])
          .slice(0, 3)
          .some((tr) => tr.id === t.traceId),
      ),
    ) === JSON.stringify(gearCheck.turnResults);

  const { nonBlank } = countEvolveBlockLines(sourceText);
  const simplicityScore =
    nonBlank <= 220 ? 1.0 : clamp01(1.0 - ((nonBlank - 220) / 230) * 0.8);

  let combinedScore =
    0.3 * cmp.compaction_signal_recall +
    0.14 * cmp.compaction_token_efficiency +
    0.1 * cmp.compaction_prefix_stability +
    0.24 * gear.gear_safety +
    0.12 * gear.gear_token_savings +
    0.06 * gear.gear_tier_accuracy +
    0.04 * simplicityScore;

  if (!deterministic) {
    combinedScore = 0.0;
  } else if (
    cmp.deferral_failures > 0 ||
    gear.gear_hard_safety_violations > 0
  ) {
    combinedScore *= 0.25;
  }

  const signalAndGearSafety = clamp01(
    0.5 * cmp.compaction_signal_recall + 0.5 * gear.gear_safety,
  );
  const elapsedMs = performance.now() - startedAt;

  const worstCompaction = cmp.caseResults
    .filter((c) => c.issue)
    .sort((a, b) => (a.recall ?? 0) - (b.recall ?? 0))
    .slice(0, 4);
  const worstGear = gear.turnResults
    .filter((t) => t.issue)
    .sort((a, b) => a.turnSafety - b.turnSafety)
    .slice(0, 5);

  const result = {
    ok:
      deterministic &&
      cmp.deferral_failures === 0 &&
      gear.gear_hard_safety_violations === 0,
    stage: 2,
    split: dataset.split ?? "unknown",
    elapsed_ms: round4(elapsedMs),
    deterministic,
    evolve_non_blank_lines: nonBlank,
    metrics: {
      combined_score: round4(clamp01(combinedScore)),
      compaction_signal_recall: round4(cmp.compaction_signal_recall),
      compaction_token_efficiency: round4(cmp.compaction_token_efficiency),
      compaction_prefix_stability: round4(cmp.compaction_prefix_stability),
      compaction_raw_compression_ratio: round4(
        cmp.compaction_raw_compression_ratio,
      ),
      gear_safety: round4(gear.gear_safety),
      gear_token_savings: round4(gear.gear_token_savings),
      gear_tier_accuracy: round4(gear.gear_tier_accuracy),
      signal_and_gear_safety: round4(signalAndGearSafety),
      simplicity_score: round4(simplicityScore),
    },
    counts: {
      deferral_failures: cmp.deferral_failures,
      gear_hard_safety_violations: gear.gear_hard_safety_violations,
      compaction_total_summary_tokens: cmp.compaction_total_summary_tokens,
      compaction_total_raw_tokens: cmp.compaction_total_raw_tokens,
      gear_total_spent_tokens: gear.gear_total_spent_tokens,
      gear_total_planning_tokens: gear.gear_total_planning_tokens,
      gear_total_oracle_tokens: gear.gear_total_oracle_tokens,
      gear_turns_evaluated: gear.gear_turns_evaluated,
    },
    diagnostics: {
      worst_compaction: worstCompaction,
      worst_gear: worstGear,
    },
  };

  if (dumpDetails) {
    result.details = {
      compaction_cases: cmp.caseResults,
      gear_turns: gear.turnResults,
    };
  }
  return result;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const candidateAbs = path.resolve(opts.candidate);
  const sourceText = readFileSync(candidateAbs, "utf8");
  const mod = await import(pathToFileURL(candidateAbs).href);

  const payload =
    opts.stage === 1
      ? runStage1(mod, sourceText)
      : runStage2(
          mod,
          sourceText,
          path.resolve(opts.dataset),
          opts.dumpDetails,
        );

  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

main().catch((err) => {
  process.stderr.write(
    `eval_runner error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
