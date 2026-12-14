import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { parseSnoozeDurationMs } from "./inbox-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const sampleInboxPayload = {
  generated_at: "2026-12-14T10:00:00Z",
  counts: { needs_you: 2, waiting: 1, snoozed: 1 },
  decisions: [
    {
      decision_id: "dec_1",
      message_id: "msg_1",
      room_id: "room_one",
      room_name: "Ops",
      room_kind: "room",
      created_at: "2026-12-14T09:50:00Z",
      snoozed: false,
      room_member_decision_allowed: false,
      card_kind: "cli_action_confirmation",
      card_title: "Confirm room.delete",
      card_status: "pending",
    },
  ],
  waiting_work_items: [
    {
      work_item_id: "workitem_1",
      number: 7,
      kind: "task",
      title: "Ship release",
      state: "waiting",
      priority: "high",
      origin_room_id: "room_one",
      origin_room_name: "Ops",
      needs_approval: true,
      pending_decision_ids: ["dec_1"],
      snoozed: false,
      created_at: "2026-12-14T09:00:00Z",
      updated_at: "2026-12-14T09:30:00Z",
    },
  ],
  herdr_terminals: [
    {
      id: "comp_1/term_1",
      computer_id: "comp_1",
      computer_name: "Mac Studio",
      computer_online: true,
      address: "term_1",
      turn: 4,
      status_ms: 1200,
      cwd: "[redacted-path]",
      block_kind: "question",
      block_reason: "Waiting for answer",
      updated_at: "2026-12-14T09:55:00Z",
      snoozed: false,
    },
  ],
  due_tracking_items: [
    {
      id: "track_1",
      kind: "todo",
      content: "Review PR",
      due_at: "2026-12-14T09:00:00Z",
      source_ref: "room:room_one",
      overdue: true,
      created_at: "2026-12-13T09:00:00Z",
      updated_at: "2026-12-13T09:00:00Z",
      snoozed: false,
    },
  ],
  decisions_read_only_note:
    "Pending decisions are read-only for Agents and must be approved or denied by the Human in the UI.",
};

async function runConfigured(
  args: readonly string[],
  options: {
    scope?: { kind: "room" | "task"; id: string };
    responder?: (request: Request) => Response | Promise<Response>;
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-inbox-cli-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    scope: options.scope ?? { kind: "room", id: "room_one" },
  });
  const requests: {
    method: string;
    path: string;
    search: string;
    headers: Headers;
    body?: unknown;
  }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const text = await request.clone().text();
    requests.push({
      method: request.method,
      path: url.pathname,
      search: url.search,
      headers: request.headers,
      ...(text ? { body: JSON.parse(text) as unknown } : {}),
    });
    if (options.responder) {
      return await options.responder(request);
    }
    if (url.pathname === "/api/agent/v1/inbox/needs-you") {
      return Response.json(sampleInboxPayload);
    }
    if (url.pathname === "/api/agent/v1/inbox/needs-you/snooze") {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return Response.json({
        item_kind: parsed.item_kind,
        item_id: parsed.item_id,
        snoozed: true,
        snoozed_until: parsed.snoozed_until,
      });
    }
    return Response.json({
      item_kind: "decision",
      item_id: "dec_1",
      snoozed: false,
    });
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd: root,
    env,
    fetch: fetcher,
    stdout: (chunk) => {
      stdout.push(chunk);
    },
    stderr: (chunk) => {
      stderr.push(chunk);
    },
  });
  return {
    code,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    requests,
  };
}

