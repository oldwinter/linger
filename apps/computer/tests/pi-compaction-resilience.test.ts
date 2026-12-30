import { expect, it, vi } from "vitest";
import {
  buildSessionProjection,
  convertToLlm,
} from "@earendil-works/pi-coding-agent";

interface Outcome {
  compaction?: { summary: string; firstKeptEntryId: string; details: unknown };
  cancel?: boolean;
}
type Hook = (event: unknown, ctx: unknown) => Promise<Outcome | undefined>;
async function guard(
  compactFn: (prep: {
    previousSummary?: string;
    firstKeptEntryId: string;
  }) => Promise<unknown>,
) {
  const hooks = new Map<string, Hook>();
  const pi = await import(new URL("../tools/pi-mcp.mjs", import.meta.url).href);
  pi.registerCompactionGuard(
    { on: (name: string, fn: Hook) => hooks.set(name, fn) },
    { compactFn, retryDelayMs: 0 },
  );
  return (name: string) => hooks.get(name)!;
}
const ctx = {
  model: { contextWindow: 65536 },
  modelRegistry: { streamSimple: vi.fn() },
};
const preparation = {
  firstKeptEntryId: "keep",
  tokensBefore: 2000,
  messagesToSummarize: [],
  turnPrefixMessages: [],
  isSplitTurn: false,
  fileOps: { read: new Set(), written: new Set(), edited: new Set() },
};
const user = (id: string, content: string) => ({
  type: "message",
  id,
  message: { role: "user", content, timestamp: 1 },
});
function payload(branch: Record<string, unknown>[]) {
  const entries = branch.map((entry, i) => ({
    ...entry,
    parentId: branch[i - 1]?.id ?? null,
    timestamp: new Date(0).toISOString(),
  }));
  return JSON.stringify(
    convertToLlm(
      buildSessionProjection(
        entries as Parameters<typeof buildSessionProjection>[0],
      ).messages,
    ),
  );
}

it.each(["remove", "retract"])(
  "rebuilds initial and corrected requests across two cuts and a third after %s",
  async (mode) => {
    const before = (
      await guard(async (prep) => ({
        firstKeptEntryId: prep.firstKeptEntryId,
        summary: prep.previousSummary ?? "progress",
        tokensBefore: 2000,
      }))
    )("session_before_compact");
    const branch: Record<string, unknown>[] = [
      user("one", "READ_ONLY_CONSTRAINT_X1"),
      user("two", "DEADLINE_UPDATED_Y2"),
      user("keep", "continue"),
    ];
    let previousSummary: string | undefined;
    async function round(id: string, reason: string) {
      const result = await before(
        {
          reason,
          branchEntries: branch,
          preparation: {
            ...preparation,
            previousSummary,
            firstKeptEntryId: branch.at(-1)?.id,
          },
        },
        ctx,
      );
      previousSummary = result!.compaction!.summary;
      branch.push({ type: "compaction", id, ...result!.compaction });
      return payload(branch);
    }
    for (const reason of ["threshold", "manual"]) {
      const model = await round(reason, reason);
      expect(model.match(/READ_ONLY_CONSTRAINT_X1/g)).toHaveLength(1);
      expect(model.match(/DEADLINE_UPDATED_Y2/g)).toHaveLength(1);
      branch.push(user("after-" + reason, "next"));
    }
    if (mode === "remove") branch.shift();
    else
      branch.splice(-1, 0, {
        type: "context_edit",
        id: "edit",
        targetId: "one",
        replacement: null,
      });
    const model = await round("third", "threshold");
    expect(model).not.toContain("READ_ONLY_CONSTRAINT_X1");
    expect(model).toContain("DEADLINE_UPDATED_Y2");
  },
);

