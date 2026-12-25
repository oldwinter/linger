import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryClient,
  type MemoryDocument,
} from "../../../../src/agent/agent-features/agent-memory/client.js";

const baseDocument: MemoryDocument = {
  revision: 3,
  summary: "",
  memory: "",
  cursors: {},
  sessions: {},
  pending: {
    stage: "extract",
    prompt: "extract prompt",
    attempt: 2,
    target: "computer-1\u0000codex\u0000gpt-5.4",
  },
};

describe("createMemoryClient rolling-deploy pending.target retry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("requests a scoped runtime view without adding a round trip", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => Response.json(baseDocument));
    const client = createMemoryClient({
      baseUrl: "http://teamhub.test",
      serviceToken: "test",
    });
    await client.read("agent-1", undefined, { roomId: "room & one" });
    await client.read("agent-1", undefined, {});
    await client.read("agent-1");
    expect(
      fetchSpy.mock.calls.map(([url]) =>
        Object.fromEntries(
          new URL(url instanceof Request ? url.url : url).searchParams,
        ),
      ),
    ).toEqual([
      { view: "runtime", room_id: "room & one" },
      { view: "runtime" },
      { view: "maintenance" },
    ]);
  });

  it("cancels the 400 response body and retries once without pending.target", async () => {
    const sentBodies: MemoryDocument[] = [];
    const cancelSpy = vi.fn(async () => {});
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as MemoryDocument;
        sentBodies.push(body);
        if (body.pending?.target !== undefined) {
          const response = new Response(
            JSON.stringify({ error: { code: "invalid_request" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
          vi.spyOn(response.body!, "cancel").mockImplementation(cancelSpy);
          return response;
        }
        return new Response(JSON.stringify({ ...body, revision: 4 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

    const client = createMemoryClient({
      baseUrl: "http://teamhub.test",
      serviceToken: "token-1",
    });

    const committed = await client.commit("agent-1", baseDocument);
    expect(committed.revision).toBe(4);
    expect(committed.pending?.target).toBe(baseDocument.pending!.target);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(sentBodies[0]?.pending?.target).toBe(
      "computer-1\u0000codex\u0000gpt-5.4",
    );
    expect(sentBodies[1]?.pending).toEqual({
      stage: "extract",
      prompt: "extract prompt",
      attempt: 2,
    });
    expect("target" in (sentBodies[1]?.pending ?? {})).toBe(false);
    const legacy = sentBodies[1]!;
    fetchSpy
      .mockResolvedValueOnce(Response.json({ ...legacy, revision: 4 }))
      .mockResolvedValueOnce(Response.json({ ...legacy, revision: 5 }));
    expect((await client.read("agent-1")).pending?.target).toBe(
      baseDocument.pending!.target,
    );
    expect((await client.read("agent-1")).pending?.target).toBeUndefined();
  });

  it("does not retry HTTP 400 when pending.target is absent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: { code: "invalid_request" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );

    const client = createMemoryClient({
      baseUrl: "http://teamhub.test",
      serviceToken: "token-1",
    });

    const { target: _omitted, ...pendingWithoutTarget } = baseDocument.pending!;
    await expect(
      client.commit("agent-1", {
        ...baseDocument,
        pending: pendingWithoutTarget,
      }),
    ).rejects.toThrow("Agent memory request failed (400)");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("never silently strips salvaged_journals or retired_entries on HTTP 400 validation errors (P1-4)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: "INVALID_REQUEST",
            message: "Invalid Agent memory limits",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    );

    const client = createMemoryClient({
      baseUrl: "http://teamhub.test",
      serviceToken: "token-1",
    });

    await expect(
      client.commit("agent-1", {
        revision: 3,
        summary: "Pruned",
        memory: "## Notes\n",
        cursors: {},
        sessions: {},
        salvaged_journals: [
          {
            month_key: "2026-12",
            entry_line: "- 2026-12-20 Demoted line",
            occurred_at: "2026-12-20T00:00:00.000Z",
          },
        ],
        retired_entries: [
          {
            normalized_text: "- 2026-12-20 Demoted line",
            fingerprint: "a".repeat(64),
            reason: "salvaged",
            retired_at: "2026-12-20T00:00:00.000Z",
            expires_at: "2027-01-03T00:00:00.000Z",
          },
        ],
      }),
    ).rejects.toThrow("Agent memory request failed (400)");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("retries once without empty retired_entries/salvaged_journals arrays on legacy HTTP 400 without data loss (R2 P3-1)", async () => {
    const sentBodies: MemoryDocument[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_input, init) => {
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as MemoryDocument;
        sentBodies.push(body);
        if (
          body.retired_entries !== undefined ||
          body.salvaged_journals !== undefined
        ) {
          return new Response(
            JSON.stringify({ error: { code: "invalid_request" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return Response.json({ ...body, revision: 4 });
      });

    const client = createMemoryClient({
      baseUrl: "http://teamhub.test",
      serviceToken: "token-1",
    });

    const committed = await client.commit("agent-1", {
      revision: 3,
      summary: "No sidecars",
      memory: "## Notes\n",
      cursors: {},
      sessions: {},
      retired_entries: [],
      salvaged_journals: [],
    });
    expect(committed.revision).toBe(4);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sentBodies[1]?.retired_entries).toBeUndefined();
    expect(sentBodies[1]?.salvaged_journals).toBeUndefined();
  });
});
