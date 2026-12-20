import { describe, expect, it, vi } from "vitest";
import {
  AGENT_MEMORY_INDEX_MAX_BYTES,
  AGENT_MEMORY_INDEX_MAX_LINES,
  createMemoryProjection,
  projectProgressiveAgentMemory,
} from "../../../../src/agent/agent-features/agent-memory/projection.js";
import {
  AGENT_MEMORY_NOTE_MAX_BYTES,
  AGENT_MEMORY_NOTE_MINIMAL_MAX_BYTES,
  renderAgentMemoryNote,
  renderAgentMemoryNoteMinimal,
} from "../../../../src/agent/agent-features/agent-memory/prompts.js";
import type { MemoryDocument } from "../../../../src/agent/agent-features/agent-memory/client.js";

const sessionKey = "a".repeat(64);

function documentWith(memory: string): MemoryDocument {
  return {
    revision: 1,
    summary: "index",
    memory,
    sessions: {
      [sessionKey]: {
        context_key: "source",
        thread_id: "thread",
        through: 1,
        updated_revision: 1,
        summary: "source evidence",
        raw_memory: "unpublished candidate",
      },
    },
    cursors: {},
  };
}

describe("Agent memory projection", () => {
  it("says and projects nothing before the first publication", async () => {
    const projection = createMemoryProjection({
      read: async () => ({
        revision: 0,
        summary: "",
        memory: "",
        sessions: {},
        cursors: {},
      }),
      commit: vi.fn(),
    });
    await expect(
      projection.prepare("A", new AbortController().signal),
    ).resolves.toEqual({});
  });

  it("pins only published content without mutating the authoritative document", async () => {
    let document = documentWith("first decision");
    const commit = vi.fn();
    const projection = createMemoryProjection({
      read: async () => document,
      commit,
    });
    const signal = new AbortController().signal;
    const first = await projection.prepare("A", signal);
    document = { ...documentWith("second decision"), summary: "new index" };
    const second = await projection.prepare("A", signal);

    expect(first).toEqual({
      summary: "index",
      mapping: {
        kind: "memory",
        targetPath: "/workspace/agent-memory",
        access: "read_only",
        inlineFiles: {
          "summary.md": "index",
          "MEMORY.md": "first decision",
          [`session_summaries/${sessionKey}.md`]: "source evidence",
        },
      },
    });
    expect(Object.isFrozen(first.mapping!.inlineFiles)).toBe(true);
    expect(second).toMatchObject({
      summary: "new index",
      mapping: {
        inlineFiles: {
          "summary.md": "new index",
          "MEMORY.md": "second decision",
        },
      },
    });
    expect(commit).not.toHaveBeenCalled();
  });

  it("refuses a session key that cannot name a file in the projection", async () => {
    const document = documentWith("decision");
    const projection = createMemoryProjection({
      read: async () => ({
        ...document,
        sessions: { "../outside": document.sessions[sessionKey]! },
      }),
      commit: vi.fn(),
    });
    await expect(
      projection.prepare("A", new AbortController().signal),
    ).rejects.toThrow("Invalid memory session key");
  });

  it("caps bloated MEMORY.md to <=200 lines and <=24 KB while spilling full sections verbatim to topics/*.md", async () => {
    const bloated = [
      "# Agent memory",
      "",
      "## User Preferences",
      "",
      "- Always answer concisely.",
      "",
      "## Release History",
      "",
      ...Array.from(
        { length: 240 },
        (_, i) => `- 2026-12-01 release-${i}: ${"r".repeat(220)}`,
      ),
      "",
      "## \u53d1\u5e03\u6d41\u7a0b",
      "",
      ...Array.from(
        { length: 60 },
        (_, i) => `- step-${i}: ${"s".repeat(200)}`,
      ),
      "",
    ].join("\n");
    expect(Buffer.byteLength(bloated, "utf8")).toBeGreaterThan(60_000);

    const observed = vi.fn();
    const projection = createMemoryProjection(
      {
        read: async () => documentWith(bloated),
        commit: vi.fn(),
      },
      undefined,
      observed,
    );
    const prepared = await projection.prepare(
      "A",
      new AbortController().signal,
    );
    expect(observed).toHaveBeenCalledWith("A", bloated);
    expect(prepared.authoritativeMemory).toBe(bloated);

    const files = prepared.mapping!.inlineFiles!;
    const indexMd = files["MEMORY.md"]!;
    expect(Buffer.byteLength(indexMd, "utf8")).toBeLessThanOrEqual(
      AGENT_MEMORY_INDEX_MAX_BYTES,
    );
    expect(indexMd.split("\n").length).toBeLessThanOrEqual(
      AGENT_MEMORY_INDEX_MAX_LINES,
    );
    expect(indexMd).toContain("## User Preferences");
    expect(indexMd).toContain("Always answer concisely.");
    expect(indexMd).toContain("topics/release-history.md");
    expect(files["topics/release-history.md"]).toContain("release-239:");
    // Non-ASCII section heading gets a deterministic ASCII-safe slug under topics/.
    const topicKeys = Object.keys(files).filter((k) => k.startsWith("topics/"));
    expect(topicKeys.length).toBeGreaterThanOrEqual(2);
    for (const key of topicKeys) {
      expect(key).toMatch(/^topics\/[a-z0-9-]+\.md$/u);
    }
    const cjkTopicKey = topicKeys.find(
      (k) => k !== "topics/release-history.md",
    )!;
    expect(files[cjkTopicKey]).toContain("step-59:");
  });

  it("caps oversized <agent_memory> prompt notes across full and minimal tiers", () => {
    const hugeSummary = Array.from(
      { length: 80 },
      (_, i) => `- Topic ${i}: ${"x".repeat(90)}`,
    ).join("\n");
    const fullNote = renderAgentMemoryNote(hugeSummary);
    const minNote = renderAgentMemoryNoteMinimal(hugeSummary);
    expect(fullNote).toContain("summary truncated");
    expect(fullNote).toContain("agent-memory/topics/");
    expect(Buffer.byteLength(fullNote, "utf8")).toBeLessThan(
      AGENT_MEMORY_NOTE_MAX_BYTES + 1_500,
    );
    expect(minNote).toContain("summary truncated");
    expect(Buffer.byteLength(minNote, "utf8")).toBeLessThan(
      AGENT_MEMORY_NOTE_MINIMAL_MAX_BYTES + 500,
    );
    // Short summaries pass through untruncated.
    const small = projectProgressiveAgentMemory("## Notes\n- hi\n");
    expect(small.offloadedLineCount).toBe(0);
    expect(small.topicFiles).toEqual({});
  });
});
