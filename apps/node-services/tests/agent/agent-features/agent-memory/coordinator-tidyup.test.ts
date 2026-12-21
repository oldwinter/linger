import { describe, expect, it, vi } from "vitest";
import {
  AgentMemoryCoordinator,
  type AgentMemoryHost,
} from "../../../../src/agent/agent-features/agent-memory/coordinator.js";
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
      summary: "QA updated</tool_call>",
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
});
