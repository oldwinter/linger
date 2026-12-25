import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "@linger/service-kit/node";
import {
  AgentMemoryCoordinator,
  type AgentMemoryHost,
} from "../../../../src/agent/agent-features/agent-memory/coordinator.js";
import {
  buildCommitSidecarsWithStats,
  buildConsolidateCommitExtras,
  salvageConservativeConsolidate,
  salvageDreamProtectedOps,
  verifyConsolidateCandidate,
} from "../../../../src/agent/agent-features/agent-memory/coordinator-tidyup.js";
import {
  annotateMemoryLines,
  applyMemoryLineOps,
  makeRetiredMemoryEntry,
} from "../../../../src/agent/agent-features/agent-memory/tidyup.js";
import type {
  MemoryClient,
  MemoryDocument,
} from "../../../../src/agent/agent-features/agent-memory/client.js";
import { encodeExecutionContextRef } from "../../../../src/agent/executor/context-ref.js";
import {
  ModelCallError,
  type ModelCall,
  type ModelCallRequest,
} from "../../../../src/runtime-model-call.js";
import type { TeamHubRuntimeStateClient } from "../../../../src/agent/executor/teamhub-runtime-state-client.js";
import { modelCallPolicies } from "../../../../src/model-tasks.js";
import { stubModelCall } from "../../../model-call-stub.js";

const OWNER = { tenantId: "tenant-1", ownerActorId: "owner-1" };
const ATTEMPTS = modelCallPolicies.agent_memory.attempts;

function waitingSession(rawMemory: string, updatedRevision: number) {
  return {
    context_key: encodeExecutionContextRef({
      kind: "meta",
      agentId: "A",
      roomId: "room-A",
    }),
    thread_id: "thread",
    through: 1,
    summary: rawMemory.slice(0, 80),
    raw_memory: rawMemory,
    updated_revision: updatedRevision,
  };
}

function createTidyupFixture() {
  const clock = { now: 0 };
  const documents = new Map<string, MemoryDocument>();
  const host = {
    getGhost: vi.fn(async () => ({
      runtime: {
        type: "local",
        placement: {
          ...OWNER,
          computerId: "computer-1",
          runtimeType: "codex",
        },
      },
    })),
    subscribeTurnTerminals: () => () => {},
    inspectDebugContextHistory: vi.fn(),
  } as unknown as AgentMemoryHost;
  const runtimeState = {
    listContexts: async (id?: string) => [
      {
        ref: {
          kind: "meta" as const,
          agent_id: id ?? "A",
          room_id: `room-${id ?? "A"}`,
        },
        context_key: encodeExecutionContextRef({
          kind: "meta",
          agentId: id ?? "A",
          roomId: `room-${id ?? "A"}`,
        }),
        next_input_sequence: "1",
      },
    ],
    getWorkState: vi.fn(async () => ({ has_pending_work: false })),
  } as unknown as TeamHubRuntimeStateClient;
  const memory = {
    read: vi.fn(async (id: string) =>
      structuredClone(
        documents.get(id) ?? {
          revision: 0,
          summary: "",
          memory: "",
          sessions: {},
          cursors: {},
        },
      ),
    ),
    commit: async (id, document) => {
      if ((documents.get(id)?.revision ?? 0) !== document.revision) {
        throw new Error("CAS conflict");
      }
      const next = structuredClone({
        ...document,
        revision: document.revision + 1,
        sessions: Object.fromEntries(Object.entries(document.sessions).sort()),
      });
      documents.set(id, next);
      return next;
    },
  } satisfies MemoryClient;
  const respond = vi.fn<
    (request: ModelCallRequest) => Promise<Record<string, unknown>>
  >(async (request) => ({
    summary: "Orchard release",
    edits: [
      {
        op: (
          JSON.parse(request.input) as { memory_sections: string[] }
        ).memory_sections.includes("Releases")
          ? "replace"
          : "add",
        heading: "Releases",
        content: "Release code: lantern-482",
      },
    ],
  }));
  const modelCall: ModelCall = stubModelCall({
    call: async (request) => {
      for (let attempt = 1; ; attempt += 1) {
        const output = await respond(request);
        const problem = await request.validate?.(output);
        if (problem === undefined) return { output, model: "codex" };
        if (attempt >= ATTEMPTS) {
          throw new ModelCallError("invalid_output", problem);
        }
      }
    },
  });
  const logger = { log: vi.fn() };
  const coordinator = new AgentMemoryCoordinator({
    host,
    runtimeState,
    logger,
    now: () => clock.now,
    canReadHistory: () => false,
    memory,
    modelCall,
  });
  return {
    coordinator,
    documents,
    memory,
    logger,
    respond,
    advance: (ms: number) => {
      clock.now += ms;
    },
  };
}

