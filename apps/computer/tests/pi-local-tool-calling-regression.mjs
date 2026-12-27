import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  KV_CACHE_STATUS_KEY,
  OMLX_CACHE_STORE_HEADER,
  OMLX_CACHE_STORE_OFF,
  createObservingCompactionFetch,
  isOMLXModel,
  loadManagedMcpConfig,
  managedServerExposure,
  registerCompactionGuard,
  registerKvCacheTelemetry,
  registerOMLXPrefixWarmupHooks,
  repairAndValidateToolCallInput,
  sortActiveToolNames,
} from "../tools/pi-mcp.mjs";
import registerOMLXCacheStoreOffExtension from "../local-daemon/internal/provider/native/pi_omlx_cache_off.mjs";

export const PI_MAX_INVALID_TOOL_CALL_RETRIES = 2;

const PI_ANGLE_LIMIT = 64;
const PI_TOOL_BLOCK_LIMIT = 16 * 1024;
const PI_TOOL_BLOCK_PAIRS = [
  { open: "<tool_call>", close: "</tool_call>" },
  { open: "<tool_response>", close: "</tool_response>" },
];
const PI_CALL_PREFIXES = ["call:", "response:"];
const PI_ALT_QUOTE = '<|"|>';

function isNameChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    ch === "_" ||
    ch === "-"
  );
}

function advanceNameRun(str, from) {
  let idx = from;
  while (idx < str.length && isNameChar(str[idx])) {
    idx += 1;
  }
  return idx;
}

function matchToolBlock(slice, final) {
  for (const pair of PI_TOOL_BLOCK_PAIRS) {
    if (slice.length < pair.open.length) {
      if (!final && pair.open.startsWith(slice)) {
        return { outcome: "hold", size: 0 };
      }
      continue;
    }
    if (!slice.startsWith(pair.open)) {
      continue;
    }
    const searchLimit = Math.min(slice.length, PI_TOOL_BLOCK_LIMIT);
    const body = slice.slice(pair.open.length, searchLimit);
    const rel = body.indexOf(pair.close);
    if (rel >= 0) {
      const end = pair.open.length + rel + pair.close.length;
      if (end <= PI_TOOL_BLOCK_LIMIT) {
        return { outcome: "remove", size: end };
      }
      return { outcome: "literal", size: 0 };
    }
    if (!final && slice.length < PI_TOOL_BLOCK_LIMIT) {
      return { outcome: "hold", size: 0 };
    }
    return { outcome: "literal", size: 0 };
  }
  return { outcome: "literal", size: 0 };
}

function matchAngleToken(slice, final) {
  let end = 1;
  while (
    end < slice.length &&
    end < PI_ANGLE_LIMIT &&
    (isNameChar(slice[end]) || slice[end] === "|")
  ) {
    end += 1;
  }
  if (end === slice.length) {
    if (!final && slice.length < PI_ANGLE_LIMIT) {
      return { outcome: "hold", size: 0 };
    }
    return { outcome: "literal", size: 0 };
  }
  if (end === PI_ANGLE_LIMIT || slice[end] !== ">") {
    return { outcome: "literal", size: 0 };
  }
  const body = slice.slice(1, end);
  const core = body.replace(/^\|+|\|+$/gu, "");
  if (!core || core.includes("|")) {
    return { outcome: "literal", size: 0 };
  }
  const opened = body[0] === "|";
  if (!opened && body[body.length - 1] !== "|") {
    return { outcome: "literal", size: 0 };
  }
  let size = end + 1;
  if (opened) {
    size = advanceNameRun(slice, size);
    if (size === slice.length && !final) {
      return { outcome: "hold", size: 0 };
    }
  }
  return { outcome: "remove", size };
}

function matchBalancedObject(slice, openIndex) {
  let depth = 0;
  let quoted = false;
  let alternate = false;
  let i = openIndex;
  while (i < slice.length) {
    if (slice.startsWith(PI_ALT_QUOTE, i)) {
      if (!quoted) alternate = !alternate;
      i += PI_ALT_QUOTE.length;
      continue;
    }
    const ch = slice[i];
    if (quoted) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') quoted = false;
    } else if (alternate) {
      if (ch === "|") alternate = false;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return -1;
}

function matchCallBlock(slice, final) {
  let prefix = "";
  for (const candidate of PI_CALL_PREFIXES) {
    if (slice.startsWith(candidate)) {
      prefix = candidate;
      break;
    }
    if (
      !final &&
      slice.length < candidate.length &&
      candidate.startsWith(slice)
    ) {
      return { outcome: "hold", size: 0 };
    }
  }
  if (!prefix) {
    return { outcome: "literal", size: 0 };
  }
  const open = advanceNameRun(slice, prefix.length);
  if (open === slice.length) {
    return final
      ? { outcome: "literal", size: 0 }
      : { outcome: "hold", size: 0 };
  }
  if (open === prefix.length || slice[open] !== "{") {
    return { outcome: "literal", size: 0 };
  }
  const size = matchBalancedObject(slice, open);
  if (size > 0) {
    return { outcome: "remove", size };
  }
  return final ? { outcome: "literal", size: 0 } : { outcome: "hold", size: 0 };
}

/**
 * Chunk-invariant streaming markup filter mirroring the Go Pi daemon's
 * pi_markup.go state machine for leaked Qwen <tool_call>/<tool_response> tags,
 * <|...|> control markers, and call:/response: payloads.
 */
export class PiStreamingMarkupFilter {
  #held = "";

  push(chunk) {
    return this.#scan(chunk, false);
  }

  flush() {
    return this.#scan("", true);
  }

  #scan(chunk, final) {
    const buf = this.#held + chunk;
    this.#held = "";
    let out = "";
    let i = 0;
    while (i < buf.length) {
      const slice = buf.slice(i);
      const ch = buf[i];
      let match = { outcome: "literal", size: 0 };
      if (ch === "<") {
        match = matchToolBlock(slice, final);
        if (match.outcome === "literal") {
          match = matchAngleToken(slice, final);
        }
      } else if (ch === "c" || ch === "r") {
        match = matchCallBlock(slice, final);
      }

      if (match.outcome === "remove") {
        i += match.size;
      } else if (match.outcome === "hold") {
        this.#held = slice;
        return out;
      } else {
        out += ch;
        i += 1;
      }
    }
    return out;
  }
}