it("allows three short turns without another compression attempt and recovers on manual retry", async () => {
  const compact = vi.fn(async () => ({
    firstKeptEntryId: "keep",
    summary: "done",
    tokensBefore: 2000,
  }));
  compact
    .mockRejectedValueOnce(new Error("failure"))
    .mockRejectedValueOnce(new Error("failure"));
  const hook = await guard(compact);
  const branchEntries = [user("first", "first"), user("keep", "last")];
  const session = { ...ctx, abort: vi.fn(), ui: { setStatus: vi.fn() } };
  const attempt = (reason: string) =>
    hook("session_before_compact")(
      { reason, preparation, branchEntries },
      session,
    );
  for (let i = 0; i < 2; i++)
    expect(await attempt("threshold")).toEqual({ cancel: true });
  expect(compact).toHaveBeenCalledTimes(2);
  expect(session.ui.setStatus).toHaveBeenCalledWith(
    "linger.compaction_cooldown",
    expect.any(String),
  );
  compact.mockClear();
  for (const text of ["ok", "next", "go"]) {
    expect(await attempt("threshold")).toEqual({ cancel: true });
    await hook("before_agent_start")({ prompt: text }, session);
    await hook("agent_start")({}, session);
    await hook("agent_settled")({}, session);
  }
  expect(compact).toHaveBeenCalledTimes(0);
  expect(session.abort).not.toHaveBeenCalled();
  expect((await attempt("manual"))?.compaction?.summary).toContain("done");
  expect(session.ui.setStatus).toHaveBeenLastCalledWith(
    "linger.compaction_cooldown",
    "0",
  );
  expect((await attempt("threshold"))?.compaction?.summary).toContain("done");
  expect(compact).toHaveBeenCalledTimes(2);
});

it.each(["prefix", "tail"])(
  "keeps large %s results only in authorized history over two model requests",
  async (where) => {
    const marker = "LARGE_TOOL_BODY_TOKEN_Z99";
    const body = marker + "x".repeat(24000);
    const result = Object.freeze({
      role: "toolResult",
      toolCallId: "call-99",
      toolName: "read",
      isError: false,
      timestamp: 2,
      content: [{ type: "text", text: body }],
      details: { raw: body },
    });
    const tool = { id: "read", type: "message", message: result };
    const branch: Record<string, unknown>[] = [
      user("first", "analyze"),
      tool,
      user("keep", "next"),
    ];
    const compact = vi.fn(async (prep: { firstKeptEntryId: string }) => {
      expect(JSON.stringify(prep)).not.toContain(marker);
      return {
        summary: "progress",
        firstKeptEntryId: prep.firstKeptEntryId,
        tokensBefore: 10000,
      };
    });
    const hook = await guard(compact);
    const session = { ...ctx, sessionManager: { getBranch: () => branch } };
    const outcome = await hook("session_before_compact")(
      {
        reason: "threshold",
        preparation: {
          ...preparation,
          firstKeptEntryId: where === "tail" ? "read" : "keep",
          messagesToSummarize: where === "prefix" ? [result] : [],
        },
      },
      session,
    );
    expect(compact).toHaveBeenCalledTimes(1);
    branch.push({ type: "compaction", id: "cut", ...outcome!.compaction });
    branch.push({
      type: "message",
      id: "fresh",
      message: {
        ...result,
        timestamp: 3,
        details: {},
        content: [{ type: "text", text: "NEW_RESULT" + "y".repeat(5000) }],
      },
    });
    for (const id of ["next1", "next2"]) {
      branch.push(user(id, "continue"));
      const entries = branch.map((entry, i) => ({
        ...entry,
        parentId: branch[i - 1]?.id ?? null,
        timestamp: new Date(0).toISOString(),
      }));
      const { messages } = buildSessionProjection(
        entries as Parameters<typeof buildSessionProjection>[0],
      );
      const edited = (await hook("context")({ messages }, session)) as
        | { messages: typeof messages }
        | undefined;
      const model = JSON.stringify(convertToLlm(edited?.messages ?? messages));
      expect(model).not.toContain(marker);
      expect(model).toContain("Compacted result");
      expect(model).toContain("call-99");
      expect(model).toContain("NEW_RESULT");
      expect(tool.message.content[0]!.text).toBe(body);
    }
  },
);

const localModel = {
  provider: "localmodels-lib-omlx-gpt-oss",
  id: "gpt-oss-20b",
  api: "openai-completions",
  baseUrl: "http://127.0.0.1:8000/v1",
  contextWindow: 131072,
  maxTokens: 4096,
};

