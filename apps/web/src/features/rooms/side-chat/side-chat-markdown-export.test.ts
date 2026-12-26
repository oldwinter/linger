import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

const downloadMock = vi.hoisted(() => ({
  triggerArtifactDownload: vi.fn(),
}));

vi.mock("@/features/rooms/files/artifact-preview-loader", () => ({
  triggerArtifactDownload: downloadMock.triggerArtifactDownload,
}));

import {
  exportSideChatToMarkdown,
  fetchSideChatExportMessages,
  formatSideChatMarkdown,
  sanitizeSideChatExportFilename,
  SIDE_CHAT_EXPORT_MAX_FILENAME_CODE_POINTS,
} from "./side-chat-markdown-export";

function makeMessage(
  id: string,
  overrides: Partial<TeamHubMessage> = {},
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alex",
      id: "actor-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    created_at: "2026-12-27T01:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: `Message ${id}`,
    room_id: "room-side-1",
    room_seq: 1,
    segments: [{ content: `Message ${id}`, type: "text" }],
    tenant_id: "tenant-1",
    ...overrides,
  };
}

afterEach(() => {
  downloadMock.triggerArtifactDownload.mockReset();
  vi.restoreAllMocks();
});

describe("sanitizeSideChatExportFilename", () => {
  it("strips control chars, bidi overrides, path separators, and lone surrogates", () => {
    const raw =
      "../../evil\u0000\u001f\u202e\u2066\u200e\\path/check\uD800ok\uDC00";
    const filename = sanitizeSideChatExportFilename(raw);
    expect(filename).toBe("evil-path-checkok.md");
    expect(filename).not.toContain("/");
    expect(filename).not.toContain("\\");
    expect(filename).not.toContain("\u202e");
    expect(filename).not.toContain("\u2066");
  });

  it("guards Windows reserved device names regardless of case or dotted extension and strips trailing dots/hyphens after truncation", () => {
    expect(sanitizeSideChatExportFilename("CON")).toBe("export-CON.md");
    expect(sanitizeSideChatExportFilename("nul")).toBe("export-nul.md");
    expect(sanitizeSideChatExportFilename("Com1")).toBe("export-Com1.md");
    expect(sanitizeSideChatExportFilename("LPT9.notes")).toBe(
      "export-LPT9.notes.md",
    );
    // Long Windows reserved name whose `export-` prefix causes truncation right on `.` or `-`.
    const longDotted = `CON.${"a".repeat(49)}.tail-extra`;
    const dottedOut = sanitizeSideChatExportFilename(longDotted);
    expect(Array.from(dottedOut).length).toBeLessThanOrEqual(
      SIDE_CHAT_EXPORT_MAX_FILENAME_CODE_POINTS,
    );
    expect(dottedOut.endsWith(".md")).toBe(true);
    expect(dottedOut.endsWith("..md")).toBe(false);
    expect(dottedOut.endsWith("-.md")).toBe(false);

    const longHyphen = `NUL.${"b".repeat(49)}-tail-extra`;
    const hyphenOut = sanitizeSideChatExportFilename(longHyphen);
    expect(Array.from(hyphenOut).length).toBeLessThanOrEqual(
      SIDE_CHAT_EXPORT_MAX_FILENAME_CODE_POINTS,
    );
    expect(hyphenOut.endsWith(".md")).toBe(true);
    expect(hyphenOut.endsWith("..md")).toBe(false);
    expect(hyphenOut.endsWith("-.md")).toBe(false);
  });

  it("truncates to <= 64 Unicode code points without splitting emoji surrogate pairs", () => {
    const emojis = "🚀".repeat(80);
    const filename = sanitizeSideChatExportFilename(emojis);
    const codePoints = Array.from(filename);
    expect(codePoints.length).toBeLessThanOrEqual(
      SIDE_CHAT_EXPORT_MAX_FILENAME_CODE_POINTS,
    );
    expect(filename.endsWith(".md")).toBe(true);
    // Ensure no lone surrogates remain after truncation.
    expect(/[\uD800-\uDFFF]/u.test(filename)).toBe(false);
  });

  it("falls back cleanly when sanitized title is empty", () => {
    expect(sanitizeSideChatExportFilename("///...   \u202e", "btw-cabin")).toBe(
      "btw-cabin.md",
    );
  });
});

