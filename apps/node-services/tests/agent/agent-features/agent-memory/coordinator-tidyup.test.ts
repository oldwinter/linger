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
});
