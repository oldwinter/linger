import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import { createContextViewContent } from "../../../src/agent/runner-gateway/context-view-content.js";
import {
  computeEstimatedContextBreakdown,
  estimateTokensFromBytes,
} from "../../../src/agent/runner-gateway/runner-operation-preparation.js";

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
              "SOUL.md": "M".repeat(200),
              "MEMORY.md": "N".repeat(600),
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
      expect(snapshot.byteSummary?.memoryBytes).toBe(800);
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
            relay_url: "https://relay.example.test/mcp/1",
            relay_token: "token",
            expires_at: "2026-12-31T00:00:00Z",
            tool_names: ["list_issues", "get_pr"],
          },
        ],
        inputText: "Hello world!",
      });

      expect(breakdown.estimated).toBe(true);
      expect(breakdown.method).toBe("char_estimate_v1");
      expect(breakdown.system_instructions_tokens).toBe(300); // 1200 / 4
      expect(breakdown.memory_tokens).toBe(200); // 800 / 4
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
          relay_url: "https://relay.example.test/mcp/2",
          relay_token: "token",
          expires_at: "2026-12-31T00:00:00Z",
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
});
