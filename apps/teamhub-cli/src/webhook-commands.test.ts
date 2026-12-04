import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { parseWhereRule } from "./webhook-commands.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function setupRoom(scopeKind: "room" | "task" = "room") {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-webhook-cli-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    scope: {
      kind: scopeKind,
      id: scopeKind === "room" ? "room_one" : "task_one",
    },
  });
  return { root, env };
}

describe("webhook CLI commands", () => {
  it("parses shorthand --where predicates", () => {
    expect(parseWhereRule("action=opened")).toEqual({
      path: "action",
      op: "eq",
      value: "opened",
    });
    expect(parseWhereRule("draft!=true")).toEqual({
      path: "draft",
      op: "neq",
      value: true,
    });
    expect(parseWhereRule("issue.title~urgent")).toEqual({
      path: "issue.title",
      op: "contains",
      value: "urgent",
    });
    expect(parseWhereRule("action:in:opened,reopened,submitted")).toEqual({
      path: "action",
      op: "in",
      values: ["opened", "reopened", "submitted"],
    });
    expect(parseWhereRule("pull_request.merged_at:exists")).toEqual({
      path: "pull_request.merged_at",
      op: "exists",
    });
    expect(parseWhereRule("sender.bot:!exists")).toEqual({
      path: "sender.bot",
      op: "not_exists",
    });
  });

  it("blocks webhook management inside a Task context", async () => {
    const { root, env } = await setupRoom("task");
    let stderr = "";
    const fetchMock = vi.fn<typeof fetch>();
    const code = await runCli(
      ["webhook", "create", "--name", "GitHub", "--adapter", "github"],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: () => {},
        stderr: (chunk) => {
          stderr += chunk;
        },
      },
    );
    expect(code).not.toBe(0);
    expect(stderr).toContain("cannot create or manage inbound webhooks");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates a webhook endpoint and renders its one-time signing secret", async () => {
    const { root, env } = await setupRoom("room");
    let stdout = "";
    let capturedBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      expect(url).toContain("/api/agent/v1/webhooks");
      capturedBody = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      return Response.json(
        {
          endpoint: {
            id: "wh_0123456789abcdef0123456789abcdef",
            tenant_id: "tenant_one",
            owner_actor_id: "actor_human",
            name: "GitHub PRs",
            ingest_path: "/hooks/v1/wh_0123456789abcdef0123456789abcdef",
            adapter: "github",
            secret_epoch: 1,
            filters: {
              where: [
                { path: "action", op: "in", values: ["opened", "submitted"] },
              ],
              pick: ["action", "pull_request.number"],
              subject_from: "repository.full_name",
            },
            rate_limit_per_hour: 120,
            enabled: true,
            created_by_actor_id: "actor_agent",
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-01T00:00:00Z",
          },
          secret: "whsec_secret_once",
        },
        { status: 201 },
      );
    });

    const code = await runCli(
      [
        "webhook",
        "create",
        "--name",
        "GitHub PRs",
        "--adapter",
        "github",
        "--rate-limit",
        "120",
        "--where",
        "action:in:opened,submitted",
        "--pick",
        "action",
        "--pick",
        "pull_request.number",
        "--subject-from",
        "repository.full_name",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          stdout += chunk;
        },
        stderr: () => {},
      },
    );
    expect(code).toBe(0);
    expect(capturedBody).toEqual({
      name: "GitHub PRs",
      adapter: "github",
      rate_limit_per_hour: 120,
      filters: {
        where: [{ path: "action", op: "in", values: ["opened", "submitted"] }],
        pick: ["action", "pull_request.number"],
        subject_from: "repository.full_name",
      },
    });
    expect(stdout).toContain("Signing secret (shown once): whsec_secret_once");
    expect(stdout).toContain("/hooks/v1/wh_0123456789abcdef0123456789abcdef");
  });

  it("supports routine create with --cron, --model, --precheck and routine watch-pr", async () => {
    const { root, env } = await setupRoom("room");
    const bodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const parsed = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      bodies.push(parsed);
      return Response.json({
        routine: {
          id: "routine_new",
          name: parsed.name,
          instruction: parsed.instruction,
          schedule: parsed.schedule,
          model_override: parsed.model_override,
          precheck_command: parsed.precheck_command,
          enabled: true,
          revision: 1,
        },
      });
    });

    let cronOut = "";
    const cronCode = await runCli(
      [
        "routine",
        "create",
        "--name",
        "Weekday CI check",
        "--content",
        "Summarize failed CI runs.",
        "--cron",
        "*/15 9-18 * * 1-5",
        "--timezone",
        "Asia/Shanghai",
        "--model",
        "fast",
        "--precheck",
        "gh pr checks --failed",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          cronOut += chunk;
        },
        stderr: () => {},
      },
    );
    expect(cronCode).toBe(0);
    expect(cronOut).toContain("cron */15 9-18 * * 1-5 (Asia/Shanghai)");
    expect(cronOut).toContain("Model override: fast");
    expect(cronOut).toContain("Precheck command: gh pr checks --failed");
    expect(bodies[0]?.schedule).toEqual({
      kind: "cron",
      cron_expression: "*/15 9-18 * * 1-5",
      timezone: "Asia/Shanghai",
    });

    let watchOut = "";
    const watchCode = await runCli(
      [
        "routine",
        "watch-pr",
        "https://github.com/OldWinter/Linger/pull/77",
        "--by",
        "2026-12-30T18:00:00Z",
        "--model",
        "pro",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          watchOut += chunk;
        },
        stderr: () => {},
      },
    );
    expect(watchCode).toBe(0);
    expect(watchOut).toContain(
      "once_wait github oldwinter/linger#77 by 2026-12-30T18:00:00Z",
    );
    expect(bodies[1]?.schedule).toEqual({
      kind: "once_wait",
      wait_event_source: "github",
      wait_event_key: "oldwinter/linger#77",
      wait_event_kinds: [
        "check_suite",
        "check_run",
        "pull_request_review",
        "issue_comment",
        "pull_request",
      ],
      run_at: "2026-12-30T18:00:00Z",
    });
    expect(bodies[1]?.mention_actor_id).toBe("self");
    expect(bodies[1]?.model_override).toBe("pro");
  });
});
