import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  fetchTeamHubDocumentVersionContent,
  fetchTeamHubEffectiveMeetingTranscriptContent,
  TeamHubContentHttpError,
  teamHubContentAccess,
} from "../../src/memory/teamhub-content.js";
import { serviceCredential } from "@linger/service-kit/node";

const seed = "test-seed-0123456789abcdef0123456789";

describe("TeamHub content access", () => {
  it("bounds streamed bytes even when Content-Length is absent or incorrect", async () => {
    const canceled = vi.fn();
    const access = {
      baseUrl: "http://teamhub",
      token: "test",
      fetch: vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(6));
              },
              cancel: canceled,
            }),
            { headers: { "Content-Length": "1" } },
          ),
      ),
    };
    await expect(
      fetchTeamHubDocumentVersionContent(access, "tenant", "version", 5),
    ).rejects.toThrow("byte limit");
    expect(canceled).toHaveBeenCalled();
  });
  it("requires the Memory token and defaults TeamHub to the single-host address", () => {
    expect(() => teamHubContentAccess({})).toThrow(
      "LINGER_SECRET_SEED is required",
    );
    expect(teamHubContentAccess({ LINGER_SECRET_SEED: seed }).baseUrl).toBe(
      "http://127.0.0.1:8080",
    );
  });

  it("reads tenant-scoped content through the generated callback client", async () => {
    let request: Request | undefined;
    const content = new TextEncoder().encode("# from TeamHub");
    const access = teamHubContentAccess({
      TEAMHUB_BASE_URL: "https://teamhub.example/base?ignored=1",
      LINGER_SECRET_SEED: seed,
    });
    access.fetch = vi.fn(async (input, init) => {
      request = new Request(input, init);
      return new Response(content, { status: 200 });
    });

    await expect(
      fetchTeamHubDocumentVersionContent(access, "tenant/one", "version/two"),
    ).resolves.toEqual(content);
    expect(request?.url).toBe(
      "https://teamhub.example/base/v0/memory/fetch_session/tenants/tenant%2Fone/document-versions/version%2Ftwo",
    );
    expect(request?.headers.get("authorization")).toBe(
      `Bearer ${serviceCredential("teamhub-internal", { LINGER_SECRET_SEED: seed })}`,
    );
  });

  it.each([0, 3])(
    "retains streamed response chunks when the source reuses a padded buffer at offset %s",
    async (offset) => {
      const payload = new TextEncoder().encode("# from TeamHub stream");
      const chunkSize = 4;
      const shared = new Uint8Array(offset + chunkSize + 2).fill(0x58);
      let cursor = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (cursor >= payload.byteLength) {
              controller.close();
              return;
            }
            const slice = payload.subarray(cursor, cursor + chunkSize);
            cursor += slice.byteLength;
            const view = shared.subarray(offset, offset + slice.byteLength);
            view.set(slice);
            controller.enqueue(view);
          },
        },
        { highWaterMark: 0 },
      );
      const access = {
        baseUrl: "http://teamhub",
        token: "test",
        fetch: vi.fn(async () => new Response(stream, { status: 200 })),
      };

      const content = await fetchTeamHubDocumentVersionContent(
        access,
        "tenant",
        "version",
        payload.byteLength,
      );
      expect(Buffer.from(content).toString("utf8")).toBe(
        "# from TeamHub stream",
      );
    },
  );

  it("forwards subjectActorId query param when supplied", async () => {
    let request: Request | undefined;
    const content = new TextEncoder().encode("# authorized");
    const access = teamHubContentAccess({
      TEAMHUB_BASE_URL: "https://teamhub.example/base",
      LINGER_SECRET_SEED: seed,
    });
    access.fetch = vi.fn(async (input, init) => {
      request = new Request(input, init);
      return new Response(content, { status: 200 });
    });

    await expect(
      fetchTeamHubDocumentVersionContent(
        access,
        "tenant_1",
        "version_1",
        1_000_000,
        undefined,
        "human_alice",
      ),
    ).resolves.toEqual(content);
    expect(request?.url).toBe(
      "https://teamhub.example/base/v0/memory/fetch_session/tenants/tenant_1/document-versions/version_1?subject_actor_id=human_alice",
    );
  });

  it("surfaces non-success responses as TeamHubContentHttpError without falling back to local paths", async () => {
    const access = teamHubContentAccess({
      TEAMHUB_BASE_URL: "http://teamhub",
      LINGER_SECRET_SEED: seed,
    });
    access.fetch = vi.fn(async () => new Response(null, { status: 404 }));

    await expect(
      fetchTeamHubDocumentVersionContent(access, "tenant", "version"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof TeamHubContentHttpError &&
        err.status === 404 &&
        err.message === "TeamHub content read failed with HTTP 404",
    );
  });

  it("reads the owner effective meeting transcript and verifies X-Content-SHA256", async () => {
    let request: Request | undefined;
    const body =
      "# Effective Meeting Transcript\n\n--- Resumed Capture Segment 1 ---\n[00:01:05 - 00:01:12] Alice: Continued decision.\n";
    const payload = new TextEncoder().encode(body);
    const sha256 = crypto.createHash("sha256").update(payload).digest("hex");
    const access = teamHubContentAccess({
      TEAMHUB_BASE_URL: "https://teamhub.example/base",
      LINGER_SECRET_SEED: seed,
    });
    access.fetch = vi.fn(async (input, init) => {
      request = new Request(input, init);
      return new Response(payload, {
        status: 200,
        headers: { "X-Content-SHA256": sha256 },
      });
    });

    const result = await fetchTeamHubEffectiveMeetingTranscriptContent(
      access,
      "tenant_a",
      "cap_123",
      "actor_owner",
    );
    expect(Buffer.from(result.bytes).toString("utf8")).toBe(body);
    expect(result.sha256).toBe(sha256);
    expect(request?.url).toBe(
      "https://teamhub.example/base/v0/memory/fetch_session/tenants/tenant_a/captures/cap_123/transcript?owner_actor_id=actor_owner",
    );

    access.fetch = vi.fn(
      async () =>
        new Response(payload, {
          status: 200,
          headers: { "X-Content-SHA256": "0".repeat(64) },
        }),
    );
    await expect(
      fetchTeamHubEffectiveMeetingTranscriptContent(
        access,
        "tenant_a",
        "cap_123",
        "actor_owner",
      ),
    ).rejects.toThrow("integrity check failed");

    access.fetch = vi.fn(async () => new Response(payload, { status: 200 }));
    await expect(
      fetchTeamHubEffectiveMeetingTranscriptContent(
        access,
        "tenant_a",
        "cap_123",
        "actor_owner",
      ),
    ).rejects.toThrow("integrity header is missing or malformed");

    for (const badHeader of ["", "not-a-sha", "abc123", "z".repeat(64)]) {
      access.fetch = vi.fn(
        async () =>
          new Response(payload, {
            status: 200,
            headers: { "X-Content-SHA256": badHeader },
          }),
      );
      await expect(
        fetchTeamHubEffectiveMeetingTranscriptContent(
          access,
          "tenant_a",
          "cap_123",
          "actor_owner",
        ),
      ).rejects.toThrow("integrity header is missing or malformed");
    }
  });
});