describe("fetchSideChatExportMessages & exportSideChatToMarkdown", () => {
  it("paginates with limit 100, guards cursor cycles, isolates room/tenant/kind, deduplicates, and sorts ascending", async () => {
    const runtime = createTestTeamHubRuntime();
    const seenQueries: Array<Record<string, unknown>> = [];

    runtime.client.api.GET = vi.fn().mockImplementation((_path, init) => {
      const query = (init?.params?.query ?? {}) as Record<string, unknown>;
      seenQueries.push(query);
      if (!query.cursor) {
        return Promise.resolve({
          data: {
            items: [
              makeMessage("msg-3", { room_seq: 3, raw_message: "Third" }),
              // Main room leakage must be dropped!
              makeMessage("msg-leak-room", {
                room_id: "room-main",
                room_seq: 2,
                raw_message: "Main room secret",
              }),
              // Cross-tenant leakage must be dropped!
              makeMessage("msg-leak-tenant", {
                tenant_id: "tenant-other",
                room_seq: 2,
                raw_message: "Other tenant secret",
              }),
              // Runtime noise must be dropped!
              makeMessage("msg-runtime", {
                message_kind: "agent_runtime",
                room_seq: 2,
                raw_message: "Internal tool call",
              }),
            ],
            page: { has_more: true, next_cursor: "cur-2" },
          },
        });
      }
      if (query.cursor === "cur-2") {
        return Promise.resolve({
          data: {
            items: [
              makeMessage("msg-1", { room_seq: 1, raw_message: "First" }),
              makeMessage("msg-2", { room_seq: 2, raw_message: "Second" }),
              // Duplicate ID across pages must be deduplicated.
              makeMessage("msg-3", { room_seq: 3, raw_message: "Third dup" }),
            ],
            // Cursor cycle back to cur-2 must terminate cleanly!
            page: { has_more: true, next_cursor: "cur-2" },
          },
        });
      }
      throw new Error(`Unexpected cursor: ${JSON.stringify(query.cursor)}`);
    }) as typeof runtime.client.api.GET;

    const messages = await fetchSideChatExportMessages({
      client: runtime.client,
      sideChatId: "room-side-1",
      tenantId: "tenant-1",
    });

    expect(seenQueries).toEqual([
      { limit: 100 },
      { cursor: "cur-2", limit: 100 },
    ]);
    expect(messages.map((item) => item.id)).toEqual([
      "msg-1",
      "msg-2",
      "msg-3",
    ]);

    const markdown = formatSideChatMarkdown({
      exportedAt: "2026-12-27T02:00:00Z",
      messages,
      parentRoomLabel: "Main Room",
      title: "Architecture Audit",
    });
    expect(markdown).toContain("# Architecture Audit");
    expect(markdown).toContain("First");
    expect(markdown).toContain("Second");
    expect(markdown).toContain("Third");
    expect(markdown).not.toContain("Main room secret");
    expect(markdown).not.toContain("Other tenant secret");
    expect(markdown).not.toContain("Internal tool call");
  });

  it("collapses CR/LF newlines in headingTitle and author display names into single spaces", () => {
    const markdown = formatSideChatMarkdown({
      exportedAt: "2026-12-27T02:00:00Z",
      messages: [
        makeMessage("msg-ml-1", {
          author: {
            display_name: "Alice\r\n## Injected\nHeading",
            id: "actor-1",
            kind: "human",
            tenant_id: "tenant-1",
          },
          raw_message: "Body stays intact.",
        }),
      ],
      parentRoomLabel: "Parent\r\nRoom",
      title: "Line One\r\nLine Two\nLine Three",
    });

    const lines = markdown.split("\n");
    expect(lines[0]).toBe("# Line One Line Two Line Three");
    expect(markdown).toContain("- Parent Room: Parent Room");
    expect(
      lines.some((line) =>
        line.startsWith("## Alice ## Injected Heading · 2026-12-27T01:00:00Z"),
      ),
    ).toBe(true);
  });

  it("honors AbortSignal cancellation and refuses to download empty side chats", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.client.api.GET = vi.fn().mockResolvedValue({
      data: { items: [], page: { has_more: false } },
    }) as typeof runtime.client.api.GET;

    const emptyResult = await exportSideChatToMarkdown({
      client: runtime.client,
      sideChatId: "room-side-empty",
      tenantId: "tenant-1",
      title: "Empty Tab",
    });
    expect(emptyResult).toEqual({ status: "empty" });
    expect(downloadMock.triggerArtifactDownload).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    await expect(
      exportSideChatToMarkdown({
        client: runtime.client,
        sideChatId: "room-side-empty",
        signal: controller.signal,
        tenantId: "tenant-1",
        title: "Aborted",
      }),
    ).rejects.toThrow();
  });
});
