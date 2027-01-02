import crypto from "node:crypto";
import type postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { loadMessageAttachments } from "../../src/memory/collector.js";

describe("loadMessageAttachments concurrent 404/403 graceful skip and subject scoping", () => {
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
});