describe("Agent memory coordinator tidy-up and concurrency", () => {
  it.each(["resume", "extract"])(
    "awaits one consolidation when two wakes overlap %s",
    async (mode) => {
      const f = createTidyupFixture();
      const key = "a".repeat(64);
      f.documents.set("A", {
        revision: 1,
        memory: "",
        summary: "",
        cursors: {},
        sessions: { [key]: waitingSession("Remember lantern-482", 1) },
      });
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        if (mode === "extract") {
          for (let run = 0; run < 9; run += 1)
            await f.coordinator.recordRun("A");
        }
        f.memory.read.mockImplementationOnce(async () => {
          await held;
          return structuredClone(f.documents.get("A")!);
        });
        const pass =
          mode === "resume"
            ? f.coordinator.reconcile()
            : f.coordinator.recordRun("A");
        await vi.waitFor(() => expect(f.memory.read).toHaveBeenCalledOnce());
        const first = f.coordinator.wake("A");
        const second = f.coordinator.wake("A");
        release();
        await first;
        expect(f.documents.get("A")!.sessions[key]!.raw_memory).toBe("");
        await Promise.all([pass, second]);
        expect(f.respond).toHaveBeenCalledOnce();
        expect(f.respond.mock.calls[0]![0].input).toContain("lantern-482");
      } finally {
        release();
        await f.coordinator.close();
      }
    },
  );

  it("runs Stage-0 deterministic status-line salvage before consolidation LLM and shrinks prompt", async () => {
    const now = Date.UTC(2026, 11, 12, 12, 0, 0);
    const initialMemory = [
      "## Work",
      "",
      "- 2026-12-10 PR #412 commit 9f8a2b1 CI green and merged",
      "- task_xyz9876 pending review in round 3",
      "- Always prefer pnpm over npm in monorepos",
      "",
    ].join("\n");
    const committedDocs: Record<string, unknown>[] = [];
    const f = createTidyupFixture();
    f.advance(now);
    const originalCommit = f.memory.commit;
    f.memory.commit = vi.fn(async (id, doc) => {
      committedDocs.push(JSON.parse(JSON.stringify(doc)));
      return originalCommit(id, doc);
    });
    f.documents.set("A", {
      revision: 4,
      summary: "Work summary",
      memory: initialMemory,
      cursors: {},
      sessions: {
        ["a".repeat(64)]: waitingSession("Remember lantern-482", 4),
      },
    });
    try {
      await f.coordinator.wake("A");
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.stage0_salvaged",
        expect.objectContaining({
          agentId: "A",
          salvagedCount: 2,
        }),
      );
      // First commit was Stage-0 salvage (0 LLM tokens) writing salvage journals and retired entries.
      const salvageCommit = committedDocs[0] as {
        memory: string;
        revision_source?: string;
        salvaged_journals?: { month_key: string; entry_line: string }[];
        retired_entries?: { reason: string; normalized_text: string }[];
      };
      expect(salvageCommit.revision_source).toBe("salvage");
      expect(salvageCommit.salvaged_journals).toHaveLength(2);
      expect(salvageCommit.retired_entries).toHaveLength(2);
      expect(salvageCommit.memory).not.toContain("PR #412");
      expect(salvageCommit.memory).toContain(
        "- Always prefer pnpm over npm in monorepos",
      );

      // Consolidation LLM never sees the salvaged status lines in previous.memory.
      const consolidateCall = f.respond.mock.calls.find(
        ([req]) => req.schemaName === "memory_consolidate",
      )?.[0];
      expect(consolidateCall).toBeDefined();
      const sentPayload = JSON.parse(consolidateCall!.input) as {
        previous: { memory: string };
        annotated_memory?: string;
      };
      expect(sentPayload.previous.memory).not.toContain("PR #412");
      expect(sentPayload.annotated_memory).toContain("[L");
    } finally {
      await f.coordinator.close();
    }
  });

  it("applies compact line-hash ops-diff (merge/retire/demote), blocks ungrounded 14d resurrections, and aborts stale concurrent revisions", async () => {
    const now = Date.UTC(2026, 11, 12, 12, 0, 0);
    const initialMemory = [
      "## Preferences",
      "",
      "- Uses pnpm in workspace",
      "- Prefers pnpm over npm",
      "- Uses Go 1.26 in TeamHub",
      "- Prefers dark theme in Ghostty",
      "- Keeps secrets in root .env",
      "- Runs make check before PRs",
      "- Uses Vitest for TypeScript unit tests",
      "- Finished CI migration in November",
      "",
    ].join("\n");

    const f = createTidyupFixture();
    f.advance(now);
    f.respond.mockImplementation(async (req) => {
      const parsed = JSON.parse(req.input) as { annotated_memory?: string };
      const refs = [
        ...(parsed.annotated_memory ?? "").matchAll(/\[(L\d+#[a-f0-9]{4})\]/gu),
      ].map((m) => m[1]!);
      return {
        summary: "Tidied preferences",
        edits: [
          {
            op: "add",
            heading: "Ghost",
            content:
              "- Uses legacy staging password policy for deploy scripts\n- Prefers compact diff summaries",
          },
        ],
        ops: [
          {
            op: "merge",
            keep: refs[0]!,
            drop: [refs[1]!],
            merged_text: "- Always prefers pnpm over npm in workspace",
          },
          {
            op: "retire",
            target: refs[2]!,
            reason: "Superseded",
          },
          {
            op: "demote",
            target: refs[7]!,
            month_key: "2026-11",
          },
        ],
      };
    });
    const retiredAt = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const expiresAt = new Date(now + 12 * 24 * 60 * 60 * 1000).toISOString();
    f.documents.set("A", {
      revision: 5,
      summary: "Old summary",
      memory: initialMemory,
      retired_entries: [
        {
          normalized_text:
            "- Uses legacy staging password policy for deploy scripts",
          fingerprint: "f".repeat(64),
          reason: "forgotten",
          retired_at: retiredAt,
          expires_at: expiresAt,
        },
      ],
      cursors: {},
      sessions: {
        ["b".repeat(64)]: waitingSession(
          "User prefers compact diff summaries",
          5,
        ),
      },
    });
    try {
      await f.coordinator.wake("A");
      const doc = f.documents.get("A")!;
      expect(doc.memory).toContain(
        "- Always prefers pnpm over npm in workspace",
      );
      expect(doc.memory).not.toContain("- Prefers pnpm over npm");
      expect(doc.memory).not.toContain("- Uses Go 1.26 in TeamHub");
      expect(doc.memory).not.toContain("- Finished CI migration in November");
      // Ungrounded resurrection of forgotten line was filtered out; grounded new preference kept.
      expect(doc.memory).not.toContain("legacy staging password policy");
      expect(doc.memory).toContain("- Prefers compact diff summaries");
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.anti_resurrection_blocked",
        expect.objectContaining({ agentId: "A", blockedCount: 1 }),
      );
    } finally {
      await f.coordinator.close();
    }

    // Verify optimistic concurrency abort when MEMORY.md changed after pending checkpoint creation.
    const fConcurrent = createTidyupFixture();
    fConcurrent.advance(now);
    fConcurrent.documents.set("A", {
      revision: 9,
      summary: "Updated",
      memory: "## Preferences\n\n- Fresh human edit\n",
      cursors: {},
      sessions: {
        ["c".repeat(64)]: waitingSession("Remember lantern-482", 9),
      },
      pending: {
        stage: "consolidate",
        prompt: JSON.stringify({
          previous: { summary: "Old", memory: "## Preferences\n\n- Old\n" },
          memory_sections: ["Preferences"],
          base_revision: 8,
          base_memory_sha256: "0".repeat(64),
          extractions: [],
          max_memory_bytes: 200_000,
        }),
      },
    });
    try {
      await fConcurrent.coordinator.wake("A");
      expect(fConcurrent.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.consolidate_stale_revision_aborted",
        expect.objectContaining({ agentId: "A", currentRevision: 9 }),
      );
      expect(fConcurrent.documents.get("A")!.memory).toContain(
        "- Fresh human edit",
      );
    } finally {
      await fConcurrent.coordinator.close();
    }
  });

  it("sanitizes leaked Spark-4B XML tool tags on extract and consolidate and logs diagnostics", async () => {
    const f = createTidyupFixture();
    f.documents.set("A", {
      revision: 1,
      summary: "Old summary",
      memory: "## QA\n\n- Keep existing rule.\n",
      cursors: {},
      sessions: {
        ["a".repeat(64)]: waitingSession(
          "Capture screenshots across 1440x900.",
          1,
        ),
      },
    });
    f.respond.mockResolvedValueOnce({
      summary: "QA updated</arg_value></tool_call>",
      edits: [
        {
          op: "replace",
          heading: "QA",
          content:
            "- Keep existing rule.\n- Capture screenshots across 1440x900. [session](session_summaries/abc123.md)}]}</arg_value></tool_call><tool_call>{",
        },
      ],
      ops: [],
    });
    try {
      await f.coordinator.wake("A");
      const doc = f.documents.get("A")!;
      expect(doc.summary).toBe("QA updated");
      expect(doc.memory).toContain(
        "- Capture screenshots across 1440x900. [session](session_summaries/abc123.md)",
      );
      expect(doc.memory).not.toContain("</arg_value>");
      expect(doc.memory).not.toContain("<tool_call>");
      expect(f.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.tool_call_leak_sanitized",
        expect.objectContaining({
          agentId: "A",
          stage: "consolidate",
          strippedCount: 2,
          affectedFields: ["summary", "edits[0].content"],
        }),
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("uses conservative no-loss fallback when consolidate exhausts retries on broken ops-diff or destructive edits", async () => {
    const baseline = [
      "## Governance",
      "",
      "- Always run make check before PRs.",
      "- Never force-push main.",
      "- Keep secrets in ignored root .env.",
      "- Node >=26.5.0 <27 is required.",
      "",
    ].join("\n");
    const sessionKey = "d".repeat(64);
    const f = createTidyupFixture();
    f.documents.set("A", {
      revision: 5,
      summary: "Governance index",
      memory: baseline,
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession(
          "- Pin GOTOOLCHAIN=go1.26.5 when running golangci-lint.",
          5,
        ),
      },
      // Simulate the 3rd and final stage pass (attempt 2 of MAX_STAGE_ATTEMPTS = 3).
      pending: {
        stage: "consolidate",
        attempt: 2,
        prompt: JSON.stringify({
          previous: { summary: "Governance index", memory: baseline },
          memory_sections: ["Governance"],
          extractions: [
            {
              key: sessionKey,
              context_key: "source",
              summary: "Go toolchain pin",
              raw_memory:
                "- Pin GOTOOLCHAIN=go1.26.5 when running golangci-lint.",
            },
          ],
          max_memory_bytes: 200_000,
        }),
      },
    });

    // Model persistently emits an invalid `add` on an existing heading, a destructive
    // `delete`, and a confused Spark-4B `retire` op with keep=drop.
    f.respond.mockResolvedValue({
      summary: "Updated governance index",
      edits: [
        {
          op: "add",
          heading: "Governance",
          content: "- Pin GOTOOLCHAIN=go1.26.5 when running golangci-lint.",
        },
        {
          op: "delete",
          heading: "Governance",
          content: "",
        },
      ],
      ops: [
        {
          op: "retire",
          keep: "L3#0000",
          drop: ["L3#0000"],
          merged_text: "bad",
          target: "L3#0000",
          reason: "stale",
          month_key: null,
        },
      ],
    });

    try {
      await f.coordinator.wake("A");
      const doc = f.documents.get("A")!;
      expect(doc.pending).toBeUndefined();
      expect(doc.sessions[sessionKey]!.raw_memory).toBe("");
      // 100% of existing durable lines survived (zero silent deletion!).
      expect(doc.memory).toContain("- Always run make check before PRs.");
      expect(doc.memory).toContain("- Never force-push main.");
      expect(doc.memory).toContain("- Keep secrets in ignored root .env.");
      expect(doc.memory).toContain("- Node >=26.5.0 <27 is required.");
      // New extracted conclusion was safely preserved.
      expect(doc.memory).toContain(
        "- Pin GOTOOLCHAIN=go1.26.5 when running golangci-lint.",
      );
      expect(f.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.consolidate_conservative_fallback",
        expect.objectContaining({
          agentId: "A",
          strategy: "safe_edits_only",
          droppedOpsCount: 1,
          droppedDestructiveEditsCount: 1,
        }),
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("falls back to appending durable extractions into Recent Notes when only broken ops are returned on final pass", async () => {
    const baseline = "## Tooling\n\n- Node >=26.5.0 <27 is required.\n";
    const sessionKey = "e".repeat(64);
    const f = createTidyupFixture();
    f.documents.set("A", {
      revision: 3,
      summary: "Tooling",
      memory: baseline,
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession(
          "- Always verify OpenAPI contracts with pnpm contracts:verify.",
          3,
        ),
      },
      pending: {
        stage: "consolidate",
        attempt: 2,
        prompt: JSON.stringify({
          previous: { summary: "Tooling", memory: baseline },
          memory_sections: ["Tooling"],
          extractions: [
            {
              key: sessionKey,
              context_key: "source",
              summary: "Contracts check",
              raw_memory:
                "- Always verify OpenAPI contracts with pnpm contracts:verify.",
            },
          ],
          max_memory_bytes: 200_000,
        }),
      },
    });
    f.respond.mockResolvedValue({
      summary: "Tooling",
      edits: [],
      ops: [
        {
          op: "merge",
          keep: null,
          drop: ["L3#aaaa"],
          merged_text: null,
          target: null,
          reason: null,
          month_key: null,
        },
      ],
    });
    try {
      await f.coordinator.wake("A");
      const doc = f.documents.get("A")!;
      expect(doc.pending).toBeUndefined();
      expect(doc.memory).toContain("- Node >=26.5.0 <27 is required.");
      expect(doc.memory).toContain("## Recent Notes");
      expect(doc.memory).toContain(
        "- Always verify OpenAPI contracts with pnpm contracts:verify.",
      );
      expect(f.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.consolidate_conservative_fallback",
        expect.objectContaining({
          agentId: "A",
          strategy: "append_extractions",
          droppedOpsCount: 1,
        }),
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("purifies bloated extract output on constrained local Pi models to avoid extraction clipping", async () => {
    const f = createTidyupFixture();
    const historySpy = vi.fn(async () => ({
      status: "available" as const,
      snapshot: {
        id: "snap-pi",
        threadId: "thread-pi",
        tailState: "clean" as const,
        recordCount: 1,
      },
      records: [
        {
          ordinal: 1,
          category: "message" as const,
          nativeRecord: { role: "user", text: "Always use pnpm in Linger." },
        },
      ],
    }));
    // Configure local Pi runtime with a constrained 65K context window.
    const host = {
      getGhost: vi.fn(async () => ({
        runtime: {
          type: "local",
          placement: {
            ...OWNER,
            computerId: "computer-1",
            runtimeType: "pi",
          },
        },
      })),
      inspectDebugContextHistory: historySpy,
    } as unknown as AgentMemoryHost;
    const runtimeState = {
      listContexts: async (id?: string) => [
        {
          ref: {
            kind: "meta" as const,
            agent_id: id ?? "A",
            room_id: `room-${id ?? "A"}`,
          },
          context_key: encodeExecutionContextRef({
            kind: "meta",
            agentId: id ?? "A",
            roomId: `room-${id ?? "A"}`,
          }),
          next_input_sequence: "1",
        },
      ],
      getWorkState: vi.fn(async () => ({ has_pending_work: false })),
    } as unknown as TeamHubRuntimeStateClient;
    const respond = vi.fn(async (req: ModelCallRequest) => {
      if (req.schemaName === "memory_extract") {
        const parsed = JSON.parse(req.input) as {
          target_raw_memory_bytes?: number;
          target_session_summary_bytes?: number;
        };
        expect(parsed.target_raw_memory_bytes).toBeLessThanOrEqual(3_500);
        expect(parsed.target_session_summary_bytes).toBeLessThanOrEqual(1_200);
        const bloatedLines = [
          "- Always use pnpm instead of npm in Linger.",
          "- 2026-12-21 PR #1968 commit 9f8a2b1 CI green and merged",
          ...Array.from(
            { length: 60 },
            (_, idx) => `- Verbose trace ${idx}: ${"x".repeat(250)}`,
          ),
        ];
        return {
          session_summary: `Cumulative summary ${"s".repeat(5_000)}`,
          raw_memory: `${bloatedLines.join("\n")}"}</arg_value></tool_call>{`,
        };
      }
      return {
        summary: "Compact summary",
        edits: [
          {
            op: "add",
            heading: "Tooling",
            content: "- Always use pnpm instead of npm in Linger.",
          },
        ],
        ops: [],
      };
    });
    const coordinator = new AgentMemoryCoordinator({
      host,
      runtimeState,
      memory: f.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 65_536,
        call: async (req) => ({ output: await respond(req), model: "pi" }),
      }),
      logger: f.logger,
      canReadHistory: () => true,
      now: () => 1_000,
    });
    try {
      await coordinator.wake("A");
      expect(f.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.tool_call_leak_sanitized",
        expect.objectContaining({ agentId: "A", stage: "extract" }),
      );
      expect(f.logger.log).toHaveBeenCalledWith(
        "info",
        "agent_memory.extract_purified",
        expect.objectContaining({
          agentId: "A",
          dropped_ephemeral_lines: 1,
          capped_to_budget: true,
        }),
      );
      // Because extraction was purified to budget, consolidation never triggered extraction_clipped.
      expect(f.logger.log).not.toHaveBeenCalledWith(
        "warn",
        "agent_memory.extraction_clipped",
        expect.anything(),
      );
    } finally {
      await coordinator.close();
      await f.coordinator.close();
    }
  });

  it("never washes forget targets into wildcard whole-section deletes and redacts tag attributes from sanitizer logs", async () => {
    const f = createTidyupFixture();
    const initialMemory = [
      "## Rules",
      "",
      '* <tool_call>{"x":1}</tool_call>',
      "- Keep rule alpha untouched.",
      "- Keep rule beta untouched.",
      "",
    ].join("\n");
    const sessionKey = "f".repeat(64);
    f.documents.set("A", {
      revision: 2,
      summary: "Rules summary",
      memory: initialMemory,
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession("Forget single protocol test line", 2),
      },
    });
    f.respond.mockResolvedValueOnce({
      summary: 'Rules updated.<tool_call api_key="sk-secret-token-42">{"x":1}',
      edits: [
        {
          op: "forget",
          heading: "Rules",
          // Single-line forget target must NOT be sanitized into `*` (whole-section delete).
          content: '* <tool_call>{"x":1}</tool_call>',
        },
      ],
      ops: [],
    });
    try {
      await f.coordinator.wake("A");
      const doc = f.documents.get("A")!;
      expect(doc.summary).toBe("Rules updated.");
      expect(doc.memory).not.toContain('* <tool_call>{"x":1}</tool_call>');
      // Sibling rules in the same section stayed intact!
      expect(doc.memory).toContain("- Keep rule alpha untouched.");
      expect(doc.memory).toContain("- Keep rule beta untouched.");

      // Also verify even a real chained protocol leak in a forget target `* </arg_value></tool_call>` is NEVER washed to `*`.
      f.documents.set("A", {
        revision: doc.revision,
        summary: doc.summary,
        memory: initialMemory,
        cursors: {},
        sessions: {
          [sessionKey]: waitingSession("Forget malformed target", doc.revision),
        },
      });
      f.respond.mockResolvedValueOnce({
        summary: "Rules kept",
        edits: [
          {
            op: "forget",
            heading: "Rules",
            content: "* </arg_value></tool_call>",
          },
        ],
        ops: [],
      });
      await f.coordinator.wake("A");
      const afterUnclosed = f.documents.get("A")!;
      expect(afterUnclosed.memory).toContain("- Keep rule alpha untouched.");
      expect(afterUnclosed.memory).toContain("- Keep rule beta untouched.");

      // Sanitizer diagnostics recorded only fixed tag name/counts, never the secret attribute.
      const sanitizeCall = f.logger.log.mock.calls.find(
        ([, event]) => event === "agent_memory.tool_call_leak_sanitized",
      );
      expect(sanitizeCall).toBeDefined();
      expect(sanitizeCall![2]).toMatchObject({
        matchedTags: ["tool_call"],
        matchedTagCounts: { tool_call: 1 },
      });
      expect(JSON.stringify(sanitizeCall![2])).not.toContain(
        "sk-secret-token-42",
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("conservative fallback preserves fenced code blocks, avoids duplicate adds, and emits silent_delete_restored", async () => {
    const baseline = [
      "## Governance",
      "",
      "- Always run make check before PRs.",
      "- Never force-push main.",
      "",
      "```bash",
      "pnpm --filter @linger/node-services check",
      "```",
      "",
    ].join("\n");
    const sessionKey = "1".repeat(64);
    const f = createTidyupFixture();
    f.documents.set("A", {
      revision: 5,
      summary: "Governance index",
      memory: baseline,
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession("- Pin GOTOOLCHAIN=go1.26.5.", 5),
      },
      pending: {
        stage: "consolidate",
        attempt: 2,
        prompt: JSON.stringify({
          previous: { summary: "Governance index", memory: baseline },
          memory_sections: ["Governance"],
          extractions: [
            {
              key: sessionKey,
              context_key: "source",
              summary: "Go toolchain",
              raw_memory: "- Pin GOTOOLCHAIN=go1.26.5.",
            },
          ],
          max_memory_bytes: 200_000,
        }),
      },
    });
    // Final attempt sends a lossy `replace` dropping both `- Never force-push main.`
    // and the fenced bash block, duplicate `add`s repeating the same rule, and bad ops.
    f.respond.mockResolvedValue({
      summary: "Updated governance",
      edits: [
        {
          op: "replace",
          heading: "Governance",
          content:
            "- Always run make check before PRs.\n- Pin GOTOOLCHAIN=go1.26.5.",
        },
        {
          op: "add",
          heading: "Governance",
          content: "- Pin GOTOOLCHAIN=go1.26.5.",
        },
        {
          op: "add",
          heading: "Governance",
          content: "- Pin GOTOOLCHAIN=go1.26.5.",
        },
      ],
      ops: [
        {
          op: "retire",
          keep: "L3#0000",
          drop: ["L3#0000"],
          merged_text: "bad",
          target: "L3#0000",
          reason: "stale",
          month_key: null,
        },
      ],
    });
    try {
      await f.coordinator.wake("A");
      const doc = f.documents.get("A")!;
      // Fenced code block and omitted ordinary rule survived intact.
      expect(doc.memory).toContain("```bash");
      expect(doc.memory).toContain("pnpm --filter @linger/node-services check");
      expect(doc.memory).toContain("- Never force-push main.");
      // New rule appears exactly once (not duplicated 2x/3x).
      expect(doc.memory.match(/- Pin GOTOOLCHAIN=go1\.26\.5\./gu)).toHaveLength(
        1,
      );
      // Silent delete restoration telemetry was emitted.
      expect(f.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.silent_delete_restored",
        expect.objectContaining({
          agentId: "A",
          restoredCount: 1,
        }),
      );
    } finally {
      await f.coordinator.close();
    }
  });

  it("preserves unconsumed candidates on 36-byte headroom and rejects zero-progress fallback without clearing sessions", async () => {
    // 1. 65,536-token window -> memoryLimit = 24,576 bytes. Build a baseline
    //    leaving exactly 36 bytes of headroom with two waiting candidates.
    const memoryLimit = 24_576;
    const prefix = "## Recent Notes\n\n- Existing baseline ";
    const suffix = "\n";
    const padLen =
      memoryLimit -
      36 -
      Buffer.byteLength(prefix, "utf8") -
      Buffer.byteLength(suffix, "utf8");
    const baseline = `${prefix}${"x".repeat(padLen)}${suffix}`;
    expect(Buffer.byteLength(baseline, "utf8")).toBe(memoryLimit - 36);

    const key1 = "2".repeat(64);
    const key2 = "3".repeat(64);
    const cand1 = "- Short fact alpha"; // fits inside 36 bytes
    const cand2 = "- Second durable candidate that exceeds remaining 36 bytes";

    const fPartial = createTidyupFixture();
    const partialCoordinator = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "codex",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: fPartial.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 65_536,
        call: async (req) => {
          const out = {
            summary: "Full memory",
            edits: [],
            ops: [
              {
                op: "merge",
                keep: null,
                drop: ["L3#aaaa"],
                merged_text: null,
                target: null,
                reason: null,
                month_key: null,
              },
            ],
          };
          const problem = await req.validate?.(out);
          throw new ModelCallError("invalid_output", problem ?? "bad ops");
        },
      }),
      logger: fPartial.logger,
      canReadHistory: () => false,
      now: () => 1_000,
    });
    fPartial.documents.set("A", {
      revision: 4,
      summary: "Near-full summary",
      memory: baseline,
      cursors: {},
      sessions: {
        [key1]: waitingSession(cand1, 4),
        [key2]: waitingSession(cand2, 5),
      },
      pending: {
        stage: "consolidate",
        attempt: 2,
        prompt: JSON.stringify({
          previous: { summary: "Near-full summary", memory: baseline },
          memory_sections: ["Recent Notes"],
          extractions: [
            {
              key: key1,
              context_key: "source",
              summary: "s1",
              raw_memory: cand1,
            },
            {
              key: key2,
              context_key: "source",
              summary: "s2",
              raw_memory: cand2,
            },
          ],
          max_memory_bytes: memoryLimit,
        }),
      },
    });
    try {
      await partialCoordinator.wake("A");
      const doc = fPartial.documents.get("A")!;
      expect(Buffer.byteLength(doc.memory, "utf8")).toBeLessThanOrEqual(
        memoryLimit,
      );
      // Candidate 1 was safely appended; session 1 cleared.
      expect(doc.memory).toContain(cand1);
      expect(doc.sessions[key1]!.raw_memory).toBe("");
      // Candidate 2 did NOT fit -> MUST remain intact in session 2!
      expect(doc.memory).not.toContain(cand2);
      expect(doc.sessions[key2]!.raw_memory).toBe(cand2);
      expect(doc.pending).toBeUndefined();
    } finally {
      await partialCoordinator.close();
      await fPartial.coordinator.close();
    }

    // 2. Zero-progress fallback (edits echo only existing lines, extractions cannot fit)
    //    must reject the batch and NEVER clear waiting candidates.
    const fullBaseline = `${prefix}${"x".repeat(padLen + 35)}${suffix}`; // only 1 byte left
    const fZero = createTidyupFixture();
    const zeroCoordinator = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "codex",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: fZero.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 65_536,
        call: async (req) => {
          const out = {
            summary: "No progress",
            edits: [
              {
                op: "replace",
                heading: "Recent Notes",
                content: `- Existing baseline ${"x".repeat(padLen + 35)}`,
              },
            ],
            ops: [
              {
                op: "merge",
                keep: null,
                drop: ["L3#aaaa"],
                merged_text: null,
                target: null,
                reason: null,
                month_key: null,
              },
            ],
          };
          const problem = await req.validate?.(out);
          throw new ModelCallError("invalid_output", problem ?? "bad ops");
        },
      }),
      logger: fZero.logger,
      canReadHistory: () => false,
      now: () => 1_000,
    });
    fZero.documents.set("A", {
      revision: 4,
      summary: "Full summary",
      memory: fullBaseline,
      cursors: {},
      sessions: {
        [key2]: waitingSession(cand2, 5),
      },
      pending: {
        stage: "consolidate",
        attempt: 2,
        prompt: JSON.stringify({
          previous: { summary: "Full summary", memory: fullBaseline },
          memory_sections: ["Recent Notes"],
          extractions: [
            {
              key: key2,
              context_key: "source",
              summary: "s2",
              raw_memory: cand2,
            },
          ],
          max_memory_bytes: memoryLimit,
        }),
      },
    });
    try {
      await zeroCoordinator.wake("A");
      const doc = fZero.documents.get("A")!;
      // Zero progress -> candidate was NOT cleared and fallback was NOT logged.
      expect(doc.sessions[key2]!.raw_memory).toBe(cand2);
      expect(doc.pending?.attempt).toBe(3);
      expect(fZero.logger.log).not.toHaveBeenCalledWith(
        "warn",
        "agent_memory.consolidate_conservative_fallback",
        expect.anything(),
      );
    } finally {
      await zeroCoordinator.close();
      await fZero.coordinator.close();
    }
  });

  it("handles 4096-token windows without empty raw_memory sends and preserves candidates when budget cannot fit", async () => {
    const sessionKey = "4".repeat(64);
    const candidateText = "- Always run pnpm typecheck before opening a PR.";
    const f4k = createTidyupFixture();
    const sentInputs: string[] = [];
    const coord4k = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "pi",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: f4k.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 4_096,
        call: async (req) => {
          sentInputs.push(req.input);
          return {
            output: {
              summary: "Tooling",
              edits: [
                {
                  op: "add",
                  heading: "Tooling",
                  content: candidateText,
                },
              ],
              ops: [],
            },
            model: "local-4k",
          };
        },
      }),
      logger: f4k.logger,
      canReadHistory: () => false,
      now: () => 1_000,
    });
    f4k.documents.set("A", {
      revision: 1,
      summary: "",
      memory: "",
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession(candidateText, 1),
      },
    });
    try {
      await coord4k.wake("A");
      expect(sentInputs).toHaveLength(1);
      const payload = JSON.parse(sentInputs[0]!) as {
        extractions: { raw_memory: string }[];
      };
      // Non-empty raw_memory was sent inside the 4096-token (3072-byte) budget.
      expect(payload.extractions[0]!.raw_memory).toBe(candidateText);
      expect(f4k.documents.get("A")!.memory).toContain(candidateText);
      expect(f4k.documents.get("A")!.sessions[sessionKey]!.raw_memory).toBe("");
    } finally {
      await coord4k.close();
      await f4k.coordinator.close();
    }

    // Extreme tiny window where overhead exceeds budget -> MUST NOT send empty
    // raw_memory and MUST preserve the original waiting candidate intact.
    const fStarved = createTidyupFixture();
    const starvedCall = vi.fn();
    const coordStarved = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "pi",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: fStarved.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 2_048,
        call: starvedCall,
      }),
      logger: fStarved.logger,
      canReadHistory: () => false,
      now: () => 1_000,
    });
    fStarved.documents.set("A", {
      revision: 1,
      summary: "",
      memory: "",
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession(candidateText, 1),
      },
    });
    try {
      await coordStarved.wake("A");
      expect(starvedCall).not.toHaveBeenCalled();
      expect(
        fStarved.documents.get("A")!.sessions[sessionKey]!.raw_memory,
      ).toBe(candidateText);
      expect(fStarved.documents.get("A")!.pending).toBeUndefined();
      expect(fStarved.logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.consolidate_budget_insufficient",
        expect.objectContaining({ agentId: "A", session_id: sessionKey }),
      );
    } finally {
      await coordStarved.close();
      await fStarved.coordinator.close();
    }
  });

  it("does not apply constrained extract caps or lossy filtering to large-window Pi models", async () => {
    const f = createTidyupFixture();
    const permanentLine =
      "- 2026-12-20 PR #1900: Linger repo requires Node >=26.5.0 <27";
    const largeExtractRaw = [
      permanentLine,
      ...Array.from(
        { length: 20 },
        (_, i) => `- Detailed decision ${i}: ${"d".repeat(220)}`,
      ),
    ].join("\n");
    const host = {
      getGhost: vi.fn(async () => ({
        runtime: {
          type: "local",
          placement: {
            ...OWNER,
            computerId: "computer-1",
            runtimeType: "pi",
          },
        },
      })),
      inspectDebugContextHistory: vi.fn(async () => ({
        status: "available" as const,
        snapshot: {
          id: "snap-large-pi",
          threadId: "thread-large-pi",
          tailState: "clean" as const,
          recordCount: 1,
        },
        records: [
          {
            ordinal: 1,
            category: "message" as const,
            nativeRecord: { role: "user", text: permanentLine },
          },
        ],
      })),
    } as unknown as AgentMemoryHost;
    const runtimeState = {
      listContexts: async (id?: string) => [
        {
          ref: {
            kind: "meta" as const,
            agent_id: id ?? "A",
            room_id: `room-${id ?? "A"}`,
          },
          context_key: encodeExecutionContextRef({
            kind: "meta",
            agentId: id ?? "A",
            roomId: `room-${id ?? "A"}`,
          }),
          next_input_sequence: "1",
        },
      ],
      getWorkState: vi.fn(async () => ({ has_pending_work: false })),
    } as unknown as TeamHubRuntimeStateClient;
    let extractInput: Record<string, unknown> | undefined;
    const coordinator = new AgentMemoryCoordinator({
      host,
      runtimeState,
      memory: f.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 200_000,
        call: async (req) => {
          if (req.schemaName === "memory_extract") {
            extractInput = JSON.parse(req.input) as Record<string, unknown>;
            return {
              output: {
                session_summary: "Large summary " + "s".repeat(2_000),
                raw_memory: largeExtractRaw,
              },
              model: "pi-claude-sonnet",
            };
          }
          return {
            output: {
              summary: "Consolidated",
              edits: [
                { op: "add", heading: "Decisions", content: permanentLine },
              ],
              ops: [],
            },
            model: "pi-claude-sonnet",
          };
        },
      }),
      logger: f.logger,
      canReadHistory: () => true,
      now: () => 1_000,
    });
    try {
      // Run extract-only pass (10 runs) so we can inspect the exact persisted session extraction.
      for (let i = 0; i < 10; i += 1) {
        await coordinator.recordRun("A");
      }
      expect(extractInput).toBeDefined();
      expect(extractInput).not.toHaveProperty("target_raw_memory_bytes");
      expect(extractInput).not.toHaveProperty("target_session_summary_bytes");
      expect(extractInput).not.toHaveProperty("target_raw_memory_max_bullets");
      const sessions = Object.values(f.documents.get("A")!.sessions);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.raw_memory).toBe(largeExtractRaw);
      expect(sessions[0]!.raw_memory).toContain(permanentLine);
    } finally {
      await coordinator.close();
      await f.coordinator.close();
    }
  });

  it("retains uncovered dual-session candidates and preserves cross-section identical rules and section indentation in fallback", async () => {
    const baseline = [
      "## Notes",
      "",
      "    const a = 4;",
      "",
      "## Staging",
      "",
      "- Deploy requires manual approval.",
      "",
    ].join("\n");
    const keyA = "a".repeat(64);
    const keyB = "b".repeat(64);
    const f = createTidyupFixture();
    f.documents.set("A", {
      revision: 6,
      summary: "Dual session index",
      memory: baseline,
      cursors: {},
      sessions: {
        [keyA]: waitingSession("- fact1\n- fact2", 6),
        [keyB]: waitingSession("- Use Go modules", 7),
      },
      pending: {
        stage: "consolidate",
        attempt: 2,
        prompt: JSON.stringify({
          previous: { summary: "Dual session index", memory: baseline },
          memory_sections: ["Notes", "Staging"],
          extractions: [
            {
              key: keyA,
              context_key: "source-a",
              summary: "sa",
              raw_memory: "- fact1\n- fact2",
            },
            {
              key: keyB,
              context_key: "source-b",
              summary: "sb",
              raw_memory: "- Use Go modules",
            },
          ],
          max_memory_bytes: 200_000,
        }),
      },
    });
    // Model fails 3 times with merge.keep=null, writes ONLY fact1 into Notes
    // (omitting fact2 from A and all of B), and adds the same staging rule under Production.
    f.respond.mockResolvedValue({
      summary: "Dual session updated",
      edits: [
        {
          op: "replace",
          heading: "Notes",
          content: "- fact1",
        },
        {
          op: "add",
          heading: "Production",
          content: "- Deploy requires manual approval.",
        },
      ],
      ops: [
        {
          op: "merge",
          keep: null,
          drop: ["L3#aaaa"],
          merged_text: null,
          target: null,
          reason: null,
          month_key: null,
        },
      ],
    });
    try {
      await f.coordinator.wake("A");
      const doc = f.documents.get("A")!;
      // Leading 4-space indentation in existing section Notes stayed verbatim!
      expect(doc.memory).toContain("## Notes\n\n    const a = 4;\n- fact1");
      // Identical rule under Production was NOT falsely deduplicated against Staging!
      expect(doc.memory).toContain(
        "## Staging\n\n- Deploy requires manual approval.",
      );
      expect(doc.memory).toContain(
        "## Production\n\n- Deploy requires manual approval.",
      );
      // Session A kept uncovered fact2; Session B kept uncovered Use Go modules!
      expect(doc.sessions[keyA]!.raw_memory).toBe("- fact2");
      expect(doc.sessions[keyB]!.raw_memory).toBe("- Use Go modules");
    } finally {
      await f.coordinator.close();
    }
  });

  it("slices oversized fenced code blocks cleanly under 4096-token windows and never wedges across 5 wakes on bad ops", async () => {
    const fenced60 = [
      "```ts",
      ...Array.from({ length: 60 }, () => "const n=11;"),
      "```",
    ].join("\n");
    const sessionKey = "c".repeat(64);
    const f = createTidyupFixture();
    const sentRawSlices: string[] = [];
    const coord = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "pi",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: f.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 4_096,
        call: async (req) => {
          const parsed = JSON.parse(req.input) as {
            extractions: { raw_memory: string }[];
          };
          sentRawSlices.push(parsed.extractions[0]!.raw_memory);
          const out = {
            summary: "Bad ops",
            edits: [],
            ops: [
              {
                op: "merge",
                keep: null,
                drop: ["L3#aaaa"],
                merged_text: null,
                target: null,
                reason: null,
                month_key: null,
              },
            ],
          };
          const problem = await req.validate?.(out);
          throw new ModelCallError("invalid_output", problem ?? "bad ops");
        },
      }),
      logger: f.logger,
      canReadHistory: () => false,
      now: () => 1_000,
    });
    f.documents.set("A", {
      revision: 8,
      summary: "",
      memory: "## Code\n\n- Keep examples.\n",
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession(fenced60, 8),
      },
    });
    try {
      for (let i = 0; i < 5; i += 1) {
        await coord.wake("A");
      }
      // Every sent slice had a properly closed fenced block.
      expect(sentRawSlices.length).toBeGreaterThan(0);
      for (const slice of sentRawSlices) {
        expect(slice.startsWith("```ts\n")).toBe(true);
        expect(slice.endsWith("\n```")).toBe(true);
      }
      const doc = f.documents.get("A")!;
      // Revision advanced cleanly (never wedged at revision=8, attempt=2).
      expect(doc.revision).toBeGreaterThan(8);
      expect(doc.pending?.attempt ?? 0).not.toBe(2);
    } finally {
      await coord.close();
      await f.coordinator.close();
    }
  });

  it("fits first extraction under 4096-token window with 7 small sections without starving and preserves indented remainders", async () => {
    const sevenSections = Array.from(
      { length: 7 },
      (_, idx) => `## Section ${idx + 1}\n\n- Short item ${idx + 1}.`,
    ).join("\n\n");
    const candidate = "- Keep pnpm lockfile clean.";
    const sessionKey = "d".repeat(64);
    const f = createTidyupFixture();
    const sentInputs: string[] = [];
    const coord = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "pi",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: f.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 4_096,
        call: async (req) => {
          sentInputs.push(req.input);
          return {
            output: {
              summary: "Updated",
              edits: [
                {
                  op: "replace",
                  heading: "Section 1",
                  content: `- Short item 1.\n${candidate}`,
                },
              ],
              ops: [],
            },
            model: "local-4k",
          };
        },
      }),
      logger: f.logger,
      canReadHistory: () => false,
      now: () => 1_000,
    });
    f.documents.set("A", {
      revision: 2,
      summary: "Seven sections",
      memory: `${sevenSections}\n`,
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession(candidate, 2),
      },
    });
    try {
      await coord.wake("A");
      expect(sentInputs).toHaveLength(1);
      const parsed = JSON.parse(sentInputs[0]!) as {
        extractions: { raw_memory: string }[];
      };
      expect(parsed.extractions[0]!.raw_memory).toBe(candidate);
      expect(f.documents.get("A")!.memory).toContain(candidate);
      expect(f.documents.get("A")!.sessions[sessionKey]!.raw_memory).toBe("");
    } finally {
      await coord.close();
      await f.coordinator.close();
    }

    // Also verify indented remaining raw_memory keeps exact leading indentation
    // without inserting stray blank lines or calling trimStart on split/fallback.
    const indentedSessionKey = "e".repeat(64);
    const fIndent = createTidyupFixture();
    let callNum = 0;
    let firstSentRaw = "";
    const coordIndent = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "pi",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: fIndent.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 4_096,
        call: async (req) => {
          callNum += 1;
          if (callNum === 1) {
            const parsed = JSON.parse(req.input) as {
              extractions: { raw_memory: string }[];
            };
            firstSentRaw = parsed.extractions[0]!.raw_memory;
            return {
              output: {
                summary: "Part 1",
                edits: [{ op: "add", heading: "Notes", content: "- Alpha" }],
                ops: [],
              },
              model: "local-4k",
            };
          }
          throw new ModelCallError("computer_offline", "pause before part 2");
        },
      }),
      logger: fIndent.logger,
      canReadHistory: () => false,
      now: () => 1_000,
    });
    const indentedLines = Array.from(
      { length: 40 },
      (_, idx) => `    const line${idx} = ${idx};`,
    ).join("\n");
    fIndent.documents.set("A", {
      revision: 1,
      summary: "",
      memory: "",
      cursors: {},
      sessions: {
        [indentedSessionKey]: waitingSession(indentedLines, 1),
      },
    });
    try {
      await coordIndent.wake("A");
      const remaining =
        fIndent.documents.get("A")!.sessions[indentedSessionKey]!.raw_memory;
      expect(firstSentRaw.length).toBeGreaterThan(0);
      expect(remaining.length).toBeGreaterThan(0);
      // Remaining indented line kept its exact 4-space leading indentation (no trimStart!).
      expect(remaining.startsWith("    const line")).toBe(true);
      expect(`${firstSentRaw}\n${remaining}`).toBe(indentedLines);
    } finally {
      await coordIndent.close();
      await fIndent.coordinator.close();
    }
  });

  it("does not hard-clip high-quality 7 KB extractions on 128K cloud windows (128,000 / 131,072)", async () => {
    for (const windowTokens of [128_000, 131_072]) {
      const f = createTidyupFixture();
      const qualityRaw = Array.from(
        { length: 30 },
        (_, i) => `- Architectural decision ${i}: ${"q".repeat(220)}`,
      ).join("\n");
      expect(Buffer.byteLength(qualityRaw, "utf8")).toBeGreaterThan(7_100);
      const host = {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "codex",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(async () => ({
          status: "available" as const,
          snapshot: {
            id: `snap-${windowTokens}`,
            threadId: `thread-${windowTokens}`,
            tailState: "clean" as const,
            recordCount: 1,
          },
          records: [
            {
              ordinal: 1,
              category: "message" as const,
              nativeRecord: { role: "user", text: "Record all 28 decisions." },
            },
          ],
        })),
      } as unknown as AgentMemoryHost;
      const runtimeState = {
        listContexts: async (id?: string) => [
          {
            ref: {
              kind: "meta" as const,
              agent_id: id ?? "A",
              room_id: `room-${id ?? "A"}`,
            },
            context_key: encodeExecutionContextRef({
              kind: "meta",
              agentId: id ?? "A",
              roomId: `room-${id ?? "A"}`,
            }),
            next_input_sequence: "1",
          },
        ],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient;
      let extractInput: Record<string, unknown> | undefined;
      const coord = new AgentMemoryCoordinator({
        host,
        runtimeState,
        memory: f.memory,
        modelCall: stubModelCall({
          contextWindow: async () => windowTokens,
          call: async (req) => {
            extractInput = JSON.parse(req.input) as Record<string, unknown>;
            return {
              output: {
                session_summary: "Cumulative summary",
                raw_memory: qualityRaw,
              },
              model: "cloud-128k",
            };
          },
        }),
        logger: f.logger,
        canReadHistory: () => true,
        now: () => 1_000,
      });
      try {
        for (let i = 0; i < 10; i += 1) {
          await coord.recordRun("A");
        }
        expect(extractInput).not.toHaveProperty("target_raw_memory_bytes");
        const sessions = Object.values(f.documents.get("A")!.sessions);
        expect(sessions[0]!.raw_memory).toBe(qualityRaw);
      } finally {
        await coord.close();
        await f.coordinator.close();
      }
    }
  });

  it("preserves ## section headings on unconsumed candidates across two fallback rounds and Strategy 2 overflow", () => {
    // P1-1: `staging` already contains `Require two approvals`; candidate under
    // `## production` contains both `Require two approvals` and `Block direct publish`.
    // Round 1 (`safe_edits_only`) persists only `Block direct publish`; the unconsumed
    // remainder MUST retain `## production` so Round 2 writes `Require two approvals`
    // under `## production` instead of matching `## staging` globally and dropping it.
    const initialMemory = [
      "## staging",
      "",
      "- Require two approvals",
      "",
    ].join("\n");
    const prodCandidate = [
      "## production",
      "- Require two approvals",
      "- Block direct publish",
    ].join("\n");
    const round1 = salvageConservativeConsolidate({
      previous: initialMemory,
      previousSummary: "Initial",
      candidate: {
        summary: "Partial production edit",
        edits: [
          {
            op: "add",
            heading: "production",
            content: "- Block direct publish",
          },
        ],
        ops: [
          {
            op: "merge",
            keep: null,
            drop: [],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(initialMemory),
        evidenceTexts: [prodCandidate],
        rawMemoryTexts: [prodCandidate],
        extractions: [{ key: "sess_prod", rawMemory: prodCandidate }],
      },
      retiredEntries: undefined,
      memoryLimit: 24_576,
      nowMs: 1_000,
    });
    expect(round1).toBeDefined();
    expect(round1!.strategy).toBe("safe_edits_only");
    expect(round1!.hasUnconsumedCandidates).toBe(true);
    expect(round1!.unconsumedBySession?.get("sess_prod")).toBe(
      "## production\n- Require two approvals",
    );

    const remainingAfterRound1 = round1!.unconsumedBySession!.get("sess_prod")!;
    const round2 = salvageConservativeConsolidate({
      previous: round1!.markdown,
      previousSummary: round1!.summary,
      candidate: {
        summary: "Broken ops only",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: null,
            drop: [],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(round1!.markdown),
        evidenceTexts: [remainingAfterRound1],
        rawMemoryTexts: [remainingAfterRound1],
        extractions: [{ key: "sess_prod", rawMemory: remainingAfterRound1 }],
      },
      retiredEntries: undefined,
      memoryLimit: 24_576,
      nowMs: 2_000,
    });
    expect(round2).toBeDefined();
    expect(round2!.strategy).toBe("append_extractions");
    expect(round2!.hasUnconsumedCandidates).toBe(false);
    expect(round2!.unconsumedBySession?.get("sess_prod")).toBe("");
    // Both `staging` and `production` now have `Require two approvals`.
    const prodSectionStart = round2!.markdown.indexOf("## production");
    expect(prodSectionStart).toBeGreaterThan(-1);
    const prodBody = round2!.markdown.slice(prodSectionStart);
    expect(prodBody).toContain("- Block direct publish");
    expect(prodBody).toContain("- Require two approvals");

    // Strategy 2 budget overflow must ALSO preserve `## production` on unconsumed items.
    const overflowCandidate = [
      "## production",
      "- Rule one fits",
      "- Rule two overflows tight memory limit for production",
    ].join("\n");
    const overflowLimit =
      Buffer.byteLength(initialMemory, "utf8") +
      Buffer.byteLength("\n## production\n\n- Rule one fits\n", "utf8") +
      8;
    const overflowRes = salvageConservativeConsolidate({
      previous: initialMemory,
      previousSummary: "Initial",
      candidate: { summary: "Broken", edits: [], ops: [] },
      promptMeta: {
        baseMemorySha256: sha256Hex(initialMemory),
        evidenceTexts: [overflowCandidate],
        rawMemoryTexts: [overflowCandidate],
        extractions: [{ key: "sess_ov", rawMemory: overflowCandidate }],
      },
      retiredEntries: undefined,
      memoryLimit: overflowLimit,
      nowMs: 3_000,
    });
    expect(overflowRes).toBeDefined();
    expect(overflowRes!.strategy).toBe("append_extractions");
    expect(overflowRes!.hasUnconsumedCandidates).toBe(true);
    expect(overflowRes!.unconsumedBySession?.get("sess_ov")).toBe(
      "## production\n- Rule two overflows tight memory limit for production",
    );
  });

  it("preserves unsent tail and trailing permanent rule for leading-blank-line long fences in normal and fallback paths", async () => {
    // P1-2: leading `\n~~~sh\n` + 45 echo lines + closing `~~~` + `[permanent]` rule
    // under a 4096-token window must never drop lines 25..45 or the permanent rule.
    const longLeadingNewlineFence = [
      "",
      "~~~sh",
      ...Array.from(
        { length: 45 },
        (_, i) => `echo "step_${String(i + 1).padStart(2, "0")}"`,
      ),
      "~~~",
      "[permanent] Never release drafts",
    ].join("\n");

    // 1. Normal add path across multiple slices until fully drained.
    {
      const f = createTidyupFixture();
      const sessionKey = "f".repeat(64);
      let callCount = 0;
      const coord = new AgentMemoryCoordinator({
        host: {
          getGhost: vi.fn(async () => ({
            runtime: {
              type: "local",
              placement: {
                ...OWNER,
                computerId: "computer-1",
                runtimeType: "pi",
              },
            },
          })),
          inspectDebugContextHistory: vi.fn(),
        } as unknown as AgentMemoryHost,
        runtimeState: {
          listContexts: async () => [],
          getWorkState: vi.fn(async () => ({ has_pending_work: false })),
        } as unknown as TeamHubRuntimeStateClient,
        memory: f.memory,
        modelCall: stubModelCall({
          contextWindow: async () => 4_096,
          call: async (req) => {
            callCount += 1;
            const parsed = JSON.parse(req.input) as {
              extractions: { raw_memory: string }[];
            };
            const slice = parsed.extractions[0]!.raw_memory;
            // Internal `_slice_meta` must be stripped before reaching the LLM.
            expect(parsed).not.toHaveProperty("_slice_meta");
            return {
              output: {
                summary: `Part ${callCount}`,
                edits: [
                  {
                    op: "add",
                    heading: `Part ${callCount}`,
                    content: slice,
                  },
                ],
                ops: [],
              },
              model: "local-4k",
            };
          },
        }),
        logger: f.logger,
        canReadHistory: () => false,
        now: () => 1_000,
      });
      f.documents.set("A", {
        revision: 1,
        summary: "",
        memory: "",
        cursors: {},
        sessions: {
          [sessionKey]: waitingSession(longLeadingNewlineFence, 1),
        },
      });
      try {
        await coord.wake("A");
        expect(callCount).toBeGreaterThanOrEqual(2);
        const finalDoc = f.documents.get("A")!;
        expect(finalDoc.sessions[sessionKey]!.raw_memory).toBe("");
        expect(finalDoc.memory).toContain('echo "step_01"');
        expect(finalDoc.memory).toContain('echo "step_45"');
        expect(finalDoc.memory).toContain("[permanent] Never release drafts");
      } finally {
        await coord.close();
        await f.coordinator.close();
      }
    }

    // 2. Conservative fallback path: invalid ops on every attempt must preserve
    //    the unsent remainder (lines 25..45 + permanent rule) rather than clearing it.
    {
      const f = createTidyupFixture();
      const sessionKey = "g".repeat(64);
      let nowMs = 1_000;
      const coord = new AgentMemoryCoordinator({
        host: {
          getGhost: vi.fn(async () => ({
            runtime: {
              type: "local",
              placement: {
                ...OWNER,
                computerId: "computer-1",
                runtimeType: "pi",
              },
            },
          })),
          inspectDebugContextHistory: vi.fn(),
        } as unknown as AgentMemoryHost,
        runtimeState: {
          listContexts: async () => [],
          getWorkState: vi.fn(async () => ({ has_pending_work: false })),
        } as unknown as TeamHubRuntimeStateClient,
        memory: f.memory,
        modelCall: stubModelCall({
          contextWindow: async () => 4_096,
          call: async (req) => {
            const bad = {
              summary: "Broken",
              edits: [],
              ops: [
                {
                  op: "merge",
                  keep: null,
                  drop: [],
                  merged_text: null,
                  target: null,
                  reason: null,
                  month_key: null,
                },
              ],
            };
            const err = await req.validate?.(bad);
            throw new ModelCallError("invalid_output", err ?? "invalid");
          },
        }),
        logger: f.logger,
        canReadHistory: () => false,
        now: () => nowMs,
      });
      f.documents.set("A", {
        revision: 1,
        summary: "",
        memory: "",
        cursors: {},
        sessions: {
          [sessionKey]: waitingSession(longLeadingNewlineFence, 1),
        },
      });
      try {
        // First 3 wakes (advancing past retry backoff) trigger fallback for slice 1.
        for (let i = 0; i < 3; i += 1) {
          nowMs += 2 * 60 * 60_000;
          await coord.wake("A");
        }
        const midRemaining =
          f.documents.get("A")!.sessions[sessionKey]!.raw_memory;
        expect(midRemaining.length).toBeGreaterThan(0);
        expect(midRemaining).toContain('echo "step_45"');
        expect(midRemaining).toContain("[permanent] Never release drafts");

        // Additional wakes drain the remaining slices all the way to the permanent rule.
        for (let w = 0; w < 15; w += 1) {
          if (!f.documents.get("A")!.sessions[sessionKey]!.raw_memory) break;
          nowMs += 2 * 60 * 60_000;
          await coord.wake("A");
        }
        const finalDoc = f.documents.get("A")!;
        expect(finalDoc.sessions[sessionKey]!.raw_memory).toBe("");
        expect(finalDoc.memory).toContain('echo "step_01"');
        expect(finalDoc.memory).toContain('echo "step_45"');
        expect(finalDoc.memory).toContain("[permanent] Never release drafts");
      } finally {
        await coord.close();
        await f.coordinator.close();
      }
    }
  });

  it("rejoins mid-line split unconsumed remainders without inserting a phantom newline (P2-1)", async () => {
    const f = createTidyupFixture();
    const sessionKey = "h".repeat(64);
    const firstLine = "- Keep rule 1"; // 13 chars
    const longSecondLine = `- ${"x".repeat(1_134)}`; // 1,136 chars
    const fullCandidate = `${firstLine}\n${longSecondLine}`; // 1,150 chars total
    expect(fullCandidate.length).toBe(1_150);
    expect(longSecondLine.length).toBe(1_136);
    let nowMs = 1_000;

    const coord = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => ({
          runtime: {
            type: "local",
            placement: {
              ...OWNER,
              computerId: "computer-1",
              runtimeType: "pi",
            },
          },
        })),
        inspectDebugContextHistory: vi.fn(),
      } as unknown as AgentMemoryHost,
      runtimeState: {
        listContexts: async () => [],
        getWorkState: vi.fn(async () => ({ has_pending_work: false })),
      } as unknown as TeamHubRuntimeStateClient,
      memory: f.memory,
      modelCall: stubModelCall({
        contextWindow: async () => 4_096,
        call: async (req) => {
          // Return safe edit consuming ONLY `firstLine` + broken op so
          // conservative fallback Strategy 1 leaves the mid-line-sliced
          // prefix of `longSecondLine` in `unconsumedBySession`.
          const bad = {
            summary: "Partial",
            edits: [{ op: "add", heading: "Rules", content: firstLine }],
            ops: [
              {
                op: "merge",
                keep: null,
                drop: [],
                merged_text: null,
                target: null,
                reason: null,
                month_key: null,
              },
            ],
          };
          const err = await req.validate?.(bad);
          throw new ModelCallError("invalid_output", err ?? "invalid");
        },
      }),
      logger: f.logger,
      canReadHistory: () => false,
      now: () => nowMs,
    });
    f.documents.set("A", {
      revision: 1,
      summary: "",
      memory: "",
      cursors: {},
      sessions: {
        [sessionKey]: waitingSession(fullCandidate, 1),
      },
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        nowMs += 2 * 60 * 60_000;
        await coord.wake("A");
      }
      const doc = f.documents.get("A")!;
      expect(doc.memory).toContain(firstLine);
      const remaining = doc.sessions[sessionKey]!.raw_memory;
      // Exact 1,136-char match with zero phantom newline inserted at the split offset.
      expect(remaining.length).toBe(1_136);
      expect(remaining).toBe(longSecondLine);
    } finally {
      await coord.close();
      await f.coordinator.close();
    }
  });

  it("does not let an unslicable first session starve subsequent fittable sessions and shortens oversized fence headers (P2-3)", async () => {
    // Case A: Session 1 starts with `~~~sh\n` + 270 leading spaces + `echo hi\n~~~`
    // (unslicable body under a tight 4096 window); Session 2 has a short durable
    // rule that fits easily. Session 2 MUST be consolidated instead of 0 calls.
    {
      const f = createTidyupFixture();
      const s1 = "1".repeat(64);
      const s2 = "2".repeat(64);
      const unslicableFence = `~~~sh\n${" ".repeat(270)}echo hi\n~~~`;
      const shortRule = "- Always run vitest before push.";
      const calledSessionKeys: string[] = [];
      const coord = new AgentMemoryCoordinator({
        host: {
          getGhost: vi.fn(async () => ({
            runtime: {
              type: "local",
              placement: {
                ...OWNER,
                computerId: "computer-1",
                runtimeType: "pi",
              },
            },
          })),
          inspectDebugContextHistory: vi.fn(),
        } as unknown as AgentMemoryHost,
        runtimeState: {
          listContexts: async () => [],
          getWorkState: vi.fn(async () => ({ has_pending_work: false })),
        } as unknown as TeamHubRuntimeStateClient,
        memory: f.memory,
        modelCall: stubModelCall({
          contextWindow: async () => 4_096,
          call: async (req) => {
            const parsed = JSON.parse(req.input) as {
              extractions: { key: string; raw_memory: string }[];
            };
            calledSessionKeys.push(...parsed.extractions.map((e) => e.key));
            return {
              output: {
                summary: "Consolidated session 2",
                edits: [{ op: "add", heading: "Testing", content: shortRule }],
                ops: [],
              },
              model: "local-4k",
            };
          },
        }),
        logger: f.logger,
        canReadHistory: () => false,
        now: () => 1_000,
      });
      f.documents.set("A", {
        revision: 2,
        summary: "",
        memory: "",
        cursors: {},
        sessions: {
          [s1]: waitingSession(unslicableFence, 1),
          [s2]: waitingSession(shortRule, 2),
        },
      });
      try {
        await coord.wake("A");
        expect(calledSessionKeys).toEqual([s2]);
        const doc = f.documents.get("A")!;
        expect(doc.memory).toContain(shortRule);
        expect(doc.sessions[s2]!.raw_memory).toBe("");
        // Unfittable session 1 stays intact (never wiped).
        expect(doc.sessions[s1]!.raw_memory).toBe(unslicableFence);
      } finally {
        await coord.close();
        await f.coordinator.close();
      }
    }

    // Case B: Session 1 has an oversized fence info header (`~~~` + 400 chars);
    // display header is shortened cleanly to `~~~` while keeping exact offsets.
    {
      const f = createTidyupFixture();
      const s1 = "3".repeat(64);
      const s2 = "4".repeat(64);
      const oversizedHeaderFence = `~~~${"x".repeat(400)}\necho ok\n~~~`;
      const shortRule = "- Keep pnpm lockfile clean.";
      const sentRaws: string[] = [];
      const coord = new AgentMemoryCoordinator({
        host: {
          getGhost: vi.fn(async () => ({
            runtime: {
              type: "local",
              placement: {
                ...OWNER,
                computerId: "computer-1",
                runtimeType: "pi",
              },
            },
          })),
          inspectDebugContextHistory: vi.fn(),
        } as unknown as AgentMemoryHost,
        runtimeState: {
          listContexts: async () => [],
          getWorkState: vi.fn(async () => ({ has_pending_work: false })),
        } as unknown as TeamHubRuntimeStateClient,
        memory: f.memory,
        modelCall: stubModelCall({
          contextWindow: async () => 4_096,
          call: async (req) => {
            const parsed = JSON.parse(req.input) as {
              extractions: { key: string; raw_memory: string }[];
            };
            sentRaws.push(...parsed.extractions.map((e) => e.raw_memory));
            return {
              output: {
                summary: `Batch ${sentRaws.length}`,
                edits: [
                  {
                    op: "add",
                    heading: `Batch ${sentRaws.length}`,
                    content: parsed.extractions
                      .map((e) => e.raw_memory)
                      .join("\n"),
                  },
                ],
                ops: [],
              },
              model: "local-4k",
            };
          },
        }),
        logger: f.logger,
        canReadHistory: () => false,
        now: () => 1_000,
      });
      f.documents.set("A", {
        revision: 2,
        summary: "",
        memory: "",
        cursors: {},
        sessions: {
          [s1]: waitingSession(oversizedHeaderFence, 1),
          [s2]: waitingSession(shortRule, 2),
        },
      });
      try {
        await coord.wake("A");
        expect(sentRaws).toContain("~~~\necho ok\n~~~");
        expect(sentRaws).toContain(shortRule);
        const doc = f.documents.get("A")!;
        expect(doc.sessions[s1]!.raw_memory).toBe("");
        expect(doc.sessions[s2]!.raw_memory).toBe("");
        expect(doc.memory).toContain("echo ok");
        expect(doc.memory).toContain(shortRule);
      } finally {
        await coord.close();
        await f.coordinator.close();
      }
    }
  });

  it("unifies dedup and coverage keys for unbulleted candidates like `Use Go modules.` (P2-5)", () => {
    const previous = "## Existing\n\n- Keep CI green.\n";
    const rawCandidate = "Use Go modules.";
    const round1 = salvageConservativeConsolidate({
      previous,
      previousSummary: "Initial",
      candidate: {
        summary: "Added Build section",
        edits: [
          {
            op: "add",
            heading: "Build",
            content: "Use Go modules.",
          },
        ],
        ops: [
          {
            op: "merge",
            keep: null,
            drop: [],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(previous),
        evidenceTexts: [rawCandidate],
        rawMemoryTexts: [rawCandidate],
        extractions: [{ key: "sess_go", rawMemory: rawCandidate }],
      },
      retiredEntries: undefined,
      memoryLimit: 24_576,
      nowMs: 1_000,
    });
    expect(round1).toBeDefined();
    expect(round1!.strategy).toBe("safe_edits_only");
    expect(round1!.markdown).toContain("## Build\n\nUse Go modules.");
    // Coverage check recognizes unbulleted `Use Go modules.` as consumed -> empty unconsumed.
    expect(round1!.hasUnconsumedCandidates).toBe(false);
    expect(round1!.unconsumedBySession?.get("sess_go")).toBe("");

    // Even if re-submitted to Strategy 2, `Use Go modules.` must NOT be
    // duplicated into `## Recent Notes`.
    const duplicateAttempt = salvageConservativeConsolidate({
      previous: round1!.markdown,
      previousSummary: round1!.summary,
      candidate: { summary: "Broken", edits: [], ops: [] },
      promptMeta: {
        baseMemorySha256: sha256Hex(round1!.markdown),
        evidenceTexts: [rawCandidate],
        rawMemoryTexts: [rawCandidate],
        extractions: [{ key: "sess_go", rawMemory: rawCandidate }],
      },
      retiredEntries: undefined,
      memoryLimit: 24_576,
      nowMs: 2_000,
    });
    // Zero new items -> conservatively returns undefined instead of duplicating into Recent Notes.
    expect(duplicateAttempt).toBeUndefined();
  });

  it("prioritizes newly retired/forgotten entries when retired_entries is already at the 500-entry cap so new forgets resist resurrection (R2 P2-4)", () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);
    const existing500 = Array.from({ length: 500 }, (_, i) =>
      makeRetiredMemoryEntry(
        `- Legacy retired note ${i}`,
        "retired",
        now - (i + 1) * 60_000,
      ),
    );
    const extras = buildConsolidateCommitExtras({
      existingRetired: existing500,
      opsResult: undefined,
      explicitForgetLines: ["- Brand new forgotten secret rule."],
      nowMs: now,
    });
    expect(extras.retired_entries).toHaveLength(500);
    expect(extras.retired_entries![0]!.normalized_text).toBe(
      "- Brand new forgotten secret rule.",
    );

    // Unbacked re-introduction of the newly forgotten line is blocked by the 14-day guard.
    const verified = verifyConsolidateCandidate({
      previous: "## Rules\n\n- Keep baseline.\n",
      candidate: {
        summary: "Attempt resurrection",
        edits: [
          {
            op: "replace",
            heading: "Rules",
            content: "- Keep baseline.\n- Brand new forgotten secret rule.",
          },
        ],
        ops: [],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex("## Rules\n\n- Keep baseline.\n"),
        evidenceTexts: ["Unrelated fresh note about weather."],
        rawMemoryTexts: ["Unrelated fresh note about weather."],
        extractions: [],
      },
      retiredEntries: extras.retired_entries,
      memoryLimit: 24_576,
      nowMs: now + 60_000,
    });
    expect(verified.blocked).toHaveLength(1);
    expect(verified.markdown).not.toContain(
      "- Brand new forgotten secret rule.",
    );
  });

  it("preserves top-level item when verifyConsolidateCandidate explicitly forgets a same-text nested child line (R2 P1-4)", () => {
    const previous = "## Tasks\n\n- Same task.\n  - Same task.\n";
    const verified = verifyConsolidateCandidate({
      previous,
      candidate: {
        summary: "Forgot nested only",
        edits: [{ op: "forget", heading: "Tasks", content: "  - Same task." }],
        ops: [],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(previous),
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: undefined,
      memoryLimit: 24_576,
      nowMs: 1_000,
    });
    expect(verified.guarded.restored).toBe(false);
    expect(verified.markdown.split("\n")).toContain("- Same task.");
    expect(verified.markdown.split("\n")).not.toContain("  - Same task.");
  });

  it("reserves exact baseline lines across two-turn verifyConsolidateCandidate so forgotten spacing and indent variants never evict surviving baseline lines (R3 P1-B)", () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);

    // 1. Double-space vs single-space two-turn flow.
    const initialSpace = [
      "## Notes",
      "",
      "- Parent",
      "- [pinned] Keep `\u03b1  \u03b2`",
      "- [pinned] Keep `\u03b1 \u03b2`",
      "",
    ].join("\n");
    const turn1Space = verifyConsolidateCandidate({
      previous: initialSpace,
      candidate: {
        summary: "Forgot single-space variant",
        edits: [
          {
            op: "forget",
            heading: "Notes",
            content: "- [pinned] Keep `\u03b1 \u03b2`",
          },
        ],
        ops: [],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(initialSpace),
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: undefined,
      memoryLimit: 24_576,
      nowMs: now,
    });
    expect(turn1Space.forgottenLines).toEqual([
      "- [pinned] Keep `\u03b1 \u03b2`",
    ]);
    const extras1Space = buildConsolidateCommitExtras({
      existingRetired: undefined,
      opsResult: turn1Space.ops,
      explicitForgetLines: turn1Space.forgottenLines,
      nowMs: now,
    });
    expect(extras1Space.retired_entries).toHaveLength(1);

    const turn2Space = verifyConsolidateCandidate({
      previous: turn1Space.markdown,
      candidate: {
        summary: "Ungrounded replace resurrecting single-space variant",
        edits: [
          {
            op: "replace",
            heading: "Notes",
            content: "- Parent\n- [pinned] Keep `\u03b1 \u03b2`",
          },
        ],
        ops: [],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(turn1Space.markdown),
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: extras1Space.retired_entries,
      memoryLimit: 24_576,
      nowMs: now + 60_000,
    });
    expect(turn2Space.guarded.restored).toBe(true);
    expect(turn2Space.blocked).toHaveLength(1);
    expect(turn2Space.markdown.split("\n")).toContain(
      "- [pinned] Keep `\u03b1  \u03b2`",
    );
    expect(turn2Space.markdown.split("\n")).not.toContain(
      "- [pinned] Keep `\u03b1 \u03b2`",
    );

    // 2. Top-level vs indented child two-turn flow in both directions.
    for (const { forgottenLine, survivingLine } of [
      {
        forgottenLine: "- [pinned] child",
        survivingLine: "  - [pinned] child",
      },
      {
        forgottenLine: "  - [pinned] child",
        survivingLine: "- [pinned] child",
      },
    ]) {
      const initialIndent = `## Notes\n\n- Parent\n${survivingLine}\n${forgottenLine}\n`;
      const t1 = verifyConsolidateCandidate({
        previous: initialIndent,
        candidate: {
          summary: "Forgot one indent level",
          edits: [{ op: "forget", heading: "Notes", content: forgottenLine }],
          ops: [],
        },
        promptMeta: {
          baseMemorySha256: sha256Hex(initialIndent),
          evidenceTexts: [],
          rawMemoryTexts: [],
          extractions: [],
        },
        retiredEntries: undefined,
        memoryLimit: 24_576,
        nowMs: now,
      });
      const extras = buildConsolidateCommitExtras({
        existingRetired: undefined,
        opsResult: t1.ops,
        explicitForgetLines: t1.forgottenLines,
        nowMs: now,
      });
      const t2 = verifyConsolidateCandidate({
        previous: t1.markdown,
        candidate: {
          summary: "Swap back forgotten indent level",
          edits: [
            {
              op: "replace",
              heading: "Notes",
              content: `- Parent\n${forgottenLine}`,
            },
          ],
          ops: [],
        },
        promptMeta: {
          baseMemorySha256: sha256Hex(t1.markdown),
          evidenceTexts: [],
          rawMemoryTexts: [],
          extractions: [],
        },
        retiredEntries: extras.retired_entries,
        memoryLimit: 24_576,
        nowMs: now + 60_000,
      });
      expect(t2.blocked).toHaveLength(1);
      expect(t2.markdown.split("\n")).toContain(survivingLine);
      expect(t2.markdown.split("\n")).not.toContain(forgottenLine);
    }
  });

  it("rejects indented unbulleted prompt prefixes in direct salvageDreamProtectedOps (R3 P2-A)", () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);
    const doc = [
      "## Notes",
      "",
      "  - Indented ordinary line A",
      "- Ordinary duplicate B",
      "- [permanent] Keep secrets private.",
      "",
    ].join("\n");
    const ann = annotateMemoryLines(doc);
    const keepRef = ann.lines.find(
      (l) => l.rawLine === "  - Indented ordinary line A",
    )!.ref;
    const dropRef = ann.lines.find(
      (l) => l.rawLine === "- Ordinary duplicate B",
    )!.ref;
    const protRef = ann.lines.find(
      (l) => l.rawLine === "- [permanent] Keep secrets private.",
    )!.ref;

    for (const leaked of [
      "  [PROTECTED] note",
      "  [L3#23c1] note",
      "\t[protected] note",
    ]) {
      const salvaged = salvageDreamProtectedOps({
        previous: doc,
        candidate: {
          summary: "Leak prompt prefix",
          edits: [],
          ops: [
            {
              op: "retire",
              keep: null,
              drop: null,
              merged_text: null,
              target: protRef,
              reason: "should skip",
              month_key: null,
            },
            {
              op: "merge",
              keep: keepRef,
              drop: [dropRef],
              merged_text: leaked,
              target: null,
              reason: null,
              month_key: null,
            },
          ],
        },
        expectedMemorySha256: ann.memorySha256,
        nowMs: now,
      });
      expect(salvaged).toBeUndefined();
    }
  });

  it("tracks whole-section forget (`*`) against 500 cap and 14-day anti-resurrection, while unmatched named forgets generate 0 retired entries (R3 P2-B)", () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);

    // 1. 501-line whole-section forget fails closed.
    const hugeSection = [
      "## Legacy",
      "",
      ...Array.from({ length: 501 }, (_, i) => `- Legacy fact number ${i}`),
      "",
      "## Keep",
      "",
      "- Surviving fact",
      "",
    ].join("\n");
    expect(() =>
      verifyConsolidateCandidate({
        previous: hugeSection,
        candidate: {
          summary: "Drop huge legacy section",
          edits: [{ op: "forget", heading: "Legacy", content: "*" }],
          ops: [],
        },
        promptMeta: {
          baseMemorySha256: sha256Hex(hugeSection),
          evidenceTexts: [],
          rawMemoryTexts: [],
          extractions: [],
        },
        retiredEntries: undefined,
        memoryLimit: 256_000,
        nowMs: now,
      }),
    ).toThrow(/500/u);

    // 2. Single-line whole-section forget persists retired entry and blocks ungrounded re-add 1 min later.
    const singleSectionDoc = [
      "## Keep",
      "",
      "- Keep baseline fact",
      "",
      "## Legacy",
      "",
      "- Deprecated staging API token rotation workflow",
      "",
    ].join("\n");
    const afterWholeForget = verifyConsolidateCandidate({
      previous: singleSectionDoc,
      candidate: {
        summary: "Forget Legacy section",
        edits: [{ op: "forget", heading: "Legacy", content: "*" }],
        ops: [],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(singleSectionDoc),
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: undefined,
      memoryLimit: 24_576,
      nowMs: now,
    });
    expect(afterWholeForget.forgottenLines).toEqual([
      "- Deprecated staging API token rotation workflow",
    ]);
    const wholeExtras = buildConsolidateCommitExtras({
      existingRetired: undefined,
      opsResult: afterWholeForget.ops,
      explicitForgetLines: afterWholeForget.forgottenLines,
      nowMs: now,
    });
    expect(wholeExtras.retired_entries).toHaveLength(1);

    const readdAttempt = verifyConsolidateCandidate({
      previous: afterWholeForget.markdown,
      candidate: {
        summary: "Try re-adding forgotten section line",
        edits: [
          {
            op: "add",
            heading: "Legacy",
            content: "- Deprecated staging API token rotation workflow",
          },
        ],
        ops: [],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(afterWholeForget.markdown),
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: wholeExtras.retired_entries,
      memoryLimit: 24_576,
      nowMs: now + 60_000,
    });
    expect(readdAttempt.blocked).toHaveLength(1);
    expect(readdAttempt.markdown).not.toContain(
      "Deprecated staging API token rotation workflow",
    );

    // 3. Unmatched named forget targets produce 0 retired entries and consume 0 ledger capacity.
    const fiveHundredRealDoc = [
      "## Legacy",
      "",
      ...Array.from({ length: 500 }, (_, i) => `- Real legacy item ${i}`),
      "",
      "## Notes",
      "",
      "- Surviving note",
      "",
    ].join("\n");
    const unmatchedAndCap = verifyConsolidateCandidate({
      previous: fiveHundredRealDoc,
      candidate: {
        summary: "Forget 500 real lines plus nonexistent named targets",
        edits: [
          { op: "forget", heading: "Legacy", content: "*" },
          {
            op: "forget",
            heading: "Notes",
            content:
              "- Ghost line 1\n- Ghost line 2\n- Ghost line 3\n- Ghost line 4",
          },
        ],
        ops: [],
      },
      promptMeta: {
        baseMemorySha256: sha256Hex(fiveHundredRealDoc),
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: undefined,
      memoryLimit: 256_000,
      nowMs: now,
    });
    expect(unmatchedAndCap.forgottenLines).toHaveLength(500);
    expect(unmatchedAndCap.forgottenLines).not.toContain("- Ghost line 1");
  });

  it("keeps distinct retired_entries for C vs C++ and distinguishes source demote counts from deduplicated outbound journals (R3 P2-C)", () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);
    const doc = [
      "## Notes",
      "",
      "- compiled using C",
      "- compiled using C++",
      "- note",
      "* note",
      ...Array.from({ length: 16 }, (_, i) => `- filler line ${i}`),
      "",
    ].join("\n");
    const ann = annotateMemoryLines(doc);
    const refFor = (raw: string) =>
      ann.lines.find((l) => l.rawLine === raw)!.ref;

    const retiredOps = applyMemoryLineOps(
      doc,
      [
        {
          op: "retire",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("- compiled using C"),
          reason: "old",
          month_key: null,
        },
        {
          op: "retire",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("- compiled using C++"),
          reason: "old",
          month_key: null,
        },
      ],
      { expectedMemorySha256: ann.memorySha256, nowMs: now },
    );
    const retiredSidecars = buildCommitSidecarsWithStats({
      existingRetired: undefined,
      opsResult: retiredOps,
      explicitForgetLines: [],
      nowMs: now,
    });
    expect(retiredSidecars.outboundRetiredCount).toBe(2);
    expect(retiredSidecars.extras.retired_entries).toHaveLength(2);
    expect(
      retiredSidecars.extras.retired_entries!.map((e) => e.normalized_text),
    ).toEqual(
      expect.arrayContaining(["- compiled using C", "- compiled using C++"]),
    );

    const demoteOps = applyMemoryLineOps(
      doc,
      [
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("- note"),
          reason: null,
          month_key: "2026-12",
        },
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("* note"),
          reason: null,
          month_key: "2026-12",
        },
      ],
      { expectedMemorySha256: ann.memorySha256, nowMs: now },
    );
    expect(demoteOps.demoteCount).toBe(2);
    const demoteSidecars = buildCommitSidecarsWithStats({
      existingRetired: undefined,
      opsResult: demoteOps,
      explicitForgetLines: [],
      nowMs: now,
    });
    expect(demoteSidecars.outboundJournalCount).toBe(1);
    expect(demoteSidecars.extras.salvaged_journals).toHaveLength(1);
    expect(demoteSidecars.newlyRetiredCount).toBe(2);
    expect(demoteSidecars.outboundRetiredCount).toBe(2);
    expect(demoteSidecars.extras.retired_entries).toHaveLength(2);
  });

  it("atomically rolls back resurrecting merge ops in verifyConsolidateCandidate while keeping normal and grounded merges working (R4 P1-1)", () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);
    const turn1Doc = [
      "## Notes",
      "",
      "- north orchard uses terracotta",
      "",
      "## Other",
      "",
      "- north orchard uses terracotta pots",
      "- north orchard uses terracotta pots.",
      "- [pinned] separate rule",
      "- other fact",
      "",
    ].join("\n");

    // Turn 1: whole-section forget Notes -> retires `- north orchard uses terracotta`.
    const turn1 = verifyConsolidateCandidate({
      previous: turn1Doc,
      candidate: {
        summary: "Forgot Notes section",
        edits: [{ op: "forget", heading: "Notes", content: "*" }],
        ops: [],
      },
      promptMeta: { evidenceTexts: [], rawMemoryTexts: [], extractions: [] },
      retiredEntries: undefined,
      memoryLimit: 16_000,
      nowMs: now,
    });
    const turn1Extras = buildConsolidateCommitExtras({
      existingRetired: undefined,
      opsResult: turn1.ops,
      explicitForgetLines: turn1.forgottenLines,
      nowMs: now,
    });
    expect(turn1Extras.retired_entries).toHaveLength(1);

    // Turn 2 (no fresh evidence): model merges the two `pots` lines into
    // `- North orchard uses terracotta pots.` (similarity 0.889 to retired line).
    // Entire merge must roll back atomically: both source lines stay intact.
    const ann2 = annotateMemoryLines(turn1.markdown);
    const keepPots = ann2.lines.find(
      (l) => l.rawLine === "- north orchard uses terracotta pots",
    )!;
    const dropPots = ann2.lines.find(
      (l) => l.rawLine === "- north orchard uses terracotta pots.",
    )!;
    const turn2Blocked = verifyConsolidateCandidate({
      previous: turn1.markdown,
      candidate: {
        summary: "Attempted merge of terracotta pots",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: keepPots.ref,
            drop: [dropPots.ref],
            merged_text: "- North orchard uses terracotta pots.",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      },
      promptMeta: {
        baseMemorySha256: ann2.memorySha256,
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: turn1Extras.retired_entries,
      memoryLimit: 16_000,
      nowMs: now + 60_000,
    });
    expect(turn2Blocked.blocked).toHaveLength(1);
    expect(turn2Blocked.ops.mergeAndRetireCount).toBe(0);
    expect(turn2Blocked.ops.appliedOpsCount).toBe(0);
    expect(turn2Blocked.ops.authorizedRemovedSectionLines).toHaveLength(0);
    expect(turn2Blocked.markdown.split("\n")).toContain(
      "- north orchard uses terracotta pots",
    );
    expect(turn2Blocked.markdown.split("\n")).toContain(
      "- north orchard uses terracotta pots.",
    );
    expect(turn2Blocked.markdown).not.toContain(
      "- North orchard uses terracotta pots.",
    );

    // Double-space lines merged into just-forgotten single-space variant also roll back atomically.
    const spacingDoc = [
      "## Notes",
      "",
      "- `alpha  beta`",
      "- `alpha  beta`.",
      "- [pinned] rule",
      "- unrelated line",
      "",
    ].join("\n");
    const annSpacing = annotateMemoryLines(spacingDoc);
    const spacingRetired = [
      makeRetiredMemoryEntry("- `alpha beta`", "forgotten", now),
    ];
    const spacingBlocked = verifyConsolidateCandidate({
      previous: spacingDoc,
      candidate: {
        summary: "Attempted merge into forgotten single-space variant",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: annSpacing.lines.find((l) => l.rawLine === "- `alpha  beta`")!
              .ref,
            drop: [
              annSpacing.lines.find((l) => l.rawLine === "- `alpha  beta`.")!
                .ref,
            ],
            merged_text: "- `alpha beta`",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      },
      promptMeta: {
        baseMemorySha256: annSpacing.memorySha256,
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: spacingRetired,
      memoryLimit: 16_000,
      nowMs: now + 60_000,
    });
    expect(spacingBlocked.blocked).toHaveLength(1);
    expect(spacingBlocked.markdown.split("\n")).toContain("- `alpha  beta`");
    expect(spacingBlocked.markdown.split("\n")).toContain("- `alpha  beta`.");
    expect(spacingBlocked.markdown.split("\n")).not.toContain("- `alpha beta`");

    // Control 1: merge whose merged_text does NOT hit retired ledger succeeds normally.
    const controlUnrelated = verifyConsolidateCandidate({
      previous: turn1.markdown,
      candidate: {
        summary: "Merged into unrelated text",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: keepPots.ref,
            drop: [dropPots.ref],
            merged_text: "- South garden uses glazed ceramic planters.",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      },
      promptMeta: {
        baseMemorySha256: ann2.memorySha256,
        evidenceTexts: [],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: turn1Extras.retired_entries,
      memoryLimit: 16_000,
      nowMs: now + 60_000,
    });
    expect(controlUnrelated.blocked).toHaveLength(0);
    expect(controlUnrelated.ops.mergeAndRetireCount).toBe(1);
    expect(controlUnrelated.markdown).toContain(
      "- South garden uses glazed ceramic planters.",
    );
    expect(controlUnrelated.markdown).not.toContain(
      "- north orchard uses terracotta pots.",
    );

    // Control 2: merge hitting retired ledger WITH strong fresh evidence succeeds normally.
    const controlGrounded = verifyConsolidateCandidate({
      previous: turn1.markdown,
      candidate: {
        summary: "Merged with fresh grounding",
        edits: [],
        ops: [
          {
            op: "merge",
            keep: keepPots.ref,
            drop: [dropPots.ref],
            merged_text: "- North orchard uses terracotta pots.",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
      },
      promptMeta: {
        baseMemorySha256: ann2.memorySha256,
        evidenceTexts: ["User confirmed North orchard uses terracotta pots."],
        rawMemoryTexts: [],
        extractions: [],
      },
      retiredEntries: turn1Extras.retired_entries,
      memoryLimit: 16_000,
      nowMs: now + 60_000,
    });
    expect(controlGrounded.blocked).toHaveLength(0);
    expect(controlGrounded.ops.mergeAndRetireCount).toBe(1);
    expect(controlGrounded.markdown).toContain(
      "- North orchard uses terracotta pots.",
    );
    expect(controlGrounded.markdown).not.toContain(
      "- north orchard uses terracotta pots.",
    );
  });

  it("reports newlyRetiredCount separately from total outboundRetiredCount matching retired_entries.length (R4 P3-1)", () => {
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);
    const existingActive = makeRetiredMemoryEntry(
      "- pre-existing active retired fact",
      "retired",
      now - 60_000,
    );
    const doc = [
      "## Notes",
      "",
      "- note",
      "* note",
      ...Array.from({ length: 10 }, (_, i) => `- filler ${i}`),
      "",
    ].join("\n");
    const ann = annotateMemoryLines(doc);
    const refFor = (raw: string) =>
      ann.lines.find((l) => l.rawLine === raw)!.ref;

    const demoteOps = applyMemoryLineOps(
      doc,
      [
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("- note"),
          reason: null,
          month_key: "2026-12",
        },
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("* note"),
          reason: null,
          month_key: "2026-12",
        },
      ],
      { expectedMemorySha256: ann.memorySha256, nowMs: now },
    );
    const sidecars = buildCommitSidecarsWithStats({
      existingRetired: [existingActive],
      opsResult: demoteOps,
      explicitForgetLines: [],
      nowMs: now,
    });
    expect(sidecars.outboundJournalCount).toBe(1);
    expect(sidecars.extras.salvaged_journals).toHaveLength(1);
    expect(sidecars.newlyRetiredCount).toBe(2);
    expect(sidecars.outboundRetiredCount).toBe(3);
    expect(sidecars.extras.retired_entries).toHaveLength(3);
  });
});