export function filterPiStreamChunks(chunks) {
  const filter = new PiStreamingMarkupFilter();
  let output = "";
  for (const chunk of chunks) {
    output += filter.push(chunk);
  }
  output += filter.flush();
  return output;
}

const DEFAULT_TEST_TOOLS = [
  {
    name: "read",
    parameters: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string" },
        offset: { type: "integer" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "write",
    parameters: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
    },
  },
  {
    name: "bash",
    parameters: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string" },
        timeout_ms: { type: "integer" },
      },
    },
  },
  {
    name: "tool_search",
    parameters: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        max_results: { type: "integer" },
      },
    },
  },
  {
    name: "mcp__tracker__query",
    parameters: {
      type: "object",
      required: ["filter"],
      properties: {
        filter: {
          type: "object",
          properties: {
            owner: { type: "string" },
            labels: { type: "array", items: { type: "string" } },
            active: { type: "boolean" },
            limit: { type: "integer" },
          },
        },
        cursor: { type: ["string", "null"] },
        parent_id: { type: ["integer", "null"] },
      },
    },
  },
  {
    name: "mcp__tracker__batch_update",
    parameters: {
      type: "object",
      required: ["items"],
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "integer" },
              enabled: { type: "boolean" },
            },
          },
        },
        dry_run: { type: "boolean" },
        recursive: { type: "boolean" },
      },
    },
  },
  {
    name: "mcp__omlx__tune",
    parameters: {
      type: "object",
      required: ["mode"],
      properties: {
        mode: { type: "string", enum: ["fast", "think"] },
        temperature: { type: "number" },
        top_p: { type: "number" },
        count: { type: "integer" },
        delta: { type: "integer" },
        options: {
          anyOf: [
            {
              type: "object",
              properties: {
                max_tokens: { type: "integer" },
                retries: { type: "integer" },
              },
            },
            { type: "null" },
          ],
        },
      },
    },
  },
  {
    name: "mcp__docs__search",
    parameters: {
      type: "object",
      required: ["workspace_id", "query"],
      properties: {
        workspace_id: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "mcp__github__pr_view",
    parameters: {
      type: "object",
      required: ["number"],
      properties: {
        number: { type: "integer" },
        include_checks: { type: "boolean" },
      },
    },
  },
];

function createMockPiHost(tools = DEFAULT_TEST_TOOLS, activeToolNames) {
  const initialActive = activeToolNames ?? tools.map((tool) => tool.name);
  let active = sortActiveToolNames(initialActive);
  return {
    getAllTools() {
      return tools;
    },
    getActiveTools() {
      return [...active];
    },
    setActiveTools(next) {
      active = sortActiveToolNames(next);
    },
  };
}

function isInvalidToolCallSignal(step) {
  if (!step || typeof step !== "object") return false;
  if (step.toolName === "invalid_tool_call") return true;
  if (step.stopReason === "error") {
    const code = String(step.errorCode ?? "").toLowerCase();
    const msg = String(step.errorMessage ?? "").toLowerCase();
    return (
      code.includes("invalid_tool_call") || msg.includes("invalid_tool_call")
    );
  }
  return false;
}

/**
 * Executes a deterministic multi-turn Pi tool-calling trace enforcing the real
 * repairAndValidateToolCallInput hook and the bounded invalid_tool_call retry
 * limit (max 2 retries matching apps/computer/local-daemon/internal/provider/native/pi_finish.go).
 */
export function runMultiTurnToolTrace(
  steps,
  {
    pi = createMockPiHost(),
    maxInvalidRetries = PI_MAX_INVALID_TOOL_CALL_RETRIES,
  } = {},
) {
  const executed = [];
  const blocked = [];
  let invalidRetries = 0;
  let modelCalls = 0;
  let visibleText = "";
  let status = "completed";
  let failureCode = "";

  for (const step of steps) {
    modelCalls += 1;
    if (Array.isArray(step.textChunks) && step.textChunks.length > 0) {
      visibleText += filterPiStreamChunks(step.textChunks);
    }

    if (step.stopReason === "error" && isInvalidToolCallSignal(step)) {
      blocked.push({
        toolName: "invalid_tool_call",
        reason: step.errorMessage ?? "invalid_tool_call",
      });
      if (invalidRetries < maxInvalidRetries) {
        invalidRetries += 1;
        continue;
      }
      status = "failed";
      failureCode = "invalid_tool_call";
      break;
    }

    if (!step.toolName) {
      continue;
    }

    const event = {
      toolName: step.toolName,
      input:
        step.input && typeof step.input === "object"
          ? structuredClone(step.input)
          : step.input,
    };
    const decision = repairAndValidateToolCallInput(event, pi);
    if (decision?.block) {
      blocked.push({ toolName: step.toolName, reason: decision.reason });
      if (step.toolName === "invalid_tool_call") {
        if (invalidRetries < maxInvalidRetries) {
          invalidRetries += 1;
          continue;
        }
        status = "failed";
        failureCode = "invalid_tool_call";
        break;
      }
      continue;
    }

    if (step.toolName === "tool_search" && Array.isArray(step.activateTools)) {
      pi.setActiveTools([...pi.getActiveTools(), ...step.activateTools]);
    }
    executed.push({
      toolName: event.toolName,
      input: event.input,
      activeToolsAfter: pi.getActiveTools(),
    });
  }

  return {
    status,
    failureCode,
    modelCalls,
    invalidRetries,
    executed,
    blocked,
    visibleText,
  };
}

export const TOOL_CALLING_REGRESSION_CASES = [
  {
    id: "tc-01-stringified-nested-object",
    category: "stringified_json",
    title: "Unpack stringified nested JSON object and coerce nested scalars",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__tracker__query",
          input: {
            filter:
              '{"owner":"alice","labels":["p0","mac24gb"],"active":"true","limit":"15"}',
          },
        },
        { textChunks: ["Found 15 active issues for alice."] },
      ]);
      assert.equal(trace.status, "completed");
      assert.equal(trace.blocked.length, 0);
      assert.equal(trace.executed.length, 1);
      assert.deepEqual(trace.executed[0].input.filter, {
        owner: "alice",
        labels: ["p0", "mac24gb"],
        active: true,
        limit: 15,
      });
      assert.equal(trace.visibleText, "Found 15 active issues for alice.");
    },
  },
  {
    id: "tc-02-stringified-array-of-objects",
    category: "stringified_json",
    title: "Unpack stringified array of objects with nested scalar alignment",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__tracker__batch_update",
          input: {
            items:
              '[{"id":"42","enabled":"false"},{"id":"99","enabled":"true"}]',
            dry_run: "true",
          },
        },
      ]);
      assert.equal(trace.status, "completed");
      assert.equal(trace.blocked.length, 0);
      assert.deepEqual(trace.executed[0].input, {
        items: [
          { id: 42, enabled: false },
          { id: 99, enabled: true },
        ],
        dry_run: true,
      });
    },
  },
  {
    id: "tc-03-stringified-anyof-nullable-object",
    category: "stringified_json",
    title:
      "Repair anyOf object/null across two turns (stringified JSON then null)",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__omlx__tune",
          input: {
            mode: "fast",
            options: '{"max_tokens":"2048","retries":"1"}',
          },
        },
        {
          toolName: "mcp__omlx__tune",
          input: {
            mode: "think",
            options: "null",
          },
        },
      ]);
      assert.equal(trace.status, "completed");
      assert.equal(trace.executed.length, 2);
      assert.deepEqual(trace.executed[0].input.options, {
        max_tokens: 2048,
        retries: 1,
      });
      assert.equal(trace.executed[1].input.options, null);
    },
  },
  {
    id: "tc-04-preserve-string-typed-json-payload",
    category: "stringified_json",
    title: "Never mutate JSON text when schema explicitly expects a string",
    async run() {
      const rawJsonText = '{"memory_guard":"safe","memory_guard_gb":15}';
      const trace = runMultiTurnToolTrace([
        {
          toolName: "write",
          input: {
            path: "/tmp/omlx-settings.json",
            content: rawJsonText,
          },
        },
      ]);
      assert.equal(trace.status, "completed");
      assert.equal(typeof trace.executed[0].input.content, "string");
      assert.equal(trace.executed[0].input.content, rawJsonText);
    },
  },
  {
    id: "tc-05-integer-and-negative-string-coercion",
    category: "scalar_coercion",
    title: "Coerce integer and negative string numbers while rejecting floats",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "read",
          input: { path: "README.md", offset: "0", limit: "10" },
        },
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "fast", delta: "-5", count: "3.5" },
        },
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "fast", delta: "-5", count: "3" },
        },
      ]);
      assert.equal(trace.status, "completed");
      assert.equal(trace.executed.length, 2);
      assert.equal(trace.executed[0].input.offset, 0);
      assert.equal(trace.executed[0].input.limit, 10);
      assert.equal(trace.blocked.length, 1);
      assert.match(
        trace.blocked[0].reason,
        /count: expected integer, got string/,
      );
      assert.equal(trace.executed[1].input.delta, -5);
      assert.equal(trace.executed[1].input.count, 3);
    },
  },
  {
    id: "tc-06-float-number-string-coercion",
    category: "scalar_coercion",
    title:
      "Coerce decimal strings for number fields and reject malformed numbers",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "think", temperature: "0.6", top_p: "0.95" },
        },
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "think", temperature: "NaN" },
        },
      ]);
      assert.equal(trace.executed.length, 1);
      assert.equal(trace.executed[0].input.temperature, 0.6);
      assert.equal(trace.executed[0].input.top_p, 0.95);
      assert.equal(trace.blocked.length, 1);
      assert.match(
        trace.blocked[0].reason,
        /temperature: expected number, got string/,
      );
    },
  },
  {
    id: "tc-07-boolean-case-insensitive-coercion",
    category: "scalar_coercion",
    title: "Coerce mixed-case and whitespace-padded boolean strings",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__tracker__batch_update",
          input: {
            items: [{ id: 1, enabled: " TRUE " }],
            recursive: "False",
            dry_run: "true",
          },
        },
      ]);
      assert.equal(trace.blocked.length, 0);
      assert.deepEqual(trace.executed[0].input, {
        items: [{ id: 1, enabled: true }],
        recursive: false,
        dry_run: true,
      });
    },
  },
  {
    id: "tc-08-nullable-scalar-string-coercion",
    category: "scalar_coercion",
    title: "Coerce string null only when schema disallows string",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__tracker__query",
          input: {
            filter: { owner: "bob" },
            cursor: "null",
            parent_id: "null",
          },
        },
        {
          toolName: "mcp__tracker__query",
          input: {
            filter: { owner: "bob" },
            cursor: null,
            parent_id: "128",
          },
        },
      ]);
      assert.equal(trace.blocked.length, 0);
      assert.equal(trace.executed.length, 2);
      // cursor allows ["string", "null"] -> preserves literal "null" string
      assert.equal(trace.executed[0].input.cursor, "null");
      // parent_id allows ["integer", "null"] -> coerces "null" to null
      assert.equal(trace.executed[0].input.parent_id, null);
      assert.equal(trace.executed[1].input.cursor, null);
      assert.equal(trace.executed[1].input.parent_id, 128);
    },
  },
  {
    id: "tc-09-missing-required-field-multiturn-recovery",
    category: "validation_recovery",
    title: "Report missing required fields concisely and recover on next turn",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__docs__search",
          input: { limit: "5" },
        },
        {
          toolName: "mcp__docs__search",
          input: {
            workspace_id: "ws-24gb",
            query: "prefix warmup",
            limit: "5",
          },
        },
      ]);
      assert.equal(trace.blocked.length, 1);
      assert.match(
        trace.blocked[0].reason,
        /missing required: workspace_id, query/,
      );
      assert.ok(trace.blocked[0].reason.length <= 320);
      assert.equal(trace.executed.length, 1);
      assert.deepEqual(trace.executed[0].input, {
        workspace_id: "ws-24gb",
        query: "prefix warmup",
        limit: 5,
      });
    },
  },
  {
    id: "tc-10-enum-mismatch-and-type-error-multiturn-recovery",
    category: "validation_recovery",
    title: "Report enum and type mismatches concisely and recover on next turn",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "ultra", count: "many" },
        },
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "fast", count: "4" },
        },
      ]);
      assert.equal(trace.blocked.length, 1);
      assert.match(
        trace.blocked[0].reason,
        /mode: must be one of \[fast, think\]/,
      );
      assert.match(
        trace.blocked[0].reason,
        /count: expected integer, got string/,
      );
      assert.ok(trace.blocked[0].reason.length <= 320);
      assert.equal(trace.executed.length, 1);
      assert.deepEqual(trace.executed[0].input, { mode: "fast", count: 4 });
    },
  },
  {
    id: "tc-11-malformed-json-object-string-blocks-cleanly",
    category: "validation_recovery",
    title: "Block truncated JSON string argument without throwing and recover",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "think", options: '{"retries": 2' },
        },
        {
          toolName: "mcp__omlx__tune",
          input: { mode: "think", options: '{"retries": 2}' },
        },
      ]);
      assert.equal(trace.blocked.length, 1);
      assert.match(
        trace.blocked[0].reason,
        /options: expected object\|null, got string/,
      );
      assert.equal(trace.executed.length, 1);
      assert.deepEqual(trace.executed[0].input.options, { retries: 2 });
    },
  },
  {
    id: "tc-12-hallucinated-undeclared-tool-blocked-with-active-hint",
    category: "validation_recovery",
    title: "Reject hallucinated undeclared MCP tool with active tool hint",
    async run() {
      const pi = createMockPiHost(DEFAULT_TEST_TOOLS, [
        "read",
        "bash",
        "tool_search",
      ]);
      const trace = runMultiTurnToolTrace(
        [
          {
            toolName: "mcp__github__force_merge",
            input: { pr: 354 },
          },
          {
            toolName: "tool_search",
            input: { query: "github pull request view" },
            activateTools: ["mcp__github__pr_view"],
          },
          {
            toolName: "mcp__github__pr_view",
            input: { number: "354", include_checks: "true" },
          },
        ],
        { pi },
      );
      assert.equal(trace.blocked.length, 1);
      assert.match(
        trace.blocked[0].reason,
        /Unknown tool "mcp__github__force_merge"/,
      );
      assert.match(
        trace.blocked[0].reason,
        /Active tools: read, bash, tool_search/,
      );
      assert.equal(trace.executed.length, 2);
      assert.deepEqual(trace.executed[1].input, {
        number: 354,
        include_checks: true,
      });
    },
  },
  {
    id: "tc-13-qwen-tool-call-xml-chunk-split-stripping",
    category: "markup_stripping",
    title:
      "Strip leaked Qwen <tool_call> XML identically across all chunk splits",
    async run() {
      const raw =
        'Checking repo <tool_call>{"name":"bash","arguments":{"command":"git status"}}</tool_call> Done.';
      const expected = "Checking repo  Done.";
      assert.equal(filterPiStreamChunks([raw]), expected);
      // Byte-by-byte streaming invariance.
      assert.equal(filterPiStreamChunks([...raw]), expected);
      // Every two-way split boundary across the whole payload.
      for (let split = 0; split <= raw.length; split += 1) {
        assert.equal(
          filterPiStreamChunks([raw.slice(0, split), raw.slice(split)]),
          expected,
          `chunk split mismatch at index ${split}`,
        );
      }
      // Explicit tag-boundary chunking.
      assert.equal(
        filterPiStreamChunks([
          "Checking repo <tool_",
          'call>{"name":"bash",',
          '"arguments":{"command":"git status"}}</tool',
          "_call> Done.",
        ]),
        expected,
      );
    },
  },
  {
    id: "tc-14-qwen-tool-response-and-function-syntax-stripping",
    category: "markup_stripping",
    title: "Strip Qwen function-style <tool_call> and <tool_response> leakage",
    async run() {
      const raw =
        "Start <tool_call>\n<function=read>\n<parameter=path>/tmp/a.json</parameter>\n</function>\n</tool_call>" +
        ' mid <tool_response>{"ok":true,"bytes":42}</tool_response> <|analysis|>hidden tail';
      const expected = "Start  mid   tail";
      const threeByteChunks = [];
      for (let i = 0; i < raw.length; i += 3) {
        threeByteChunks.push(raw.slice(i, i + 3));
      }
      assert.equal(filterPiStreamChunks([raw]), expected);
      assert.equal(filterPiStreamChunks(threeByteChunks), expected);
      assert.equal(filterPiStreamChunks([...raw]), expected);
    },
  },
  {
    id: "tc-15-unclosed-tool-call-bounded-literal-fallback",
    category: "markup_stripping",
    title: "Release unclosed <tool_call> and plain angle prose on flush safely",
    async run() {
      const unclosed = "Keep <tool_call>unterminated json payload";
      assert.equal(filterPiStreamChunks([unclosed]), unclosed);
      assert.equal(
        filterPiStreamChunks([
          "Keep <tool_",
          "call>unterminated ",
          "json payload",
        ]),
        unclosed,
      );
      const prose = "Use <plain> tags & call: prose safely.";
      assert.equal(filterPiStreamChunks([...prose]), prose);
    },
  },
  {
    id: "tc-16-omlx-invalid-tool-call-recovers-within-2-retries",
    category: "invalid_tool_call_retry",
    title: "Recover cleanly after oMLX invalid_tool_call within retry budget",
    async run() {
      const trace = runMultiTurnToolTrace([
        {
          stopReason: "error",
          errorCode: "invalid_tool_call",
          errorMessage: "oMLX failed to parse malformed tool call arguments",
        },
        {
          toolName: "invalid_tool_call",
          input: { raw: "{broken" },
        },
        {
          toolName: "bash",
          input: { command: "echo recovered", timeout_ms: "5000" },
        },
        { textChunks: ["Recovered on retry 2."] },
      ]);
      assert.equal(trace.status, "completed");
      assert.equal(trace.invalidRetries, 2);
      assert.equal(trace.blocked.length, 2);
      assert.equal(trace.executed.length, 1);
      assert.deepEqual(trace.executed[0].input, {
        command: "echo recovered",
        timeout_ms: 5000,
      });
      assert.equal(trace.visibleText, "Recovered on retry 2.");
    },
  },
  {
    id: "tc-17-omlx-invalid-tool-call-capped-at-max-2-retries",
    category: "invalid_tool_call_retry",
    title: "Cap repeated oMLX invalid_tool_call retries at 2 without looping",
    async run() {
      const trace = runMultiTurnToolTrace([
        { stopReason: "error", errorCode: "invalid_tool_call" },
        { toolName: "invalid_tool_call", input: {} },
        { stopReason: "error", errorCode: "invalid_tool_call" },
        {
          toolName: "bash",
          input: { command: "echo must-never-run" },
        },
      ]);
      assert.equal(trace.status, "failed");
      assert.equal(trace.failureCode, "invalid_tool_call");
      assert.equal(trace.invalidRetries, PI_MAX_INVALID_TOOL_CALL_RETRIES);
      // 1 initial attempt + 2 retries = 3 model calls total; 4th step never executes.
      assert.equal(trace.modelCalls, PI_MAX_INVALID_TOOL_CALL_RETRIES + 1);
      assert.equal(trace.executed.length, 0);
    },
  },
  {
    id: "tc-18-deferred-external-mcp-on-demand-via-tool-search",
    category: "deferred_mcp",
    title:
      "Defer external MCP servers on <=64K window and load via tool_search",
    async run() {
      const root = await mkdtemp(path.join(tmpdir(), "linger-pi-defer-"));
      try {
        const mcpPath = path.join(root, "mcp.json");
        await writeFile(
          mcpPath,
          JSON.stringify({
            mcpServers: {
              computer: {
                type: "http",
                url: "http://127.0.0.1:4321/mcp/computer",
              },
              github: { type: "http", url: "http://127.0.0.1:4321/mcp/github" },
              notion: {
                type: "http",
                url: "http://127.0.0.1:4321/mcp/notion",
                description: "Notion docs workspace",
              },
              linear: { type: "http", url: "http://127.0.0.1:4321/mcp/linear" },
            },
          }),
          { mode: 0o600 },
        );

        assert.equal(
          managedServerExposure("github", { deferExternal: false }),
          "direct",
        );
        assert.equal(
          managedServerExposure("github", { deferExternal: true }),
          "deferred",
        );

        const config = loadManagedMcpConfig(mcpPath, { deferExternal: true });
        const byName = Object.fromEntries(
          config.servers.map((entry) => [entry.name, entry.config]),
        );
        assert.equal(byName.computer.exposure, "direct");
        for (const name of ["github", "notion", "linear"]) {
          assert.equal(byName[name].exposure, "deferred");
          assert.ok(
            typeof byName[name].description === "string" &&
              byName[name].description.length > 0,
          );
        }
        assert.match(byName.github.description, /tool_search/);
        assert.equal(byName.notion.description, "Notion docs workspace");

        // Token-0 starts lean (no mcp__* tools), then tool_search activates github.
        const pi = createMockPiHost(DEFAULT_TEST_TOOLS, [
          "read",
          "write",
          "bash",
          "tool_search",
        ]);
        assert.deepEqual(pi.getActiveTools(), [
          "read",
          "write",
          "bash",
          "tool_search",
        ]);

        const trace = runMultiTurnToolTrace(
          [
            {
              toolName: "tool_search",
              input: { query: "github pr", max_results: "3" },
              activateTools: ["mcp__github__pr_view"],
            },
            {
              toolName: "mcp__github__pr_view",
              input: { number: "354", include_checks: "true" },
            },
          ],
          { pi },
        );
        assert.equal(trace.status, "completed");
        assert.equal(trace.executed.length, 2);
        assert.deepEqual(trace.executed[0].activeToolsAfter, [
          "read",
          "write",
          "bash",
          "tool_search",
          "mcp__github__pr_view",
        ]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  },
  {
    id: "tc-19-sort-active-tool-names-deterministic-across-permutations",
    category: "deferred_mcp",
    title: "Guarantee byte-identical sortActiveToolNames across async orders",
    async run() {
      const expected = [
        "read",
        "write",
        "bash",
        "tool_search",
        "mcp__alpha__list",
        "mcp__computer__ui_exec",
        "mcp__github__pr_view",
        "mcp__zeta__run",
      ];
      const mcpPool = [
        "mcp__zeta__run",
        "mcp__alpha__list",
        "mcp__github__pr_view",
        "mcp__computer__ui_exec",
      ];
      const permutations = [
        ["read", "write", "bash", "tool_search", ...mcpPool],
        [
          "tool_search",
          "read",
          "mcp__zeta__run",
          "write",
          "mcp__alpha__list",
          "bash",
          "mcp__github__pr_view",
          "mcp__computer__ui_exec",
        ],
        [
          "read",
          "mcp__computer__ui_exec",
          "write",
          "tool_search",
          "bash",
          "mcp__zeta__run",
          "mcp__github__pr_view",
          "mcp__alpha__list",
        ],
        [
          "read",
          "write",
          "bash",
          "mcp__github__pr_view",
          "tool_search",
          "mcp__alpha__list",
          "read",
          "tool_search",
          "mcp__computer__ui_exec",
          "mcp__zeta__run",
          "mcp__alpha__list",
        ],
        [
          "read",
          "mcp__zeta__run",
          "mcp__github__pr_view",
          "write",
          "mcp__computer__ui_exec",
          "bash",
          "mcp__alpha__list",
          "tool_search",
        ],
        [
          "tool_search",
          "read",
          "write",
          "bash",
          "mcp__computer__ui_exec",
          "mcp__zeta__run",
          "mcp__alpha__list",
          "mcp__github__pr_view",
        ],
      ];
      for (const list of permutations) {
        assert.deepEqual(sortActiveToolNames(list), expected);
      }
    },
  },
  {
    id: "tc-20-omlx-cache-store-off-compaction-and-oneshot-vs-warmup",
    category: "cache_store_off",
    title: "Send X-oMLX-Cache-Store: off on compaction/one-shot but not warmup",
    async run() {
      // 1. Verify oMLX model detection.
      const omlxModel = {
        provider: "localmodels-lib-omlx-qwen",
        id: "localmodels-lib-omlx-qwen/Qwen3.5-9B-oQ4e",
        api: "openai-completions",
        baseUrl: "http://127.0.0.1:8000/v1",
        contextWindow: 32768,
        maxTokens: 4096,
      };
      const cloudModel = {
        provider: "anthropic",
        id: "claude-sonnet",
        api: "anthropic-messages",
        contextWindow: 200000,
        maxTokens: 8192,
      };
      assert.equal(isOMLXModel(omlxModel), true);
      assert.equal(isOMLXModel(cloudModel), false);

      // 2. Verify registerCompactionGuard injects X-oMLX-Cache-Store: off on
      // oMLX models (both wrappedOptions.headers and wrappedOptions.fetch) and
      // omits it on non-oMLX models.
      const runCompactionCheck = async (targetModel) => {
        const compactionHandlers = new Map();
        const fakePi = {
          on(name, handler) {
            compactionHandlers.set(name, handler);
          },
        };
        let capturedOptions;
        let observedFetchHeader = null;
        registerCompactionGuard(fakePi, {
          compactFn: async (
            _prep,
            model,
            _apiKey,
            _headers,
            _customInstructions,
            _signal,
            _thinking,
            streamFn,
          ) => {
            const stream = await streamFn(
              model,
              { messages: [] },
              {
                headers: { "X-Existing": "1" },
                fetch: async (_url, init) => {
                  observedFetchHeader = new Headers(init?.headers).get(
                    OMLX_CACHE_STORE_HEADER,
                  );
                  return new Response("{}", { status: 200 });
                },
              },
            );
            await stream.result();
            return {
              summary: "compacted",
              firstKeptEntryId: "e1",
              tokensBefore: 24000,
            };
          },
        });
        const beforeCompact = compactionHandlers.get("session_before_compact");
        assert.equal(typeof beforeCompact, "function");
        await beforeCompact(
          {
            preparation: {
              messagesToSummarize: [],
              tokensBefore: 24000,
              firstKeptEntryId: "e1",
              fileOps: { read: [], written: [], edited: [] },
            },
            branchEntries: [],
            signal: new AbortController().signal,
          },
          {
            model: targetModel,
            modelRegistry: {
              streamSimple: async (_model, _context, wrappedOptions) => {
                capturedOptions = wrappedOptions;
                if (typeof wrappedOptions?.fetch === "function") {
                  await wrappedOptions.fetch(
                    "http://127.0.0.1:8000/v1/chat/completions",
                    { method: "POST" },
                  );
                }
                return {
                  async *[Symbol.asyncIterator]() {},
                  result: async () => ({
                    role: "assistant",
                    stopReason: "stop",
                    content: [{ type: "text", text: "compacted" }],
                  }),
                };
              },
            },
          },
        );
        return { capturedOptions, observedFetchHeader };
      };

      const omlxCompaction = await runCompactionCheck(omlxModel);
      assert.equal(
        omlxCompaction.capturedOptions?.headers?.[OMLX_CACHE_STORE_HEADER],
        OMLX_CACHE_STORE_OFF,
      );
      assert.equal(omlxCompaction.observedFetchHeader, OMLX_CACHE_STORE_OFF);

      const cloudCompaction = await runCompactionCheck(cloudModel);
      assert.equal(
        cloudCompaction.capturedOptions?.headers?.[OMLX_CACHE_STORE_HEADER],
        undefined,
      );
      assert.equal(cloudCompaction.observedFetchHeader, null);

      let directFetchHeader = null;
      const observingFetch = createObservingCompactionFetch(
        async (_url, init) => {
          directFetchHeader = new Headers(init?.headers).get(
            OMLX_CACHE_STORE_HEADER,
          );
          return new Response("{}", { status: 200 });
        },
        () => {},
        { extraHeaders: { [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF } },
      );
      await observingFetch("http://127.0.0.1:8000/v1/chat/completions", {
        method: "POST",
      });
      assert.equal(directFetchHeader, OMLX_CACHE_STORE_OFF);

      // 3. Verify one-shot title/summary extension sets X-oMLX-Cache-Store: off.
      const oneShotHandlers = new Map();
      registerOMLXCacheStoreOffExtension({
        on(name, handler) {
          oneShotHandlers.set(name, handler);
        },
      });
      const headerEvent = { headers: { Authorization: "Bearer local" } };
      oneShotHandlers.get("before_provider_headers")(headerEvent, {
        model: {
          provider: "localmodels-lib-omlx-qwen",
          baseUrl: "http://127.0.0.1:8000/v1",
        },
      });
      assert.equal(
        headerEvent.headers[OMLX_CACHE_STORE_HEADER],
        OMLX_CACHE_STORE_OFF,
      );
      const remoteHeaderEvent = { headers: { Authorization: "Bearer remote" } };
      oneShotHandlers.get("before_provider_headers")(remoteHeaderEvent, {
        model: {
          provider: "omlx",
          baseUrl: "https://api.example.com/v1",
        },
      });
      assert.equal(
        remoteHeaderEvent.headers[OMLX_CACHE_STORE_HEADER],
        undefined,
      );

      // 4. Verify oMLX prefix warmup uses standard max_tokens=1 without strata_pin.
      const warmupHandlers = new Map();
      registerOMLXPrefixWarmupHooks({
        on(name, handler) {
          warmupHandlers.set(name, handler);
        },
      });
      const warmupPayload = warmupHandlers.get("before_provider_request")({
        payload: {
          model: "Qwen3.5-9B-oQ4e",
          max_tokens: 4096,
          max_completion_tokens: 4096,
          strata_pin: { name: "stale-pin", prefill_only: true },
          messages: [{ role: "system", content: "Static Pi prefix" }],
        },
      });
      assert.equal(warmupPayload.max_tokens, 1);
      assert.equal(warmupPayload.max_completion_tokens, 1);
      assert.equal("strata_pin" in warmupPayload, false);

      // 5. Verify oMLX loopback :8000 / alias detection and KV cache telemetry
      // capture from raw OpenAI-compatible SSE usage fields.
      assert.equal(
        isOMLXModel({
          provider: "omlx-server",
          id: "Qwen3.5-9B-oQ4e",
        }),
        true,
      );
      assert.equal(
        isOMLXModel({
          provider: "custom-local",
          id: "Qwen3.5-9B-oQ4e",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:8000/v1",
        }),
        true,
      );
      const kvHandlers = new Map();
      const kvStatuses = [];
      registerKvCacheTelemetry({
        on(name, handler) {
          kvHandlers.set(name, handler);
        },
        getActiveTools() {
          return ["bash", "read", "tool_search"];
        },
      });
      const kvCtx = {
        model: {
          provider: "omlx-server",
          id: "Qwen3.5-9B-oQ4e",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:8000/v1",
        },
        ui: {
          setStatus(key, text) {
            kvStatuses.push({ key, text });
          },
        },
      };
      kvHandlers.get("agent_start")({ type: "agent_start" }, kvCtx);
      kvHandlers.get("turn_start")({ type: "turn_start", turnIndex: 0 }, kvCtx);
      kvHandlers.get("before_provider_request")(
        { type: "before_provider_request", payload: {} },
        kvCtx,
      );
      kvHandlers.get("message_start")(
        { type: "message_start", message: { role: "assistant" } },
        kvCtx,
      );
      kvHandlers.get("provider_stream_event")(
        {
          type: "provider_stream_event",
          provider: "omlx-server",
          model: "Qwen3.5-9B-oQ4e",
          data: {
            usage: {
              prompt_tokens: 4000,
              completion_tokens: 40,
              cache_read_input_tokens: 3400,
            },
          },
        },
        kvCtx,
      );
      kvHandlers.get("message_end")(
        {
          type: "message_end",
          message: {
            role: "assistant",
            provider: "omlx-server",
            model: "Qwen3.5-9B-oQ4e",
            usage: { input: 4000, cacheRead: 0, cacheWrite: 0, output: 40 },
          },
        },
        kvCtx,
      );
      assert.equal(kvStatuses.length, 1);
      assert.equal(kvStatuses[0].key, KV_CACHE_STATUS_KEY);
      assert.deepEqual(JSON.parse(kvStatuses[0].text), {
        turnIndex: 0,
        provider: "omlx-server",
        model: "Qwen3.5-9B-oQ4e",
        strataPinActive: false,
        inputTokens: 600,
        cacheReadTokens: 3400,
        cacheWriteTokens: 0,
        promptTokens: 4000,
        outputTokens: 40,
        kvHitRatio: 0.85,
        deferredToolsLoaded: false,
      });
    },
  },
];

/**
 * Runs all 20 deterministic Pi local-model multi-turn tool calling regression
 * cases and returns structured summary metrics for CI and benchmark reports.
 */
export async function runPiLocalToolCallingRegressionSuite() {
  const startedAt = performance.now();
  const cases = [];
  const byCategory = {};

  for (const testCase of TOOL_CALLING_REGRESSION_CASES) {
    const caseStart = performance.now();
    let passed = true;
    let errorMessage = "";
    try {
      await testCase.run();
    } catch (error) {
      passed = false;
      errorMessage = error instanceof Error ? error.message : String(error);
    }
    const durationMs = Number((performance.now() - caseStart).toFixed(2));
    cases.push({
      id: testCase.id,
      category: testCase.category,
      title: testCase.title,
      passed,
      durationMs,
      ...(errorMessage ? { error: errorMessage } : {}),
    });
    if (!byCategory[testCase.category]) {
      byCategory[testCase.category] = { total: 0, passed: 0, failed: 0 };
    }
    byCategory[testCase.category].total += 1;
    if (passed) byCategory[testCase.category].passed += 1;
    else byCategory[testCase.category].failed += 1;
  }

  const total = cases.length;
  const passed = cases.filter((item) => item.passed).length;
  const failed = total - passed;
  return {
    total,
    passed,
    failed,
    passRate: total > 0 ? passed / total : 0,
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
    byCategory,
    cases,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const result = await runPiLocalToolCallingRegressionSuite();
  console.log(JSON.stringify(result, null, 2));
  if (result.failed > 0) {
    process.exitCode = 1;
  }
}
