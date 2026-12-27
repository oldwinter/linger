import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { commandSchema, findCommand } from "./domain-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { requestUrlText } from "./test-support/fetch-text.js";

const roots: string[] = [];

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function createFixture(fetchImpl: typeof fetch) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-composite-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-composite-cfg-"));
  roots.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_composite_test_token_123456",
    scope: { kind: "room", id: "room_one" },
  });
  const fetcher = vi.fn<typeof fetch>(fetchImpl);
  const run = async (args: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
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
    });
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  };
  return { fetcher, run };
}

const sampleBriefPayload = {
  generated_at: "2026-12-27T08:00:00Z",
  window_hours: 48,
  pending_confirmations: [
    {
      request_id: "dec_1",
      action: "room.delete",
      room_id: "room_one",
      status: "pending",
      summary: "Delete stale room",
      expires_at: "2026-12-27T08:10:00Z",
    },
  ],
  active_work_items: [
    {
      id: "wi_1",
      room_id: "room_one",
      title: "Ship Wave 6",
      status: "in_progress",
      updated_at: "2026-12-27T07:55:00Z",
    },
  ],
  recent_failed_runs: [
    {
      run_id: "run_fail_1",
      room_id: "room_one",
      status: "failed",
      error_summary: "Upstream timeout",
      updated_at: "2026-12-27T07:50:00Z",
    },
  ],
  active_goals: [
    {
      id: "goal_1",
      title: "Complete AI-Native CLI",
      status: "active",
      health: "on_track",
      progress_percent: 95,
      target_date: "2026-12-31",
    },
  ],
  summary_counts: {
    pending_confirmations: 1,
    active_work_items: 1,
    recent_failed_runs: 1,
    active_goals: 1,
    truncated: false,
  },
};

const sampleCatchupPayload = {
  room: {
    id: "room_alpha",
    name: "Engineering",
    kind: "room",
  },
  window: {
    since: "2026-12-27T02:00:00Z",
    until: "2026-12-27T08:00:00Z",
    message_count: 1,
    truncated: false,
  },
  highlights: [
    {
      message_id: "msg_1",
      author_actor_id: "actor_human_1",
      author_display_name: "Alice",
      author_kind: "human",
      message_kind: "conversation",
      excerpt: "All Wave 6 gates are green.",
      created_at: "2026-12-27T07:45:00Z",
    },
  ],
  open_work_items: [
    {
      id: "wi_1",
      room_id: "room_alpha",
      title: "Push final branch",
      status: "open",
      updated_at: "2026-12-27T07:40:00Z",
    },
  ],
  pending_confirmations: [],
  recent_runs: [
    {
      run_id: "run_1",
      agent_actor_id: "actor_agent_1",
      status: "completed",
      summary: "Verified contracts",
      updated_at: "2026-12-27T07:35:00Z",
    },
  ],
};

