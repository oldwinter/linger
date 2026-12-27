import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { estimateTokens } from "./output-budget.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { requestUrlText } from "./test-support/fetch-text.js";

const roots: string[] = [];

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function createEventsFixture(fetchImpl: typeof fetch) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-events-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-events-cfg-"));
  roots.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_events_test_token_123456",
    scope: { kind: "room", id: "room_one" },
  });

  const stdout: string[] = [];
  const stderr: string[] = [];
  const fetcher = vi.fn<typeof fetch>(fetchImpl);

  const run = async (args: readonly string[], signal?: AbortSignal) => {
    stdout.length = 0;
    stderr.length = 0;
    const code = await runCli(args, {
      cwd,
      env,
      fetch: fetcher,
      stdout: (chunk) => {
        stdout.push(chunk);
      },
      stderr: (chunk) => {
        stderr.push(chunk);
      },
      ...(signal ? { signal } : {}),
    });
    return {
      code,
      stdout: stdout.join(""),
      stderr: stderr.join(""),
      lines: stdout
        .join("")
        .split("\n")
        .filter((line) => line.length > 0),
    };
  };

  return { run, fetcher };
}

function ndjsonResponse(lines: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${line}\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "application/x-ndjson",
      "cache-control": "no-store",
    },
  });
}

