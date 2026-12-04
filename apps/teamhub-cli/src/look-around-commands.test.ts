import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function runWithMock(
  args: readonly string[],
  fetchMock: typeof fetch,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const configDir = await mkdtemp(path.join(tmpdir(), "cli-look-around-"));
  roots.push(configDir);
  const env = writeCliConfig(configDir, {
    url: "https://teamhub.test",
    token: `th_agent_${"C".repeat(43)}`,
    scope: { kind: "room", id: "room_one" },
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd: configDir,
    env,
    fetch: fetchMock,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("teamhub agent look-around & suggest commands", () => {
  it("gets and updates Look Around configuration", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const method =
          init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method === "PATCH") {
          const raw =
            typeof init?.body === "string"
              ? init.body
              : input instanceof Request
                ? await input.text()
                : "{}";
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          expect(parsed).toEqual({
            enabled: true,
            cadence_preset: "custom_hours",
            interval_hours: 6,
            scope_repos: ["oldwinter/linger"],
            scope_channels: ["#ops"],
          });
        }
        return Response.json({
          agent_actor_id: "actor_agent",
          enabled: true,
          cadence_preset: method === "PATCH" ? "custom_hours" : "weekdays_4h",
          interval_hours: method === "PATCH" ? 6 : 4,
          weekdays_only: true,
          active_hours_start: 8,
          active_hours_end: 20,
          timezone: "UTC",
          max_duration_sec: 600,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
          consecutive_failures: 0,
          scope_repos: ["oldwinter/linger"],
          scope_channels: ["#ops"],
          policy_mode: "read_only_sweep",
          last_status: "succeeded",
        });
      },
    );

    const got = await runWithMock(["agent", "look-around", "get"], fetchMock);
    expect(got.code, got.stderr).toBe(0);
    expect(got.stdout).toContain("Look Around: enabled  [read_only_sweep]");
    expect(got.stdout).toContain("Repos: oldwinter/linger");

    const updated = await runWithMock(
      [
        "agent",
        "look-around",
        "set",
        "--on",
        "--preset",
        "custom_hours",
        "--interval-hours",
        "6",
        "--repo",
        "oldwinter/linger",
        "--channel",
        "#ops",
      ],
      fetchMock,
    );
    expect(updated.code, updated.stderr).toBe(0);
    expect(updated.stdout).toContain("Schedule: custom_hours (every 6h");
  });

  it("lists suggestions and records new suggestions via agent suggest", async () => {
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const method =
          init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method === "GET") {
          return Response.json({
            items: [
              {
                id: "suggestion_1",
                agent_actor_id: "actor_agent",
                title: "Check failing nightly workflow",
                summary: "Nightly build failed twice",
                rationale: "",
                category: "ci_failure",
                priority: "high",
                dedupe_key: "ci:nightly",
                source_url:
                  "https://github.com/oldwinter/linger/actions/runs/5",
                status: "open",
                created_at: "2026-12-04T08:00:00Z",
                updated_at: "2026-12-04T08:00:00Z",
              },
            ],
            active_count: 1,
            max_active_suggestions: 5,
            featured_suggestions_limit: 3,
          });
        }
        return Response.json({
          outcome: "created",
          suggestion: {
            id: "suggestion_2",
            agent_actor_id: "actor_agent",
            title: "Review PR #255",
            summary: "Waiting 3 days for review",
            rationale: "Checks are all green",
            category: "pr_review",
            priority: "medium",
            dedupe_key: "pr:255",
            source_url: "https://github.com/oldwinter/linger/pull/255",
            status: "open",
            created_at: "2026-12-04T09:00:00Z",
            updated_at: "2026-12-04T09:00:00Z",
          },
          active_count: 2,
          max_active_suggestions: 5,
        });
      },
    );

    const listed = await runWithMock(
      ["agent", "look-around", "list", "--status", "open"],
      fetchMock,
    );
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain("Suggestions Queue: 1/5 active");
    expect(listed.stdout).toContain(
      "suggestion_1  [open/high/ci_failure]  Check failing nightly workflow",
    );

    const suggested = await runWithMock(
      [
        "agent",
        "suggest",
        "--title",
        "Review PR #255",
        "--summary",
        "Waiting 3 days for review",
        "--rationale",
        "Checks are all green",
        "--category",
        "pr_review",
        "--priority",
        "medium",
        "--dedupe-key",
        "pr:255",
        "--source-url",
        "https://github.com/oldwinter/linger/pull/255",
      ],
      fetchMock,
    );
    expect(suggested.code, suggested.stderr).toBe(0);
    expect(suggested.stdout).toContain(
      "Suggestion created: suggestion_2  [medium/pr_review]  Review PR #255 (2/5 active)",
    );
  });

  it("rejects empty look-around set updates and invalid priority", async () => {
    const fetchMock = vi.fn();
    const emptySet = await runWithMock(
      ["agent", "look-around", "set"],
      fetchMock,
    );
    expect(emptySet.code).not.toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();

    const badPriority = await runWithMock(
      [
        "agent",
        "suggest",
        "--title",
        "Bad",
        "--summary",
        "Bad",
        "--priority",
        "extreme",
      ],
      fetchMock,
    );
    expect(badPriority.code).not.toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("supports --agent-id across look-around get, set, list, and run", async () => {
    const requests: { method: string; url: string; body?: unknown }[] = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method =
          init?.method ?? (input instanceof Request ? input.method : "GET");
        let body: unknown;
        if (method === "PATCH") {
          const raw =
            typeof init?.body === "string"
              ? init.body
              : input instanceof Request
                ? await input.text()
                : "{}";
          body = JSON.parse(raw);
        }
        requests.push({ method, url, body });
        if (url.includes("/look-around/run")) {
          return Response.json(
            {
              run_id: "lookaround_run_42",
              status: "queued",
              policy_mode: "read_only_sweep",
              triggered_at: "2026-12-04T10:00:00Z",
              config: {
                agent_actor_id: "actor_specialist",
                enabled: true,
                cadence_preset: "daily",
                interval_hours: 24,
                weekdays_only: true,
                active_hours_start: 8,
                active_hours_end: 20,
                timezone: "UTC",
                max_duration_sec: 600,
                max_active_suggestions: 5,
                featured_suggestions_limit: 3,
                consecutive_failures: 0,
                scope_repos: ["oldwinter/linger"],
                scope_channels: [],
                policy_mode: "read_only_sweep",
                last_status: "queued",
              },
            },
            { status: 202 },
          );
        }
        if (url.includes("/look-around/suggestions")) {
          return Response.json({
            items: [],
            active_count: 0,
            max_active_suggestions: 5,
            featured_suggestions_limit: 3,
          });
        }
        return Response.json({
          agent_actor_id: "actor_specialist",
          enabled: true,
          cadence_preset: "daily",
          interval_hours: 24,
          weekdays_only: true,
          active_hours_start: 8,
          active_hours_end: 20,
          timezone: "UTC",
          max_duration_sec: 600,
          max_active_suggestions: 5,
          featured_suggestions_limit: 3,
          consecutive_failures: 0,
          scope_repos: ["oldwinter/linger"],
          scope_channels: [],
          policy_mode: "read_only_sweep",
          last_status: "idle",
        });
      },
    );

    const got = await runWithMock(
      ["agent", "look-around", "get", "--agent-id", "actor_specialist"],
      fetchMock,
    );
    expect(got.code, got.stderr).toBe(0);

    const setRes = await runWithMock(
      [
        "agent",
        "look-around",
        "set",
        "--agent-id",
        "actor_specialist",
        "--on",
        "--preset",
        "daily",
      ],
      fetchMock,
    );
    expect(setRes.code, setRes.stderr).toBe(0);

    const listRes = await runWithMock(
      [
        "agent",
        "look-around",
        "list",
        "--agent-id",
        "actor_specialist",
        "--status",
        "open",
      ],
      fetchMock,
    );
    expect(listRes.code, listRes.stderr).toBe(0);

    const runRes = await runWithMock(
      ["agent", "look-around", "run", "--agent-id", "actor_specialist"],
      fetchMock,
    );
    expect(runRes.code, runRes.stderr).toBe(0);
    expect(runRes.stdout).toContain(
      "Look Around run triggered: lookaround_run_42  [queued / read_only_sweep]",
    );
    expect(runRes.stdout).toContain("Agent: actor_specialist");

    expect(requests).toEqual([
      {
        method: "GET",
        url: "https://teamhub.test/api/agent/v1/look-around/config?agent_id=actor_specialist",
        body: undefined,
      },
      {
        method: "PATCH",
        url: "https://teamhub.test/api/agent/v1/look-around/config?agent_id=actor_specialist",
        body: { enabled: true, cadence_preset: "daily" },
      },
      {
        method: "GET",
        url: "https://teamhub.test/api/agent/v1/look-around/suggestions?agent_id=actor_specialist&status=open",
        body: undefined,
      },
      {
        method: "POST",
        url: "https://teamhub.test/api/agent/v1/look-around/run?agent_id=actor_specialist",
        body: undefined,
      },
    ]);
  });
});