it("re-arms a failed manual retry at the 128K local threshold until a successful retry", async () => {
  const error = new Error("manual failed");
  const compact = vi.fn(async () => ({
    firstKeptEntryId: "keep",
    summary: "recovered",
    tokensBefore: 32769,
  }));
  compact.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
  const hook = await guard(compact);
  const setStatus = vi.fn();
  const attempt = (reason: string) =>
    hook("session_before_compact")(
      {
        reason,
        preparation: { ...preparation, tokensBefore: 32769 },
        branchEntries: [user("one", "initial"), user("keep", "continue")],
      },
      { ...ctx, model: localModel, ui: { setStatus } },
    );
  await attempt("threshold");
  await attempt("threshold");
  expect(setStatus).toHaveBeenCalledTimes(1);
  compact.mockRejectedValueOnce(error);
  await expect(attempt("manual")).rejects.toBe(error);
  expect(setStatus).toHaveBeenCalledTimes(2);
  for (const [key, deadline] of setStatus.mock.calls) {
    expect(key).toBe("linger.compaction_cooldown");
    expect(Number(deadline)).toBeGreaterThan(Date.now());
  }
  for (let i = 0; i < 3; i++)
    expect(await attempt("threshold")).toEqual({ cancel: true });
  expect(compact).toHaveBeenCalledTimes(3);
  expect((await attempt("manual"))?.compaction?.summary).toContain("recovered");
  expect(setStatus).toHaveBeenLastCalledWith("linger.compaction_cooldown", "0");
  expect((await attempt("threshold"))?.compaction?.summary).toContain(
    "recovered",
  );
  expect(compact).toHaveBeenCalledTimes(5);
});

it("wraps manual loopback oMLX compression and defaults only blank instructions", async () => {
  const pi = await import(new URL("../tools/pi-mcp.mjs", import.meta.url).href);
  const hooks = new Map<string, Hook>();
  const streamSimple = vi.fn(() => ({
    result: async () => ({ stopReason: "stop" }),
  }));
  const instructions: string[] = [];
  pi.registerCompactionGuard(
    {
      on: (name: string, fn: Hook) => hooks.set(name, fn),
      getSettings: () => ({ retry: { provider: { timeoutMs: 12345 } } }),
    },
    {
      compactFn: async (
        _prep: unknown,
        model: unknown,
        _key: unknown,
        _headers: unknown,
        focus: string,
        _signal: unknown,
        _level: unknown,
        stream: (
          ...args: unknown[]
        ) => Promise<{ result: () => Promise<unknown> }>,
      ) => {
        instructions.push(focus);
        const request = await stream(
          model,
          {},
          { headers: { "X-Existing": "1" } },
        );
        await request.result();
        return {
          firstKeptEntryId: "keep",
          summary: "done",
          tokensBefore: 32769,
        };
      },
    },
  );
  for (const customInstructions of [undefined, "  ", "specific"]) {
    await hooks.get("session_before_compact")!(
      {
        reason: "manual",
        customInstructions,
        preparation,
        branchEntries: [user("first", "first"), user("keep", "last")],
      },
      { model: localModel, modelRegistry: { streamSimple } },
    );
  }
  expect(instructions).toEqual([
    pi.AUTO_COMPACTION_KEEP_INSTRUCTIONS,
    pi.AUTO_COMPACTION_KEEP_INSTRUCTIONS,
    "specific",
  ]);
  expect(streamSimple).toHaveBeenCalledTimes(3);
  expect(streamSimple).toHaveBeenCalledWith(
    localModel,
    {},
    expect.objectContaining({
      timeoutMs: 12345,
      headers: { "X-Existing": "1", "X-oMLX-Cache-Store": "off" },
    }),
  );
});

it("uses one configured same-boundary fallback on a quota response", async () => {
  const pi = await import(new URL("../tools/pi-mcp.mjs", import.meta.url).href);
  const conductCompress = vi.fn(async () => ({
    ok: false,
    error: { code: "rate_limit" },
  }));
  const fallbackCompaction = vi.fn(async () => ({
    ok: true,
    modelName: "provider/backup",
    compaction: {
      firstKeptEntryId: "keep",
      summary: "fallback summary",
      tokensBefore: 2000,
    },
  }));
  const result = await pi.runGuardedCompaction({
    preparation,
    contextWindow: 65536,
    modelMaxTokens: 4096,
    customInstructions: undefined,
    conductCompress,
    fallbackCompaction,
    retryDelayMs: 0,
  });
  expect(result.status).toBe("compacted");
  expect(result.fallbackModel).toBe("provider/backup");
  expect(fallbackCompaction).toHaveBeenCalledTimes(1);
  expect(conductCompress).toHaveBeenCalledTimes(1);
});