describe("inbox CLI commands", () => {
  it("parses valid snooze durations and rejects malformed or out-of-range durations", () => {
    expect(parseSnoozeDurationMs("30m")).toBe(30 * 60_000);
    expect(parseSnoozeDurationMs("2h")).toBe(2 * 3_600_000);
    expect(parseSnoozeDurationMs("1d")).toBe(86_400_000);
    expect(parseSnoozeDurationMs("1w")).toBe(7 * 86_400_000);
    expect(parseSnoozeDurationMs("1h30m")).toBe(90 * 60_000);

    for (const bad of ["", "0m", "-5m", "15s", "abc", "400d", "1h-30m"]) {
      expect(() => parseSnoozeDurationMs(bad), bad).toThrow();
    }
  });

  it("lists Needs You inbox with query params, JSON output, and human-readable text", async () => {
    const jsonRes = await runConfigured([
      "inbox",
      "list",
      "--include-snoozed",
      "--limit",
      "25",
      "--json",
    ]);
    expect(jsonRes.code, jsonRes.stderr).toBe(0);
    expect(jsonRes.requests).toHaveLength(1);
    expect(jsonRes.requests[0]?.method).toBe("GET");
    expect(jsonRes.requests[0]?.path).toBe("/api/agent/v1/inbox/needs-you");
    expect(jsonRes.requests[0]?.search).toBe("?include_snoozed=true&limit=25");
    const parsed = JSON.parse(jsonRes.stdout) as typeof sampleInboxPayload;
    expect(parsed.counts.needs_you).toBe(2);
    expect(parsed.decisions_read_only_note).toContain("read-only");

    const textRes = await runConfigured(["inbox", "list"]);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("Needs You Inbox: needs_you=2");
    expect(textRes.stdout).toContain("Pending decisions (Human-only in UI):");
    expect(textRes.stdout).toContain("Waiting Work Items:");
    expect(textRes.stdout).toContain("Blocked Herdr Terminals:");
    expect(textRes.stdout).toContain("Due Tracking Items:");

    const badLimit = await runConfigured(["inbox", "list", "--limit", "500"]);
    expect(badLimit.code).toBe(2);
    expect(badLimit.requests).toHaveLength(0);
  });

  it("snoozes via --for or --until, forwards --operation-id, and rejects conflicting/missing deadline flags", async () => {
    const forRes = await runConfigured([
      "inbox",
      "snooze",
      "--kind",
      "decision",
      "--id",
      "dec_1",
      "--for",
      "2h",
      "--operation-id",
      "op_snooze_1",
      "--json",
    ]);
    expect(forRes.code, forRes.stderr).toBe(0);
    expect(forRes.requests).toHaveLength(1);
    expect(forRes.requests[0]?.path).toBe(
      "/api/agent/v1/inbox/needs-you/snooze",
    );
    expect(forRes.requests[0]?.headers.get("x-teamhub-operation-id")).toBe(
      "op_snooze_1",
    );
    const body = forRes.requests[0]?.body as Record<string, unknown>;
    expect(body.item_kind).toBe("decision");
    expect(body.item_id).toBe("dec_1");
    expect(body.operation_id).toBe("op_snooze_1");
    expect(typeof body.snoozed_until).toBe("string");
    expect(Date.parse(String(body.snoozed_until))).toBeGreaterThan(Date.now());

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const untilRes = await runConfigured([
      "inbox",
      "snooze",
      "--kind",
      "work_item",
      "--id",
      "workitem_1",
      "--until",
      futureIso,
    ]);
    expect(untilRes.code, untilRes.stderr).toBe(0);
    expect(untilRes.stdout).toContain("Snoozed work_item workitem_1 until");

    // Passing both --until and --for is rejected.
    const both = await runConfigured([
      "inbox",
      "snooze",
      "--kind",
      "decision",
      "--id",
      "dec_1",
      "--for",
      "1h",
      "--until",
      futureIso,
    ]);
    expect(both.code).toBe(2);
    expect(both.requests).toHaveLength(0);

    // Passing neither --until nor --for is rejected.
    const neither = await runConfigured([
      "inbox",
      "snooze",
      "--kind",
      "decision",
      "--id",
      "dec_1",
    ]);
    expect(neither.code).toBe(2);
    expect(neither.requests).toHaveLength(0);

    // Past --until is rejected.
    const past = await runConfigured([
      "inbox",
      "snooze",
      "--kind",
      "decision",
      "--id",
      "dec_1",
      "--until",
      "2020-01-01T00:00:00Z",
    ]);
    expect(past.code).toBe(2);
    expect(past.requests).toHaveLength(0);

    // Malformed --until without timezone offset is rejected.
    const noTz = await runConfigured([
      "inbox",
      "snooze",
      "--kind",
      "decision",
      "--id",
      "dec_1",
      "--until",
      "2030-01-01T00:00:00",
    ]);
    expect(noTz.code).toBe(2);
    expect(noTz.requests).toHaveLength(0);
  });

  it("unsnoozes an item and blocks mutations in Task context", async () => {
    const res = await runConfigured([
      "inbox",
      "unsnooze",
      "--kind",
      "tracking_item",
      "--id",
      "track_1",
      "--operation-id",
      "op_unsnooze_1",
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.requests).toHaveLength(1);
    expect(res.requests[0]?.path).toBe(
      "/api/agent/v1/inbox/needs-you/unsnooze",
    );
    expect(res.requests[0]?.body).toEqual({
      item_kind: "tracking_item",
      item_id: "track_1",
      operation_id: "op_unsnooze_1",
    });
    expect(res.stdout).toContain("Unsnoozed");

    const taskRes = await runConfigured(
      ["inbox", "unsnooze", "--kind", "decision", "--id", "dec_1"],
      { scope: { kind: "task", id: "task_1" } },
    );
    expect(taskRes.code).toBe(4);
    expect(taskRes.requests).toHaveLength(0);
  });
});
