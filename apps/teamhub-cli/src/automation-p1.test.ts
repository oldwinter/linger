import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { businessCommandDefinitions } from "./business-commands.js";
import { renderBusinessResult } from "./business-render.js";
import { searchCapabilities } from "./capabilities-index.js";
import { runCli } from "./cli.js";
import type {
  CommandArguments,
  CommandInputReader,
} from "./command-definition.js";
import { resolveCommandApproval } from "./command-manifest.js";
import type { TeamHubConfig } from "./config.js";
import { commandDefinitions } from "./domain-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { parseWhereRule } from "./webhook-commands.js";

const tempDirs: string[] = [];

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function createTestEnv(scope?: TeamHubConfig["scope"]): NodeJS.ProcessEnv {
  const dir = mkdtempSync(path.join(os.tmpdir(), "teamhub-auto-p1-cli-"));
  tempDirs.push(dir);
  return writeCliConfig(dir, {
    url: "http://teamhub.test",
    token: "th_agent_test_token",
    scope: scope ?? { kind: "room", id: "room_one" },
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const reader: CommandInputReader = {
  cwd: "/work",
  localPath: (source) => source,
  text: async () => "file body",
  json: async () => ({ type: "free_text" }),
};

function makeArgs(
  options: Record<string, string | string[]> = {},
  positionals: string[] = [],
): CommandArguments {
  const entries = Object.entries(options).flatMap(([name, input]) =>
    (Array.isArray(input) ? input : [input]).map((value) => ({ name, value })),
  );
  return {
    positionals,
    ordered: entries,
    options: Object.fromEntries(
      Object.entries(options).map(([key, value]) => [
        key,
        Array.isArray(value) ? value : [value],
      ]),
    ),
  };
}

const command = (name: string) => {
  const definition = businessCommandDefinitions.find(
    (item) => item.command.join(" ") === name,
  );
  if (!definition) throw new Error(`Missing ${name}`);
  return definition;
};

describe("Automation P1 CLI commands", () => {
  it("normalizes orchestration flags, work_item_id, and single GitHub Actions run wait on automation create/update", async () => {
    const createCmd = command("automation create");
    const created = (
      await createCmd.normalize(
        makeArgs({
          "--name": "Wait on deploy workflow",
          "--content": "Inspect failed CI run and report back.",
          "--work-item": "wi_123",
          "--effort": "high",
          "--missed-run-grace": "45",
          "--runs-in": "fresh_session",
          "--results-to": "none",
          "--wait-run":
            "https://github.com/OldWinter/Linger/actions/runs/987654321?pr=42",
          "--wait-conclusion": "failure",
          "--for": "4h",
        }),
        reader,
      )
    ).input;

    expect(created.work_item_id).toBe("wi_123");
    expect(created.reasoning_effort_override).toBe("high");
    expect(created.missed_run_grace_minutes).toBe(45);
    expect(created.runs_in_mode).toBe("fresh_session");
    expect(created.results_to_mode).toBe("none");
    expect(created.schedule).toMatchObject({
      kind: "once_wait",
      wait_event_source: "github",
      wait_event_key: "oldwinter/linger#run:987654321",
      wait_event_kinds: ["workflow_finished:failure"],
    });

    const updateCmd = command("automation update");
    const cleared = (
      await updateCmd.normalize(
        makeArgs(
          {
            "--no-work-item": "",
            "--no-effort": "",
            "--no-missed-run-grace": "",
            "--runs-in": "new_thread",
            "--results-to": "thread",
          },
          ["routine_one"],
        ),
        reader,
      )
    ).input;

    expect(cleared).toMatchObject({
      routine_id: "routine_one",
      work_item_id: null,
      reasoning_effort_override: null,
      missed_run_grace_minutes: null,
      runs_in_mode: "new_thread",
      results_to_mode: "thread",
    });

    // Reject conflicting clear/set pairs.
    await expect(
      updateCmd.normalize(
        makeArgs({ "--work-item": "wi_1", "--no-work-item": "" }, [
          "routine_one",
        ]),
        reader,
      ),
    ).rejects.toThrow(/--work-item|--no-work-item/u);

    // Reject non-GitHub Actions run URL for --wait-run.
    await expect(
      createCmd.normalize(
        makeArgs({
          "--name": "Bad run",
          "--content": "Test",
          "--wait-run": "https://example.com/owner/repo/actions/runs/123",
        }),
        reader,
      ),
    ).rejects.toThrow(/--wait-run/u);

    // Renders orchestration fields in show/create output.
    const rendered = renderBusinessResult("automation show", {
      routine: {
        id: "routine_one",
        name: "Wait on deploy workflow",
        instruction: "Inspect failed CI run.",
        schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
        work_item_id: "wi_123",
        reasoning_effort_override: "high",
        missed_run_grace_minutes: 45,
        runs_in_mode: "fresh_session",
        results_to_mode: "none",
        enabled: true,
        revision: 2,
      },
    });
    expect(rendered).toContain("Work Item ID: wi_123");
    expect(rendered).toContain("Reasoning effort: high");
    expect(rendered).toContain("Missed-run grace (min): 45");
    expect(rendered).toContain("Runs in: fresh_session");
    expect(rendered).toContain("Results to: none");
  });

  it("supports automation runs and cancel-run with routine alias parity", async () => {
    expect(command("automation runs").toolName).toBe(
      command("routine runs").toolName,
    );
    expect(command("automation cancel-run").toolName).toBe(
      command("routine cancel-run").toolName,
    );

    const requests: { url: string; body: unknown }[] = [];
    const stdout: string[] = [];
    const stderr: string[] = [];

    const listCode = await runCli(
      [
        "automation",
        "runs",
        "routine_one",
        "--limit",
        "5",
        "--cursor",
        "cur_1",
        "--target-agent-id",
        "actor_specialist",
      ],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url = requestUrl(input);
          requests.push({
            url,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          return Response.json({
            runs: [
              {
                id: "rrun_1",
                tenant_id: "tenant_one",
                room_id: "room_one",
                routine_id: "routine_one",
                trigger_kind: "scheduled",
                status: "skipped_missed_grace",
                started_at: "2026-12-14T00:00:00Z",
                finished_at: "2026-12-14T00:00:01Z",
                summary: "Skipped after 45m grace window",
                created_at: "2026-12-14T00:00:00Z",
                updated_at: "2026-12-14T00:00:01Z",
              },
            ],
            has_more: true,
            next_cursor: "cur_2",
          });
        }),
        stdout: (t) => {
          stdout.push(t);
        },
        stderr: (t) => {
          stderr.push(t);
        },
      },
    );
    expect(listCode).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(requests[0]).toEqual({
      url: "http://teamhub.test/api/agent/v1/routines/runs/query",
      body: {
        routine_id: "routine_one",
        limit: 5,
        cursor: "cur_1",
        target_agent_id: "actor_specialist",
      },
    });
    expect(stdout.join("")).toContain("rrun_1");
    expect(stdout.join("")).toContain("skipped_missed_grace");
    expect(stdout.join("")).toContain("cur_2");

    requests.length = 0;
    stdout.length = 0;
    const cancelCode = await runCli(
      [
        "routine",
        "cancel-run",
        "routine_one",
        "--run",
        "rrun_running_1",
        "--target-agent-id",
        "actor_specialist",
      ],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url = requestUrl(input);
          requests.push({
            url,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          return Response.json({
            run: {
              id: "rrun_running_1",
              tenant_id: "tenant_one",
              room_id: "room_one",
              routine_id: "routine_one",
              trigger_kind: "manual",
              status: "canceled",
              started_at: "2026-12-14T00:00:00Z",
              finished_at: "2026-12-14T00:00:02Z",
              summary: "Canceled by agent",
              created_at: "2026-12-14T00:00:00Z",
              updated_at: "2026-12-14T00:00:02Z",
            },
          });
        }),
        stdout: (t) => {
          stdout.push(t);
        },
        stderr: (t) => {
          stderr.push(t);
        },
      },
    );
    expect(cancelCode).toBe(0);
    expect(requests[0]?.url).toBe(
      "http://teamhub.test/api/agent/v1/routines/runs/cancel",
    );
    expect(requests[0]?.body).toMatchObject({
      routine_id: "routine_one",
      run_id: "rrun_running_1",
      target_agent_id: "actor_specialist",
    });
    expect(stdout.join("")).toContain("canceled");
  });

  it("supports --work-item and --effort on automation watch-pr", async () => {
    const watchCmd = command("automation watch-pr");
    const parsed = (
      await watchCmd.normalize(
        makeArgs(
          { "--work-item": "wi_99", "--effort": "xhigh", "--for": "2h" },
          ["oldwinter/linger#123"],
        ),
        reader,
      )
    ).input;
    expect(parsed.work_item_id).toBe("wi_99");
    expect(parsed.reasoning_effort_override).toBe("xhigh");

    await expect(
      watchCmd.normalize(
        makeArgs({ "--work-item": "wi_1", "--work-item-id": "wi_2" }, [
          "oldwinter/linger#123",
        ]),
        reader,
      ),
    ).rejects.toThrow(/--work-item|--work-item-id/u);
  });

  it("supports spaced webhook --where headers.*, --contains/--no-contains, and --sample-headers", async () => {
    expect(parseWhereRule("headers.x-github-event eq release")).toEqual({
      path: "headers.x-github-event",
      op: "eq",
      value: "release",
    });
    expect(parseWhereRule("headers.x-github-event in release,push")).toEqual({
      path: "headers.x-github-event",
      op: "in",
      values: ["release", "push"],
    });
    expect(parseWhereRule("headers.x-custom exists")).toEqual({
      path: "headers.x-custom",
      op: "exists",
    });

    const requests: { url: string; body: unknown }[] = [];
    const code = await runCli(
      [
        "webhook",
        "check",
        "wh_0123456789abcdef0123456789abcdef",
        "--payload",
        '{"release":{"tag_name":"v1.2.3"}}',
        "--sample-headers",
        '{"x-github-event":"release"}',
        "--where",
        "headers.x-github-event eq release",
        "--contains",
        "v1.2.3",
      ],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url = requestUrl(input);
          requests.push({
            url,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          return Response.json({
            webhook_id: "wh_0123456789abcdef0123456789abcdef",
            webhook_name: "Releases",
            adapter: "github",
            enabled: true,
            mode: "sample",
            total_count: 1,
            matched_count: 1,
            unmatched_count: 0,
            indeterminate_count: 0,
            items: [
              {
                matched: true,
                indeterminate: false,
                failed_rules: [],
                subject_key: "oldwinter/linger",
                picked_preview: {},
              },
            ],
          });
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(code).toBe(0);
    expect(requests[0]?.body).toMatchObject({
      payload: { release: { tag_name: "v1.2.3" } },
      sample_headers: { "x-github-event": "release" },
      filters: {
        where: [{ path: "headers.x-github-event", op: "eq", value: "release" }],
        contains: "v1.2.3",
      },
    });

    // webhook update --no-contains fetches current endpoint filters and strips contains.
    requests.length = 0;
    const clearCode = await runCli(
      [
        "webhook",
        "update",
        "wh_0123456789abcdef0123456789abcdef",
        "--no-contains",
      ],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url = requestUrl(input);
          requests.push({
            url,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          if (url.endsWith("/webhooks/get")) {
            return Response.json({
              id: "wh_0123456789abcdef0123456789abcdef",
              name: "Releases",
              ingest_path: "/hooks/v1/wh_0123456789abcdef0123456789abcdef",
              adapter: "github",
              secret_epoch: 1,
              rate_limit_per_hour: 200,
              enabled: true,
              filters: {
                where: [
                  {
                    path: "headers.x-github-event",
                    op: "eq",
                    value: "release",
                  },
                ],
                contains: "v1.2.3",
              },
            });
          }
          return Response.json({
            id: "wh_0123456789abcdef0123456789abcdef",
            name: "Releases",
            ingest_path: "/hooks/v1/wh_0123456789abcdef0123456789abcdef",
            adapter: "github",
            secret_epoch: 1,
            rate_limit_per_hour: 200,
            enabled: true,
            filters: {
              where: [
                {
                  path: "headers.x-github-event",
                  op: "eq",
                  value: "release",
                },
              ],
            },
          });
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(clearCode).toBe(0);
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      "/api/agent/v1/webhooks/get",
      "/api/agent/v1/webhooks/updates",
    ]);
    expect(requests[1]?.body).toEqual({
      webhook_id: "wh_0123456789abcdef0123456789abcdef",
      filters: {
        where: [{ path: "headers.x-github-event", op: "eq", value: "release" }],
      },
    });
  });

  it("supports agent look-around set --focus / --no-focus and renders focus on get", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const stdout: string[] = [];
    const setCode = await runCli(
      [
        "agent",
        "look-around",
        "set",
        "--focus",
        "Prioritize P0 release blockers and failing migrations",
      ],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url = requestUrl(input);
          requests.push({
            url,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          return Response.json({
            agent_actor_id: "actor_agent_1",
            enabled: true,
            cadence_preset: "daily",
            interval_hours: 24,
            weekdays_only: true,
            active_hours_start: 8,
            active_hours_end: 20,
            timezone: "UTC",
            policy_mode: "read_only_sweep",
            last_status: "idle",
            consecutive_failures: 0,
            max_active_suggestions: 5,
            featured_suggestions_limit: 3,
            scope_repos: [],
            scope_channels: [],
            focus_prompt:
              "Prioritize P0 release blockers and failing migrations",
          });
        }),
        stdout: (t) => {
          stdout.push(t);
        },
        stderr: () => {},
      },
    );
    expect(setCode).toBe(0);
    expect(requests[0]?.body).toMatchObject({
      focus_prompt: "Prioritize P0 release blockers and failing migrations",
    });
    expect(stdout.join("")).toContain(
      "Focus: Prioritize P0 release blockers and failing migrations",
    );

    requests.length = 0;
    const clearCode = await runCli(
      ["agent", "look-around", "set", "--no-focus"],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url = requestUrl(input);
          requests.push({
            url,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          return Response.json({
            agent_actor_id: "actor_agent_1",
            enabled: true,
            cadence_preset: "daily",
            policy_mode: "read_only_sweep",
            last_status: "idle",
            scope_repos: [],
            scope_channels: [],
          });
        }),
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(clearCode).toBe(0);
    expect(requests[0]?.body).toMatchObject({ clear_focus_prompt: true });
  });

  it("supports teamhub memory tidy and refuses Task context", async () => {
    const requests: { url: string; body: unknown }[] = [];
    const stdout: string[] = [];
    const okCode = await runCli(
      ["memory", "tidy", "--target-agent-id", "actor_specialist"],
      {
        cwd: "/",
        env: createTestEnv(),
        fetch: vi.fn<typeof fetch>(async (input, init) => {
          const url = requestUrl(input);
          requests.push({
            url,
            body:
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined,
          });
          return Response.json({
            agent_actor_id: "actor_specialist",
            status: "already_running",
            message: "Memory consolidation is already running.",
          });
        }),
        stdout: (t) => {
          stdout.push(t);
        },
        stderr: () => {},
      },
    );
    expect(okCode).toBe(0);
    expect(requests[0]).toEqual({
      url: "http://teamhub.test/api/agent/v1/memory/tidy",
      body: { target_agent_id: "actor_specialist" },
    });
    expect(stdout.join("")).toContain("already_running");

    const fetchSpy = vi.fn<typeof fetch>();
    const stderr: string[] = [];
    const taskCode = await runCli(["memory", "tidy"], {
      cwd: "/",
      env: createTestEnv({ kind: "task", id: "task_1" }),
      fetch: fetchSpy,
      stdout: () => {},
      stderr: (t) => {
        stderr.push(t);
      },
    });
    expect(taskCode).not.toBe(0);
    expect(stderr.join("")).toContain("unavailable inside a Task context");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("surfaces new P1 commands in Chinese and English capabilities search", () => {
    const search = (query: string) =>
      searchCapabilities(query, commandDefinitions, {
        resolveApproval: resolveCommandApproval,
      }).matches.map((m) => m.command);

    expect(search("\u6267\u884c\u5386\u53f2")).toContain("automation runs");
    expect(search("\u53d6\u6d88\u6267\u884c")).toContain(
      "automation cancel-run",
    );
    expect(search("\u6574\u7406\u8bb0\u5fc6")).toContain("memory tidy");
    expect(search("memory tidy")).toContain("memory tidy");
    expect(search("automation runs")).toContain("automation runs");
  });

  it("folds --wait-kind workflow_finished with --wait-conclusion into strict single conclusion filter and rejects conflicts", async () => {
    const createCmd = command("automation create");
    const folded = (
      await createCmd.normalize(
        makeArgs({
          "--name": "CI failure only",
          "--content": "Investigate failure",
          "--wait-run":
            "https://github.com/oldwinter/linger/actions/runs/987654",
          "--wait-kind": "workflow_finished",
          "--wait-conclusion": "failure",
        }),
        reader,
      )
    ).input;
    expect(
      (folded.schedule as { wait_event_kinds?: string[] }).wait_event_kinds,
    ).toEqual(["workflow_finished:failure"]);

    await expect(
      createCmd.normalize(
        makeArgs({
          "--name": "Conflict",
          "--content": "Conflict",
          "--wait-run":
            "https://github.com/oldwinter/linger/actions/runs/987654",
          "--wait-kind": "workflow_finished:success",
          "--wait-conclusion": "failure",
        }),
        reader,
      ),
    ).rejects.toMatchObject({
      message: "--wait-conclusion has an invalid value.",
      details: {
        issues: [
          expect.objectContaining({
            message: expect.stringContaining("conflicts with"),
          }),
        ],
      },
    });
  });
});
