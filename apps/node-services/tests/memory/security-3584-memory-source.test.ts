import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  memoryDatabase: vi.fn(),
}));

vi.mock("../../src/memory/database.js", () => ({
  memoryDatabase: mocks.memoryDatabase,
}));

import {
  collectDaily,
  loadMessageAttachments,
} from "../../src/memory/collector.js";
import { memoryLogger } from "../../src/memory/run-telemetry.js";
import type { AnotherMeSubject } from "../../src/memory/types.js";

function pgError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe("loadMessageAttachments concurrent 404/403 graceful skip and subject scoping", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    mocks.memoryDatabase.mockReset();
  });

  it("skips HTTP 404 and 403 attachments without aborting remaining attachments, while rethrowing 500", async () => {
    const okPayload = Buffer.from("# valid attachment", "utf8");
    const okSha = crypto.createHash("sha256").update(okPayload).digest("hex");
    const rows = [
      {
        message_id: "msg_1",
        tenant_id: "tenant_1",
        document_version_id: "ver_404",
        document_id: "doc_404",
        filename: "trashed-midflight.md",
        representation_format: "markdown",
        media_type: "text/markdown",
        size_bytes: 12,
        sha256: "a".repeat(64),
      },
      {
        message_id: "msg_1",
        tenant_id: "tenant_1",
        document_version_id: "ver_403",
        document_id: "doc_403",
        filename: "revoked-midflight.md",
        representation_format: "markdown",
        media_type: "text/markdown",
        size_bytes: 12,
        sha256: "b".repeat(64),
      },
      {
        message_id: "msg_1",
        tenant_id: "tenant_1",
        document_version_id: "ver_ok",
        document_id: "doc_ok",
        filename: "valid.md",
        representation_format: "markdown",
        media_type: "text/markdown",
        size_bytes: okPayload.byteLength,
        sha256: okSha,
      },
    ];
    const fakeSql = Object.assign(
      vi.fn(async () => rows),
      { _: true },
    ) as unknown as postgres.Sql;
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requestedUrls.push(url);
      if (url.includes("ver_404")) return new Response(null, { status: 404 });
      if (url.includes("ver_403")) return new Response(null, { status: 403 });
      return new Response(okPayload, { status: 200 });
    });

    const map = await loadMessageAttachments(
      fakeSql,
      "mgmt_alice",
      "human_alice",
      ["msg_1"],
      { baseUrl: "http://teamhub.test", token: "tok", fetch: fetchMock },
    );
    expect(map.get("msg_1")).toEqual([
      {
        documentId: "doc_ok",
        documentVersionId: "ver_ok",
        sha256: okSha,
        content: "# valid attachment",
        filename: "valid.md",
        mediaType: "text/markdown",
      },
    ]);
    expect(
      requestedUrls.every((url) =>
        url.includes("subject_actor_id=human_alice"),
      ),
    ).toBe(true);

    const serverErrFetch = vi.fn(
      async () => new Response(null, { status: 500 }),
    );
    await expect(
      loadMessageAttachments(fakeSql, "mgmt_alice", "human_alice", ["msg_1"], {
        baseUrl: "http://teamhub.test",
        token: "tok",
        fetch: serverErrFetch,
      }),
    ).rejects.toThrow("TeamHub content read failed with HTTP 500");
  });

  it("fails closed with 0 attachments on SQLSTATE 42P01 without falling back to legacy message_attachments", async () => {
    const logSpy = vi
      .spyOn(memoryLogger(), "log")
      .mockImplementation(() => undefined);
    const executedQueries: string[] = [];
    const fakeSql = vi.fn((first: unknown) => {
      if (Array.isArray(first) && "raw" in first) {
        const query = first.join(" ");
        executedQueries.push(query);
        if (query.includes("memory_source.subject_message_attachments")) {
          return Promise.reject(
            pgError(
              "42P01",
              'relation "memory_source.subject_message_attachments" does not exist',
            ),
          );
        }
        return Promise.reject(
          new Error(`Unexpected fallback query executed: ${query}`),
        );
      }
      return { values: first };
    }) as unknown as postgres.Sql;
    const fetchMock = vi.fn();

    const map = await loadMessageAttachments(
      fakeSql,
      "mgmt_alice",
      "human_alice",
      ["msg_pre_rejoin", "msg_revoked"],
      { baseUrl: "http://teamhub.test", token: "tok", fetch: fetchMock },
    );

    expect(map.size).toBe(0);
    expect(executedQueries).toHaveLength(1);
    expect(executedQueries[0]).toContain(
      "memory_source.subject_message_attachments",
    );
    expect(
      executedQueries.some((query) =>
        query.includes("memory_source.message_attachments"),
      ),
    ).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledExactlyOnceWith(
      "warn",
      "memory.subject_message_attachments_unavailable",
      {
        code: "42P01",
        message_count: 2,
      },
    );

    const permissionErrorSql = vi.fn((first: unknown) => {
      if (Array.isArray(first) && "raw" in first) {
        return Promise.reject(pgError("42501", "permission denied"));
      }
      return { values: first };
    }) as unknown as postgres.Sql;
    await expect(
      loadMessageAttachments(
        permissionErrorSql,
        "mgmt_alice",
        "human_alice",
        ["msg_1"],
        { baseUrl: "http://teamhub.test", token: "tok", fetch: fetchMock },
      ),
    ).rejects.toThrow("permission denied");
  });

  it("completes collectDaily without crashing and leaks 0 attachments when subject_message_attachments returns 42P01", async () => {
    const logSpy = vi
      .spyOn(memoryLogger(), "log")
      .mockImplementation(() => undefined);
    const subject: AnotherMeSubject = {
      tenantId: "tenant_1",
      agentActorId: "agent_actor_alice",
      agentManagementId: "mgmt_alice",
      agentDisplayName: "Alice AnotherMe",
      representedHumanActorId: "human_alice",
      representedHumanDisplayName: "Alice",
      representedHumanAccountId: "account_alice",
      memorySubjectKey: "mgmt_alice",
    };
    const executedQueries: string[] = [];
    const fakeSql = vi.fn((first: unknown) => {
      if (Array.isArray(first) && "raw" in first) {
        const query = first.join(" ");
        executedQueries.push(query);
        if (query.includes("memory_source.subject_rooms")) {
          return Promise.resolve([
            {
              tenant_id: "tenant_1",
              room_id: "room_shared",
              room_name: "Shared Room",
              room_created_by_actor_id: "human_bob",
              agent_actor_id: "agent_actor_alice",
              agent_management_id: "mgmt_alice",
              represented_human_actor_id: "human_alice",
              agent_is_member: true,
              represented_human_is_member: true,
            },
          ]);
        }
        if (query.includes("memory_source.subject_conversation_messages")) {
          return Promise.resolve([
            {
              id: "msg_post_rejoin",
              room_id: "room_shared",
              author_actor_id: "human_bob",
              author_display_name: "Bob",
              author_kind: "human",
              message_kind: "conversation",
              body: "Post-rejoin note",
              created_at: new Date("2026-09-18T04:00:00.000Z"),
            },
          ]);
        }
        if (query.includes("memory_source.subject_message_attachments")) {
          return Promise.reject(
            pgError(
              "42P01",
              'relation "memory_source.subject_message_attachments" does not exist',
            ),
          );
        }
        if (query.includes("memory_source.message_attachments")) {
          return Promise.reject(
            new Error("Legacy message_attachments view must not be queried"),
          );
        }
        return Promise.reject(new Error(`Unexpected query: ${query}`));
      }
      return { values: first };
    }) as unknown as postgres.Sql;
    mocks.memoryDatabase.mockReturnValue(fakeSql);

    const memoryRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-sec-3584-"),
    );
    try {
      const collection = await collectDaily(
        {
          date: "2026-09-18",
          memoryRoot,
          includeExistingMemoryFiles: false,
        },
        [subject],
      );

      expect(collection.rooms).toHaveLength(1);
      expect(collection.rooms[0]?.messages).toHaveLength(1);
      expect(collection.rooms[0]?.messages[0]).toMatchObject({
        id: "msg_post_rejoin",
        attachments: [],
      });
      expect(
        executedQueries.some((query) =>
          query.includes("memory_source.subject_message_attachments"),
        ),
      ).toBe(true);
      expect(
        executedQueries.some((query) =>
          query.includes("memory_source.message_attachments"),
        ),
      ).toBe(false);
      expect(logSpy).toHaveBeenCalledExactlyOnceWith(
        "warn",
        "memory.subject_message_attachments_unavailable",
        {
          code: "42P01",
          message_count: 1,
        },
      );
    } finally {
      await fs.rm(memoryRoot, { recursive: true, force: true });
    }
  });
});