describe("teamhub brief today and room catchup commands", () => {
  it("brief today validates flags, rejects leading-hyphen values, renders text & JSON, and composes with Wave 2 output budgets", async () => {
    const def = findCommand(["brief", "today"])!;
    expect(def.readOnly).toBe(true);
    expect(def.tier).toBe("A");
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const requestedUrls: string[] = [];
    const { run, fetcher } = createFixture(async (url) => {
      requestedUrls.push(requestUrlText(url));
      return Response.json(sampleBriefPayload, {
        headers: { "cache-control": "no-store" },
      });
    });

    // JSON output + query params.
    const jsonRes = await run([
      "brief",
      "today",
      "--window-hours",
      "48",
      "--limit",
      "5",
      "--json",
    ]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
    expect(validate(parsed), ajv.errorsText(validate.errors)).toBe(true);
    expect(requestedUrls[0]).toBe(
      "https://teamhub.test/api/agent/v1/brief/today?window_hours=48&limit=5",
    );

    // Readable text rendering.
    const textRes = await run(["brief", "today"]);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("Daily Brief (window=48h");
    expect(textRes.stdout).toContain("Pending Confirmations:");
    expect(textRes.stdout).toContain("Active Work Items:");
    expect(textRes.stdout).toContain("Recent Failed Runs:");
    expect(textRes.stdout).toContain("Active Goals:");

    // Wave 2 --fields + --compact + --max-tokens interop.
    const budgeted = await run([
      "brief",
      "today",
      "--fields",
      "window_hours,summary_counts",
      "--compact",
      "--max-tokens",
      "128",
      "--json",
    ]);
    expect(budgeted.code).toBe(0);
    expect(JSON.parse(budgeted.stdout)).toEqual({
      window_hours: 48,
      summary_counts: {
        pending_confirmations: 1,
        active_work_items: 1,
        recent_failed_runs: 1,
        active_goals: 1,
        truncated: false,
      },
    });
    expect(fetcher).toHaveBeenCalledTimes(3);

    // Invalid flag values & leading-hyphen rejection -> exit 2 fix_arguments without calling fetch.
    const badCases: ReadonlyArray<readonly string[]> = [
      ["brief", "today", "--window-hours", "0", "--json"],
      ["brief", "today", "--window-hours", "169", "--json"],
      ["brief", "today", "--window-hours", "--limit", "--json"],
      ["brief", "today", "--limit", "0", "--json"],
      ["brief", "today", "--limit", "26", "--json"],
      ["brief", "today", "--limit", "--json"],
    ];
    for (const argv of badCases) {
      const bad = await run(argv);
      expect(bad.code, argv.join(" ")).toBe(2);
      const err = JSON.parse(bad.stderr) as {
        error: { next_action: string };
      };
      expect(err.error.next_action, argv.join(" ")).toBe("fix_arguments");
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("room catchup sends since_hours or RFC3339 since, validates --room-id, renders text/JSON, and composes with Wave 2 budgets", async () => {
    const def = findCommand(["room", "catchup"])!;
    expect(def.readOnly).toBe(true);
    expect(def.tier).toBe("A");
    expect(def.options).toHaveProperty("--room-id");
    expect(def.options).not.toHaveProperty("--room");

    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const requestedUrls: URL[] = [];
    const { run, fetcher } = createFixture(async (url) => {
      requestedUrls.push(new URL(requestUrlText(url)));
      return Response.json(sampleCatchupPayload, {
        headers: { "cache-control": "no-store" },
      });
    });

    // Whole-hour duration uses since_hours.
    const resHours = await run([
      "room",
      "catchup",
      "--room-id",
      "room_alpha",
      "--since",
      "6h",
      "--limit",
      "20",
      "--json",
    ]);
    expect(resHours.code).toBe(0);
    const parsed = JSON.parse(resHours.stdout) as Record<string, unknown>;
    expect(validate(parsed), ajv.errorsText(validate.errors)).toBe(true);
    expect(requestedUrls[0]?.pathname).toBe(
      "/api/agent/v1/rooms/room_alpha/catchup",
    );
    expect(requestedUrls[0]?.searchParams.get("since_hours")).toBe("6");
    expect(requestedUrls[0]?.searchParams.get("since")).toBeNull();
    expect(requestedUrls[0]?.searchParams.get("limit")).toBe("20");

    // Sub-hour duration (30m) sends RFC3339 since timestamp.
    const resMins = await run([
      "room",
      "catchup",
      "--room-id",
      "room_alpha",
      "--since",
      "30m",
      "--json",
    ]);
    expect(resMins.code).toBe(0);
    expect(requestedUrls[1]?.searchParams.get("since_hours")).toBeNull();
    const sentSince = requestedUrls[1]?.searchParams.get("since");
    expect(sentSince).toBeTruthy();
    expect(Number.isNaN(Date.parse(sentSince!))).toBe(false);

    // Readable text output.
    const textRes = await run(["room", "catchup", "--room-id", "room_alpha"]);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain(
      "Room Catchup: Engineering (room_alpha, room)",
    );
    expect(textRes.stdout).toContain("All Wave 6 gates are green.");

    // Wave 2 --fields + --compact + --max-tokens interop.
    const budgeted = await run([
      "room",
      "catchup",
      "--room-id",
      "room_alpha",
      "--fields",
      "room.id,window.message_count",
      "--compact",
      "--max-tokens",
      "128",
      "--json",
    ]);
    expect(budgeted.code).toBe(0);
    expect(JSON.parse(budgeted.stdout)).toEqual({
      room: { id: "room_alpha" },
      window: { message_count: 1 },
    });
    expect(fetcher).toHaveBeenCalledTimes(4);

    // Validation & leading-hyphen rejections -> exit 2 fix_arguments with zero HTTP calls.
    const badCases: ReadonlyArray<readonly string[]> = [
      ["room", "catchup", "--json"],
      ["room", "catchup", "--room-id", "--since", "6h", "--json"],
      [
        "room",
        "catchup",
        "--room-id",
        "room_alpha",
        "--since",
        "--limit",
        "--json",
      ],
      [
        "room",
        "catchup",
        "--room-id",
        "room_alpha",
        "--since",
        "30s",
        "--json",
      ],
      [
        "room",
        "catchup",
        "--room-id",
        "room_alpha",
        "--since",
        "169h",
        "--json",
      ],
      ["room", "catchup", "--room-id", "room_alpha", "--limit", "0", "--json"],
      [
        "room",
        "catchup",
        "--room-id",
        "room_alpha",
        "--limit",
        "101",
        "--json",
      ],
      ["room", "catchup", "--room-id", "room_alpha", "--limit", "--json"],
    ];
    for (const argv of badCases) {
      const bad = await run(argv);
      expect(bad.code, argv.join(" ")).toBe(2);
      const err = JSON.parse(bad.stderr) as {
        error: { next_action: string };
      };
      expect(err.error.next_action, argv.join(" ")).toBe("fix_arguments");
    }
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});
