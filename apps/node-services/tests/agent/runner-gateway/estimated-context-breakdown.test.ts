import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import { AGENT_MEMORY_NOTE_MAX_BYTES } from "../../../src/agent/agent-features/agent-memory/prompts.js";
import { USER_MEMORY_FULL_INLINE_MAX_BYTES } from "../../../src/agent/agent-features/user-memory/index.js";
import { createContextViewContent } from "../../../src/agent/runner-gateway/context-view-content.js";
import {
  computeEstimatedContextBreakdown,
  estimateTokensFromBytes,
  partitionPromptMemoryBlocks,
} from "../../../src/agent/runner-gateway/estimated-context-breakdown.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  contextHello,
  contextRunTarget,
  defaultAgentPlacement,
  event,
  localContextViewIdentity,
  RecordingPeer,
  sequenceIds,
} from "./runner-gateway-fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-context-census-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Estimated Context Source Census", () => {
  it("computes byteSummary on ContextViewSnapshot with zero extra I/O", async () => {
    const root = await makeTempDir();
    const inboxDir = path.join(root, "inbox");
    const playgroundDir = path.join(root, "playground");
    await mkdir(inboxDir, { recursive: true });
    await mkdir(playgroundDir, { recursive: true });
    await writeFile(
      path.join(inboxDir, "messages.md"),
      "A".repeat(400),
      "utf8",
    );
    await writeFile(
      path.join(playgroundDir, "scratch.txt"),
      "B".repeat(120),
      "utf8",
    );

    const content = createContextViewContent({
      publicOrigin: "https://hub.example.test",
      signingKey: "k".repeat(48),
      isCurrentConnection: () => true,
    });

    const ref = {
      kind: "meta" as const,
      agentId: "actor-1",
      roomId: "room-1",
    };
    const snapshot = await content.snapshot({
      computerId: "comp-1",
      runtimeInstanceId: "runtime-1",
      signal: new AbortController().signal,
      skills: [
        {
          package_name: "skill-alpha",
          manifest_id: "manifest-1",
          package_sha256: "a".repeat(64),
        },
      ],
      plan: {
        ref,
        contextKey: encodeExecutionContextRef(ref),
        mappings: [
          {
            kind: "memory",
            targetPath: "/workspace/memory",
            access: "read_only",
            inlineFiles: {
              "me/memory.md": "M".repeat(600),
              "me/profile.md": "P".repeat(10_000),
              "knowledge/topics/architecture.md": "K".repeat(720_000),
              "timeline/2026-12.md": "T".repeat(180_000),
            },
          },
          {
            kind: "memory",
            targetPath: "/workspace/agent-memory",
            access: "read_only",
            inlineFiles: {
              "summary.md": "S".repeat(200),
              "MEMORY.md": "N".repeat(66_000),
              "topics/release.md": "R".repeat(20_000),
              "journal/2026-12.md": "J".repeat(6_000),
              "session_summaries/abc.md": "E".repeat(10_000),
            },
          },
          {
            kind: "inbox_view",
            sourcePath: inboxDir,
            targetPath: "/workspace/inbox",
            access: "read_only",
          },
          {
            kind: "playground",
            sourcePath: playgroundDir,
            targetPath: "/workspace/playground",
            access: "read_write",
          },
        ],
      },
    });

    try {
      expect(snapshot.byteSummary).toBeDefined();
      // Total mounted disk bytes still tracked for view diagnostics (~1 MB)...
      expect(snapshot.byteSummary?.memoryBytes).toBe(1_012_800);
      // ...while injectedMemoryBytes strictly reflects prompt-injected baselines
      // (me/memory.md + agent-memory/summary.md = 800 B), never on-demand wiki/archive files.
      expect(snapshot.byteSummary?.injectedMemoryBytes).toBe(800);
      expect(snapshot.byteSummary?.inboxViewBytes).toBe(400);
      expect(snapshot.byteSummary?.playgroundBytes).toBe(120);
      expect(snapshot.byteSummary?.skillCount).toBe(1);
      expect(snapshot.byteSummary?.skillMetadataBytes).toBeGreaterThan(0);

      const breakdown = computeEstimatedContextBreakdown({
        baseInstructions: "S".repeat(1_000),
        developerInstructions: "D".repeat(200),
        contextViewBytes: snapshot.byteSummary,
        skills: [
          {
            name: "Alpha Skill",
            packageName: "skill-alpha",
            config: { mode: "strict" },
          },
        ],
        mcpServers: [
          {
            name: "github",
            tool_names: ["list_issues", "get_pr"],
          },
        ],
        inputText: "Hello world!",
      });

      expect(breakdown.estimated).toBe(true);
      expect(breakdown.method).toBe("char_estimate_v1");
      expect(breakdown.system_instructions_tokens).toBe(300); // 1200 / 4
      expect(breakdown.memory_tokens).toBe(200); // 800 / 4 (not 253,200!)
      expect(breakdown.skills_tokens).toBeGreaterThan(0);
      expect(breakdown.mcp_tools_tokens).toBeGreaterThan(0);
      expect(breakdown.history_and_inbox_tokens).toBe(103); // ceil((400 + 12) / 4)
      expect(breakdown.total_estimated_tokens).toBe(
        breakdown.system_instructions_tokens +
          breakdown.memory_tokens +
          breakdown.skills_tokens +
          breakdown.mcp_tools_tokens +
          breakdown.history_and_inbox_tokens,
      );
    } finally {
      snapshot.release();
    }
  });

  it("caps prompt-injected memory baselines and partitions inline XML memory blocks without double counting", async () => {
    const content = createContextViewContent({
      publicOrigin: "https://hub.example.test",
      signingKey: "k".repeat(48),
      isCurrentConnection: () => true,
    });
    const ref = {
      kind: "meta" as const,
      agentId: "actor-cap",
      roomId: "room-cap",
    };
    const snapshot = await content.snapshot({
      computerId: "comp-1",
      runtimeInstanceId: "runtime-1",
      signal: new AbortController().signal,
      skills: [],
      plan: {
        ref,
        contextKey: encodeExecutionContextRef(ref),
        mappings: [
          {
            kind: "memory",
            targetPath: "/workspace/memory",
            access: "read_only",
            inlineFiles: {
              "me/memory.md": "U".repeat(16_384),
            },
          },
          {
            kind: "memory",
            targetPath: "/workspace/agent-memory",
            access: "read_only",
            inlineFiles: {
              "summary.md": "A".repeat(8_000),
            },
          },
        ],
      },
    });
    try {
      expect(snapshot.byteSummary?.injectedMemoryBytes).toBe(
        USER_MEMORY_FULL_INLINE_MAX_BYTES + AGENT_MEMORY_NOTE_MAX_BYTES,
      );

      const userMemBlock = `<user-memory version="11">\n${"X".repeat(4_000)}\n</user-memory>`;
      const agentMemBlock = `<agent_memory>\n${"Y".repeat(1_200)}\n</agent_memory>`;
      const userPrompt = "Continue checking concurrency config";
      const inputText = `${userPrompt}\n\n${agentMemBlock}\n\n${userMemBlock}`;

      const partitioned = partitionPromptMemoryBlocks(inputText);
      expect(partitioned.memoryBytes).toBe(
        Buffer.byteLength(userMemBlock, "utf8") +
          Buffer.byteLength(agentMemBlock, "utf8"),
      );
      expect(partitioned.remainderBytes).toBe(
        Buffer.byteLength(`${userPrompt}\n\n\n\n`, "utf8"),
      );

      // Memory blocks in inputText are counted under memory_tokens, never double-counted in history_and_inbox_tokens.
      const turn1 = computeEstimatedContextBreakdown({
        contextViewBytes: {
          memoryBytes: 1_000_000,
          injectedMemoryBytes: 4_000,
          inboxViewBytes: 0,
          playgroundBytes: 0,
          skillCount: 0,
          skillMetadataBytes: 0,
        },
        inputText,
      });
      expect(turn1.memory_tokens).toBe(
        estimateTokensFromBytes(partitioned.memoryBytes),
      );
      expect(turn1.history_and_inbox_tokens).toBe(
        estimateTokensFromBytes(partitioned.remainderBytes),
      );
      expect(turn1.history_and_inbox_tokens).toBeLessThan(20);
    } finally {
      snapshot.release();
    }
  });

  it("handles empty inputs, UTF-8 multibyte text, and allow-all MCP servers cleanly", () => {
    expect(estimateTokensFromBytes(0)).toBe(0);
    expect(estimateTokensFromBytes(-10)).toBe(0);
    expect(estimateTokensFromBytes(Number.NaN)).toBe(0);
    expect(estimateTokensFromBytes(1)).toBe(1);
    expect(estimateTokensFromBytes(5)).toBe(2);

    const empty = computeEstimatedContextBreakdown({});
    expect(empty).toEqual({
      system_instructions_tokens: 0,
      memory_tokens: 0,
      skills_tokens: 0,
      mcp_tools_tokens: 0,
      history_and_inbox_tokens: 0,
      total_estimated_tokens: 0,
      method: "char_estimate_v1",
      estimated: true,
    });

    const allowAllMcp = computeEstimatedContextBreakdown({
      mcpServers: [
        {
          name: "notion",
          tool_names: [],
        },
      ],
      inputText: "UTF-8 payload",
    });
    expect(allowAllMcp.mcp_tools_tokens).toBeGreaterThanOrEqual(400);
    expect(allowAllMcp.total_estimated_tokens).toBe(
      allowAllMcp.mcp_tools_tokens + allowAllMcp.history_and_inbox_tokens,
    );
  });

  it("forwards estimatedContextBreakdown on run start without mixing it into terminal usage", async () => {
    const recordRunOperation = vi.fn(async () => {});
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 1_000,
      createId: sequenceIds(),
      recordRunOperation,
    });
    const peer = new RecordingPeer();
    const connection = await acceptReadyConnection(
      gateway,
      peer,
      contextHello(),
      defaultAgentPlacement({ workspaceGrantId: "grant-owner" }),
    );
    const estimatedContextBreakdown = {
      system_instructions_tokens: 400,
      memory_tokens: 150,
      skills_tokens: 90,
      mcp_tools_tokens: 240,
      history_and_inbox_tokens: 320,
      total_estimated_tokens: 1_200,
      method: "char_estimate_v1" as const,
      estimated: true as const,
    };
    const operation = await gateway.startOperation({
      ...contextRunTarget(localContextViewIdentity()),
      executionEpoch: "epoch-1",
      estimatedContextBreakdown,
    });
    const start = peer.sent
      .filter((command) => command.type === "operation.start")
      .at(-1);
    if (start?.type !== "operation.start") {
      throw new Error("Expected operation.start");
    }
    const identity = {
      contextKey: start.execution_context_key,
      epoch: "epoch-1",
      runId: "local-run-context-1",
      operationId: start.operation_id,
      runtimeType: "codex",
    };
    expect(recordRunOperation).toHaveBeenLastCalledWith({
      ...identity,
      estimatedContextBreakdown,
    });
    const usage = [
      {
        model: "gpt-test",
        provider: "openai",
        input: 10,
        cache_read: 0,
        cache_write: 0,
        output: 5,
      },
    ];
    await connection.receive(
      event(start, 1, {
        type: "operation.accepted",
        command_id: start.command_id,
        runner_pid: 100,
      }),
    );
    await connection.receive(
      event(start, 2, {
        type: "operation.completed",
        result: {
          type: "run",
          final_response: "done",
          session: { thread_id: "thread-1" },
          usage,
        },
      }),
    );
    await expect(operation.result).resolves.toMatchObject({ type: "run" });
    expect(recordRunOperation).toHaveBeenLastCalledWith({ ...identity, usage });
  });
});