it("keeps cloud fallback out of strict local privacy boundaries", async () => {
  const fallback = await import(
    new URL("../tools/pi-compaction-fallback.mjs", import.meta.url).href
  );
  const local = { provider: "localmodels-lib-qwen", id: "qwen-a" };
  expect(
    fallback.selectCompactionFallbackModel({
      currentModel: local,
      candidates: [
        { provider: "openai", id: "gpt-b" },
        { provider: "localmodels-lib-qwen", id: "qwen-b" },
      ],
      privacy: { strict: true },
    }),
  ).toMatchObject({ provider: "localmodels-lib-qwen", id: "qwen-b" });
  expect(
    fallback.selectCompactionFallbackModel({
      currentModel: local,
      candidates: [{ provider: "openai", id: "gpt-b" }],
      privacy: { strict: true },
    }),
  ).toBeUndefined();
});

it.each([
  { boundary: "unknown" },
  { boundary: "airlock" },
  { boundary: "offline" },
  { boundary: "local_only" },
  { boundary: "strict" },
  { boundary: "cloud", parse_failed: true },
  { boundary: "" },
])("fails closed for privacy boundary %j", async (privacy) => {
  const fallback = await import(
    new URL("../tools/pi-compaction-fallback.mjs", import.meta.url).href
  );
  const result = fallback.compactionPrivacyBoundary({
    compactionPrivacy: privacy,
  });
  expect(result.strict || result.unknown).toBe(true);
  expect(
    fallback.selectCompactionFallbackModel({
      currentModel: { provider: "openai", id: "gpt-a" },
      candidates: [{ provider: "openai", id: "gpt-b" }],
      privacy: result,
    }),
  ).toBeUndefined();
});

it("allows only an explicit cloud boundary to use one same-provider fallback", async () => {
  const fallback = await import(
    new URL("../tools/pi-compaction-fallback.mjs", import.meta.url).href
  );
  const privacy = fallback.compactionPrivacyBoundary({
    compactionPrivacy: { boundary: "cloud" },
  });
  expect(privacy).toEqual({ strict: false, unknown: false, supplied: true });
  expect(
    fallback.selectCompactionFallbackModel({
      currentModel: { provider: "openai", id: "gpt-a" },
      candidates: [{ provider: "openai", id: "gpt-b" }],
      privacy,
    }),
  ).toEqual({ provider: "openai", id: "gpt-b" });
});

it("returns aborted when fallback compaction is canceled without arming cooldown", async () => {
  const pi = await import(new URL("../tools/pi-mcp.mjs", import.meta.url).href);
  const fallbackError = Object.assign(new Error("stopped"), {
    name: "AbortError",
  });
  const result = await pi.runGuardedCompaction({
    preparation,
    contextWindow: 65536,
    modelMaxTokens: 4096,
    customInstructions: undefined,
    conductCompress: vi.fn(async () => ({
      ok: false,
      error: { code: "rate_limit" },
    })),
    fallbackCompaction: vi.fn(async () => ({
      ok: false,
      error: fallbackError,
    })),
    retryDelayMs: 0,
  });
  expect(result).toMatchObject({ status: "aborted" });
});

it("indexes the visible result after shortening, clearing or restoring a bulky output", async () => {
  const { compactedResultIndex } = await import(
    new URL("../tools/pi-ui-masking.mjs", import.meta.url).href
  );
  const content = [{ type: "text", text: "x".repeat(5000) }];
  const tool = {
    type: "message",
    id: "tool",
    message: {
      role: "toolResult",
      toolCallId: "read-1",
      toolName: "read",
      content,
    },
  };
  const edit = (replacement: unknown) => ({
    type: "context_edit",
    targetId: "tool",
    replacement,
  });
  const index = (...edits: unknown[]) =>
    compactedResultIndex([tool, user("keep", "next"), ...edits], "keep");
  expect(index(edit({ content: [{ type: "text", text: "short" }] }))).toBe("");
  expect(index(edit({ content }), edit(null))).toBe("");
  expect(index(edit(null), edit({ content }))).toContain("read-1");
});