describe("teamhub events tail", () => {
  it("streams NDJSON events, filters heartbeats by default, and respects --max-events", async () => {
    const requestedUrls: string[] = [];
    const f = createEventsFixture(async (url) => {
      requestedUrls.push(requestUrlText(url));
      return ndjsonResponse([
        JSON.stringify({
          seq: 0,
          type: "heartbeat",
          occurred_at: "2026-12-27T06:00:00Z",
        }),
        JSON.stringify({
          seq: 1,
          type: "message.created",
          occurred_at: "2026-12-27T06:00:01Z",
          room_id: "room_one",
          actor_id: "actor_human_1",
          resource_id: "msg_1",
          excerpt: "First message",
        }),
        JSON.stringify({
          seq: 0,
          type: "heartbeat",
          occurred_at: "2026-12-27T06:00:02Z",
        }),
        JSON.stringify({
          seq: 2,
          type: "confirmation.updated",
          occurred_at: "2026-12-27T06:00:03Z",
          room_id: "room_one",
          resource_id: "dec_1",
          status: "approved",
        }),
        JSON.stringify({
          seq: 3,
          type: "run.updated",
          occurred_at: "2026-12-27T06:00:04Z",
          room_id: "room_one",
          resource_id: "run_1",
          status: "completed",
        }),
      ]);
    });

    const res = await f.run([
      "events",
      "tail",
      "--room-id",
      "room_one",
      "--types",
      "message.created,confirmation.updated",
      "--format",
      "ndjson",
      "--max-events",
      "2",
      "--timeout",
      "10s",
    ]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.lines).toHaveLength(2);
    expect(JSON.parse(res.lines[0]!)).toMatchObject({
      seq: 1,
      type: "message.created",
      resource_id: "msg_1",
    });
    expect(JSON.parse(res.lines[1]!)).toMatchObject({
      seq: 2,
      type: "confirmation.updated",
      resource_id: "dec_1",
      status: "approved",
    });

    const parsedUrl = new URL(requestedUrls[0]!);
    expect(parsedUrl.pathname).toBe("/api/agent/v1/events/stream");
    expect(parsedUrl.searchParams.get("room_id")).toBe("room_one");
    expect(parsedUrl.searchParams.get("types")).toBe(
      "message.created,confirmation.updated",
    );
    expect(parsedUrl.searchParams.get("max_events")).toBe("2");
    expect(parsedUrl.searchParams.get("timeout_seconds")).toBe("10");

    // With --include-heartbeats, heartbeat frames are emitted without counting toward --max-events.
    const hbRes = await f.run([
      "events",
      "tail",
      "--format",
      "ndjson",
      "--include-heartbeats",
      "--max-events",
      "1",
    ]);
    expect(hbRes.code).toBe(0);
    expect(hbRes.lines).toHaveLength(2);
    expect(JSON.parse(hbRes.lines[0]!)).toMatchObject({
      seq: 0,
      type: "heartbeat",
    });
    expect(JSON.parse(hbRes.lines[1]!)).toMatchObject({
      seq: 1,
      type: "message.created",
    });
  });

  it("applies Wave 2 --fields and --compact per NDJSON event line and supports readable text format", async () => {
    const sample = [
      JSON.stringify({
        seq: 1,
        type: "message.created",
        occurred_at: "2026-12-27T06:00:01Z",
        room_id: "room_one",
        actor_id: "actor_human_1",
        resource_id: "msg_1",
        status: "",
        excerpt: "Hello\nworld",
      }),
    ];
    const f = createEventsFixture(async () => ndjsonResponse(sample));

    const projected = await f.run([
      "events",
      "tail",
      "--format",
      "ndjson",
      "--fields",
      "seq,type,resource_id",
      "--compact",
    ]);
    expect(projected.code).toBe(0);
    expect(projected.lines).toHaveLength(1);
    expect(JSON.parse(projected.lines[0]!)).toEqual({
      seq: 1,
      type: "message.created",
      resource_id: "msg_1",
    });

    const textRes = await f.run(["events", "tail"]);
    expect(textRes.code).toBe(0);
    expect(textRes.lines).toHaveLength(1);
    expect(textRes.lines[0]).toContain("[#1]");
    expect(textRes.lines[0]).toContain("message.created");
    expect(textRes.lines[0]).toContain("room=room_one");
    expect(textRes.lines[0]).toContain('"Hello world"');
  });

  it("bounds events tail NDJSON lines with --max-tokens without corrupting IDs or dropping required schema fields (#2741)", async () => {
    const cjkExcerpt =
      "\u8fd9\u662f\u4e00\u6761\u5f88\u957f\u7684\u4e2d\u6587\u6d88\u606f\u6458\u8981\uff0c\u7528\u4e8e\u9a8c\u8bc1\u4e8b\u4ef6\u6d41\u9884\u7b97\u622a\u65ad\u3002".repeat(
        4,
      );
    const sample = [
      JSON.stringify({
        seq: 1,
        type: "message.created",
        occurred_at: "2026-12-27T06:00:01Z",
        room_id: "room_abc123456789",
        actor_id: "actor_1234567890abcdef",
        resource_id: "msg_1234567890abcdef",
        excerpt: cjkExcerpt,
      }),
    ];
    const f = createEventsFixture(async () => ndjsonResponse(sample));

    const res64 = await f.run(["events", "tail", "--max-tokens", "64"]);
    expect(res64.code).toBe(0);
    expect(res64.stderr).toBe("");
    expect(res64.lines).toHaveLength(1);
    expect(estimateTokens(res64.lines[0]!)).toBeLessThanOrEqual(64);
    const parsed64 = JSON.parse(res64.lines[0]!) as Record<string, unknown> & {
      _budget: {
        truncated: boolean;
        max_tokens: number;
        estimated_tokens: number;
        omitted_items: number;
      };
    };
    expect(parsed64.seq).toBe(1);
    expect(parsed64.type).toBe("message.created");
    expect(parsed64.occurred_at).toBe("2026-12-27T06:00:01Z");
    expect(parsed64.room_id).toBe("room_abc123456789");
    expect(parsed64.actor_id).toBeUndefined();
    expect(parsed64.resource_id).toBeUndefined();
    expect(parsed64._budget.truncated).toBe(true);
    expect(parsed64._budget.max_tokens).toBe(64);
    expect(parsed64._budget.omitted_items).toBeGreaterThan(0);
    expect(parsed64._budget.estimated_tokens).toBe(
      estimateTokens(res64.lines[0]!),
    );
    expect(parsed64._budget.estimated_tokens).toBeLessThanOrEqual(64);

    const res96 = await f.run(["events", "tail", "--max-tokens", "96"]);
    expect(res96.code).toBe(0);
    expect(res96.stderr).toBe("");
    expect(res96.lines).toHaveLength(1);
    expect(estimateTokens(res96.lines[0]!)).toBeLessThanOrEqual(96);
    const parsed96 = JSON.parse(res96.lines[0]!) as Record<string, unknown> & {
      _budget: {
        truncated: boolean;
        max_tokens: number;
        estimated_tokens: number;
      };
    };
    expect(parsed96.seq).toBe(1);
    expect(parsed96.type).toBe("message.created");
    expect(parsed96.occurred_at).toBe("2026-12-27T06:00:01Z");
    expect(parsed96.room_id).toBe("room_abc123456789");
    expect(parsed96.actor_id).toBe("actor_1234567890abcdef");
    expect(parsed96.resource_id).toBe("msg_1234567890abcdef");
    expect(typeof parsed96.excerpt).toBe("string");
    expect((parsed96.excerpt as string).endsWith("...")).toBe(true);
    expect(parsed96._budget.truncated).toBe(true);
    expect(parsed96._budget.estimated_tokens).toBeLessThanOrEqual(96);
  });

  it("exits cleanly with code 0 when --until-idle elapses even while heartbeats arrive", async () => {
    const encoder = new TextEncoder();
    const f = createEventsFixture(async () => {
      let intervalId: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({
                seq: 1,
                type: "message.created",
                occurred_at: "2026-12-27T06:00:01Z",
                room_id: "room_one",
                resource_id: "msg_idle_1",
              })}\n`,
            ),
          );
          intervalId = setInterval(() => {
            try {
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    seq: 0,
                    type: "heartbeat",
                    occurred_at: "2026-12-27T06:00:02Z",
                  })}\n`,
                ),
              );
            } catch {
              if (intervalId) clearInterval(intervalId);
            }
          }, 30);
        },
        cancel() {
          if (intervalId) clearInterval(intervalId);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    });

    const res = await f.run([
      "events",
      "tail",
      "--json",
      "--until-idle",
      "120ms",
      "--timeout",
      "5s",
    ]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.lines).toHaveLength(1);
    expect(JSON.parse(res.lines[0]!)).toMatchObject({
      seq: 1,
      type: "message.created",
      resource_id: "msg_idle_1",
    });
  });

  it("handles an immediate initial heartbeat frame cleanly without resetting --until-idle or emitting when --include-heartbeats is false", async () => {
    const encoder = new TextEncoder();
    const f = createEventsFixture(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `${JSON.stringify({
                seq: 0,
                type: "heartbeat",
                occurred_at: "2026-12-27T06:00:00Z",
              })}\n`,
            ),
          );
          // Leave stream open with zero workspace events so --until-idle must close it.
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "application/x-ndjson",
          "cache-control": "no-store",
        },
      });
    });

    const startedAt = Date.now();
    const silentRes = await f.run([
      "events",
      "tail",
      "--json",
      "--until-idle",
      "120ms",
      "--timeout",
      "5s",
    ]);
    const elapsedMs = Date.now() - startedAt;
    expect(silentRes.code).toBe(0);
    expect(silentRes.stderr).toBe("");
    expect(silentRes.lines).toHaveLength(0);
    expect(elapsedMs).toBeLessThan(1500);

    const verboseRes = await f.run([
      "events",
      "tail",
      "--json",
      "--include-heartbeats",
      "--until-idle",
      "120ms",
      "--timeout",
      "5s",
    ]);
    expect(verboseRes.code).toBe(0);
    expect(verboseRes.stderr).toBe("");
    expect(verboseRes.lines).toHaveLength(1);
    expect(JSON.parse(verboseRes.lines[0]!)).toMatchObject({
      seq: 0,
      type: "heartbeat",
    });
  });

  it("handles malformed NDJSON lines and HTTP errors cleanly", async () => {
    const malformed = createEventsFixture(async () =>
      ndjsonResponse(["{not-valid-json"]),
    );
    const badLineRes = await malformed.run(["events", "tail", "--json"]);
    expect(badLineRes.code).toBe(1);
    expect(JSON.parse(badLineRes.stderr).error.code).toBe("invalid_response");

    const forbidden = createEventsFixture(async () =>
      Response.json(
        {
          error: {
            code: "not_found",
            message: "Room not found",
            request_id: "req_room_404",
          },
        },
        { status: 404 },
      ),
    );
    const nfRes = await forbidden.run([
      "events",
      "tail",
      "--room-id",
      "room_secret",
      "--json",
    ]);
    expect(nfRes.code).toBe(5);
    expect(JSON.parse(nfRes.stderr).error.code).toBe("not_found");
  });

  it("rejects leading-hyphen option values and out-of-range arguments with exit code 2 and fix_arguments", async () => {
    const f = createEventsFixture(async () => {
      throw new Error("should not reach network");
    });

    for (const args of [
      ["events", "tail", "--room-id", "--json"],
      ["events", "tail", "--room-id", "room:abc", "--json"],
      ["events", "tail", "--types", "--json"],
      ["events", "tail", "--types", "unknown.event", "--json"],
      ["events", "tail", "--format", "--json"],
      ["events", "tail", "--format", "yaml", "--json"],
      ["events", "tail", "--until-idle", "-1s", "--json"],
      ["events", "tail", "--until-idle", "50ms", "--json"],
      ["events", "tail", "--max-events", "--json"],
      ["events", "tail", "--max-events", "0", "--json"],
      ["events", "tail", "--max-events", "501", "--json"],
      ["events", "tail", "--timeout", "--json"],
      ["events", "tail", "--timeout=-5s", "--json"],
      ["events", "tail", "--timeout", "500ms", "--json"],
      ["events", "tail", "--timeout", "6m", "--json"],
    ]) {
      const res = await f.run(args);
      expect(res.code, args.join(" ")).toBe(2);
      const errBody = JSON.parse(res.stderr).error as Record<string, unknown>;
      expect(errBody.next_action, args.join(" ")).toBe("fix_arguments");
      expect(errBody.retryable, args.join(" ")).toBe(false);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("discovers events tail offline in English and Chinese via capabilities search", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-events-cap-"));
    roots.push(cwd);
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new Error("offline search must not call fetch");
    });

    for (const query of ["events tail", "\u4e8b\u4ef6\u6d41"]) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(["capabilities", "search", query, "--json"], {
        cwd,
        env: { HOME: path.join(cwd, "missing-home") },
        fetch: fetcher,
        stdout: (chunk) => {
          out.push(chunk);
        },
        stderr: (chunk) => {
          err.push(chunk);
        },
      });
      expect(code, query).toBe(0);
      expect(err.join(""), query).toBe("");
      const payload = JSON.parse(out.join("")) as {
        matches: Array<{ command: string }>;
      };
      expect(
        payload.matches.some((m) => m.command === "events tail"),
        `expected events tail for "${query}"`,
      ).toBe(true);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});
