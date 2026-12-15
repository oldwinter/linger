import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  CommandArguments,
  CommandInputReader,
} from "./command-definition.js";
import { businessCommandDefinitions } from "./business-commands.js";
import { renderBusinessResult } from "./business-render.js";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const reader: CommandInputReader = {
  cwd: "/work",
  localPath: (source) => source,
  text: async () => "file body",
  json: async () => ({ type: "free_text" }),
};

function args(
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

describe("automation and routine CLI commands", () => {
  it("supports teamhub automation primary commands alongside 100% routine aliases", async () => {
    const subcommands = [
      "trigger-options",
      "create",
      "list",
      "show",
      "update",
      "pause",
      "enable",
      "run",
      "delete",
      "watch-pr",
      "watch-pr stop",
    ];
    for (const sub of subcommands) {
      const autoDef = command(`automation ${sub}`);
      const routineDef = command(`routine ${sub}`);
      expect(autoDef.toolName).toBe(routineDef.toolName);
      expect(autoDef.compatibilityAlias).toBe(false);
      expect(routineDef.compatibilityAlias).toBe(true);
    }

    // --in relative duration for once reminder
    const createAuto = command("automation create");
    const inResult = (
      await createAuto.normalize(
        args({
          "--name": "Call back",
          "--content": "Remind user to call Alex.",
          "--in": "1h30m",
          "--timezone": "Asia/Shanghai",
        }),
        reader,
      )
    ).input as {
      schedule: { kind: string; run_at: string; timezone?: string };
    };
    expect(inResult.schedule.kind).toBe("once");
    expect(inResult.schedule.timezone).toBe("Asia/Shanghai");
    expect(inResult.schedule.run_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/u,
    );

    // --in and --at are mutually exclusive
    await expect(
      createAuto.normalize(
        args({
          "--name": "Bad",
          "--content": "Conflict",
          "--in": "30m",
          "--at": "2026-12-30T10:00:00Z",
        }),
        reader,
      ),
    ).rejects.toThrow(/--at|--in/u);

    // once_wait with --for relative deadline
    const waitForResult = (
      await createAuto.normalize(
        args({
          "--name": "Wait on PR",
          "--content": "Report review outcome.",
          "--wait-source": "github",
          "--wait-key": "oldwinter/linger#42",
          "--wait-kind": ["pull_request_review", "check_run"],
          "--for": "7d",
          "--timezone": "UTC",
        }),
        reader,
      )
    ).input as {
      schedule: {
        kind: string;
        wait_event_source: string;
        wait_event_key: string;
        wait_event_kinds: string[];
        run_at?: string;
      };
    };
    expect(waitForResult.schedule.kind).toBe("once_wait");
    expect(waitForResult.schedule.wait_event_source).toBe("github");
    expect(waitForResult.schedule.wait_event_kinds).toEqual([
      "pull_request_review",
      "check_run",
    ]);
    expect(waitForResult.schedule.run_at).toMatch(/Z$/u);

    // once_wait omitting both --by and --for delegates default TTL to backend
    const waitDefaultTtl = (
      await createAuto.normalize(
        args({
          "--name": "Wait on issue",
          "--content": "Report Linear update.",
          "--wait-source": "linear",
          "--wait-key": "eng-123",
          "--wait-kind": "issue.update",
        }),
        reader,
      )
    ).input as {
      schedule: {
        kind: string;
        wait_event_source: string;
        wait_event_key: string;
        wait_event_kinds: string[];
        run_at?: string;
      };
    };
    expect(waitDefaultTtl.schedule).toEqual({
      kind: "once_wait",
      wait_event_source: "linear",
      wait_event_key: "eng-123",
      wait_event_kinds: ["issue.update"],
    });

    // Internal-only quota_reset must be rejected on create and update (both flag and --schedule JSON)
    await expect(
      createAuto.normalize(
        args({
          "--name": "Wait on quota",
          "--content": "Should fail.",
          "--wait-source": "quota_reset",
          "--wait-key": "claude:acct_1",
        }),
        reader,
      ),
    ).rejects.toMatchObject({
      message: "--wait-source has an invalid value.",
      details: {
        issues: [
          expect.objectContaining({
            path: "--wait-source",
            message: expect.stringContaining(
              "github, linear, webhook, or channel",
            ),
          }),
        ],
      },
    });
    await expect(
      createAuto.normalize(
        args({
          "--name": "Wait on quota json",
          "--content": "Should fail.",
          "--schedule": JSON.stringify({
            kind: "once_wait",
            wait_event_source: "quota_reset",
            wait_event_key: "task_123",
          }),
        }),
        reader,
      ),
    ).rejects.toThrow();
    await expect(
      command("automation update").normalize(
        args(
          {
            "--wait-source": "quota_reset",
            "--wait-key": "task_123",
          },
          ["routine_one"],
        ),
        reader,
      ),
    ).rejects.toMatchObject({
      message: "--wait-source has an invalid value.",
      details: {
        issues: [
          expect.objectContaining({
            path: "--wait-source",
            message: expect.stringContaining(
              "github, linear, webhook, or channel",
            ),
          }),
        ],
      },
    });

    // Existing internal quota_reset records remain readable in automation show and list
    const renderedQuotaShow = renderBusinessResult("automation show", {
      routine: {
        id: "routine_quota_internal",
        room_id: "room_one",
        name: "Resume after quota reset: Deploy",
        instruction: "Resume waiting task.",
        enabled: true,
        revision: 1,
        schedule: {
          kind: "once_wait",
          wait_event_source: "quota_reset",
          wait_event_key: "task_123",
          run_at: "2026-12-30T18:00:00Z",
          timezone: "UTC",
        },
      },
    });
    expect(renderedQuotaShow).toContain("once_wait quota_reset task_123");
    const renderedQuotaList = renderBusinessResult("automation list", {
      routines: [
        {
          id: "routine_quota_internal",
          name: "Resume after quota reset: Deploy",
          instruction: "Resume waiting task.",
          enabled: true,
          revision: 1,
          schedule: {
            kind: "once_wait",
            wait_event_source: "quota_reset",
            wait_event_key: "task_123",
            run_at: "2026-12-30T18:00:00Z",
            timezone: "UTC",
          },
        },
      ],
    });
    expect(renderedQuotaList).toContain("quota_reset");

    // --by and --for conflict on once_wait
    await expect(
      createAuto.normalize(
        args({
          "--name": "Wait conflict",
          "--content": "Conflict",
          "--wait-source": "github",
          "--wait-key": "oldwinter/linger#42",
          "--by": "2026-12-30T10:00:00Z",
          "--for": "2h",
        }),
        reader,
      ),
    ).rejects.toThrow(/--by|--for/u);

    // automation update supports --in
    const updateAuto = command("automation update");
    const updateIn = (
      await updateAuto.normalize(
        args({ "--in": "45m", "--timezone": "UTC" }, ["routine_one"]),
        reader,
      )
    ).input as {
      routine_id: string;
      schedule: { kind: string; run_at: string };
    };
    expect(updateIn.routine_id).toBe("routine_one");
    expect(updateIn.schedule.kind).toBe("once");
    expect(updateIn.schedule.run_at).toMatch(/Z$/u);

    // automation show normalization & rich rendering
    const showAuto = command("automation show");
    expect(
      (
        await showAuto.normalize(
          args({ "--target-agent-id": "actor_specialist" }, ["routine_show_1"]),
          reader,
        )
      ).input,
    ).toEqual({
      routine_id: "routine_show_1",
      target_agent_id: "actor_specialist",
    });

    const renderedShow = renderBusinessResult("automation show", {
      routine: {
        id: "routine_show_1",
        room_id: "room_one",
        name: "Watch PR oldwinter/linger#42",
        instruction: "Check CI and reviews.",
        enabled: true,
        revision: 4,
        created_by_actor_id: "actor_owner",
        mention_actor_id: "actor_general",
        model_override: "fast",
        precheck_command: "git status -s",
        schedule: {
          kind: "once_wait",
          wait_event_source: "github",
          wait_event_key: "oldwinter/linger#42",
          wait_event_kinds: ["ci_passed", "ci_failed"],
          run_at: "2026-12-30T18:00:00Z",
          timezone: "UTC",
        },
        watch_pr: {
          pr_subject: "oldwinter/linger#42",
          attempt: 1,
          max_attempts: 3,
          awaiting_push: true,
          last_head_sha: "abc1234",
        },
        last_fire_at: "2026-12-20T10:00:00Z",
        last_fire_status: "fired",
        last_fire_detail: "CI passed",
      },
    });
    expect(renderedShow).toContain("Automation routine_show_1");
    expect(renderedShow).toContain("Name: Watch PR oldwinter/linger#42");
    expect(renderedShow).toContain("Enabled: true");
    expect(renderedShow).toContain("Revision: 4");
    expect(renderedShow).toContain("Created by: actor_owner");
    expect(renderedShow).toContain("Deadline: 2026-12-30T18:00:00Z");
    expect(renderedShow).toContain("PR: oldwinter/linger#42");
    expect(renderedShow).toContain("Attempts: 1/3");
    expect(renderedShow).toContain("Awaiting push: true");
    expect(renderedShow).toContain("Head SHA: abc1234");
    expect(renderedShow).toContain("Precheck command: git status -s");
    expect(renderedShow).toContain("Model override: fast");
    expect(renderedShow).toContain("Last fire status: fired");
    expect(renderedShow).toContain("Last fire at: 2026-12-20T10:00:00Z");
    expect(renderedShow).toContain("Last fire detail: CI passed");
  });

  it("blocks trigger-options in Task context and separates plain once_wait kinds, watch-pr kinds, and unavailability warnings in Room context", async () => {
    for (const cmdName of [
      "automation trigger-options",
      "routine trigger-options",
    ]) {
      const def = command(cmdName);
      expect(def.defaultTarget).toBe("room");
      expect(def.unavailableInTask).toContain("Task context");
    }

    const taskRoot = await mkdtemp(
      path.join(tmpdir(), "teamhub-trigger-task-"),
    );
    const roomRoot = await mkdtemp(
      path.join(tmpdir(), "teamhub-trigger-room-"),
    );
    try {
      const taskEnv = writeCliConfig(taskRoot, {
        scope: { kind: "task", id: "task_one" },
      });
      const taskFetch = vi.fn<typeof fetch>();
      for (const argv of [
        ["automation", "trigger-options"],
        ["routine", "trigger-options"],
      ]) {
        let stderr = "";
        const code = await runCli(argv, {
          cwd: taskRoot,
          env: taskEnv,
          fetch: taskFetch,
          stdout: () => {},
          stderr: (chunk) => {
            stderr += chunk;
          },
        });
        expect(code, argv.join(" ")).not.toBe(0);
        expect(stderr).toContain("Task context");
      }
      expect(taskFetch).not.toHaveBeenCalled();

      const roomEnv = writeCliConfig(roomRoot, {
        scope: { kind: "room", id: "room_one" },
      });
      const roomFetch = vi.fn<typeof fetch>(async () =>
        Response.json({
          room_id: "room_one",
          cadences: [
            {
              kind: "once_wait",
              description: "Wait once for an external event.",
              cli_flags: ["--wait-source", "--wait-key", "--wait-kind"],
              requires_timezone: false,
            },
          ],
          limits: {
            min_interval_minutes: 10,
            max_interval_minutes: 10080,
            interval_step_minutes: 10,
            max_routines_per_room: 100,
            once_wait_default_ttl_seconds: 2592000,
            watch_pr_default_ttl_seconds: 7200,
            watch_pr_max_ttl_seconds: 604800,
            watch_pr_default_max_attempts: 2,
            watch_pr_max_attempts: 3,
          },
          app_listeners: [
            {
              app: "slack",
              connected: true,
              active_listener_count: 0,
              listener_enabled: false,
            },
          ],
          once_wait_sources: [
            {
              source: "github",
              description: "Raw GitHub webhook events.",
              key_format: "owner/repo#number",
              watch_pr_supported: true,
              event_kinds: [
                { kind: "check_run", description: "Check run event." },
                { kind: "pull_request", description: "PR event." },
              ],
            },
            {
              source: "linear",
              description: "Raw Linear webhook events.",
              key_format: "eng-123",
              watch_pr_supported: false,
              event_kinds: [
                { kind: "issue.update", description: "Issue updated." },
              ],
            },
          ],
          watch_pr_event_kinds: [
            { kind: "ci_failed", description: "CI failed." },
            { kind: "pr_merged", description: "PR merged." },
          ],
          webhooks: {
            supported_adapters: ["standard", "github", "linear"],
            endpoints: [],
          },
          availability: {
            connected_apps: "available",
            room_routines: "available",
            webhooks: "unavailable",
            warnings: [
              "Webhook endpoints lookup is temporarily unavailable; webhooks.endpoints may be incomplete.",
            ],
          },
        }),
      );

      let stdout = "";
      const code = await runCli(["automation", "trigger-options"], {
        cwd: roomRoot,
        env: roomEnv,
        fetch: roomFetch,
        stdout: (chunk) => {
          stdout += chunk;
        },
        stderr: () => {},
      });
      expect(code).toBe(0);
      expect(stdout).toContain(
        "Once-wait event sources (plain --wait-source / --wait-kind):",
      );
      expect(stdout).toContain("once_wait kinds: check_run, pull_request");
      expect(stdout).toContain("once_wait kinds: issue.update");
      expect(stdout).toContain(
        "Watch-PR normalized event kinds (automation watch-pr only):",
      );
      expect(stdout).toContain("ci_failed, pr_merged");
      expect(stdout).toContain("Warnings:");
      expect(stdout).toContain("(unavailable — webhook lookup failed)");
      expect(stdout).not.toContain("(none configured)");
      expect(stdout).not.toContain("quota_reset");
    } finally {
      await rm(taskRoot, { recursive: true, force: true });
      await rm(roomRoot, { recursive: true, force: true });
    }
  });

  it("resolves automation update revision via /routines/get (supporting 51st+ and cross-agent routines)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "teamhub-update-rev-"));
    try {
      const env = writeCliConfig(root, {
        scope: { kind: "room", id: "room_one" },
      });
      const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
      const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        calls.push({ url, body });
        if (url.endsWith("/api/agent/v1/routines/query")) {
          throw new Error(
            "automation update must use /routines/get, never 50-item /routines/query",
          );
        }
        if (url.endsWith("/api/agent/v1/routines/get")) {
          return Response.json({
            routine: {
              id: body.routine_id,
              name: "Old Name",
              instruction: "Old instruction",
              schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
              enabled: true,
              revision: body.target_agent_id ? 11 : 7,
            },
          });
        }
        if (url.endsWith("/api/agent/v1/routines/updates")) {
          return Response.json({
            routine: {
              id: body.routine_id,
              name: body.name ?? "Old Name",
              instruction: "Old instruction",
              schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
              enabled: true,
              revision: Number(body.expected_revision) + 1,
            },
          });
        }
        throw new Error(`unexpected url ${url}`);
      });

      // 1. 51st+ routine in current room
      const code51 = await runCli(
        ["automation", "update", "routine_51", "--name", "Fifty-First"],
        {
          cwd: root,
          env,
          fetch: fetchMock,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(code51).toBe(0);
      expect(calls[0]?.url).toContain("/api/agent/v1/routines/get");
      expect(calls[0]?.body).toEqual({ routine_id: "routine_51" });
      expect(calls[1]?.url).toContain("/api/agent/v1/routines/updates");
      expect(calls[1]?.body.expected_revision).toBe(7);

      // 2. Cross-agent routine forwarding target_agent_id
      const codeCross = await runCli(
        [
          "automation",
          "update",
          "routine_cross_99",
          "--target-agent-id",
          "actor_specialist",
          "--name",
          "Cross Updated",
        ],
        {
          cwd: root,
          env,
          fetch: fetchMock,
          stdout: () => {},
          stderr: () => {},
        },
      );
      expect(codeCross).toBe(0);
      expect(calls[2]?.url).toContain("/api/agent/v1/routines/get");
      expect(calls[2]?.body).toEqual({
        routine_id: "routine_cross_99",
        target_agent_id: "actor_specialist",
      });
      expect(calls[3]?.url).toContain("/api/agent/v1/routines/updates");
      expect(calls[3]?.body.expected_revision).toBe(11);
      expect(calls[3]?.body.target_agent_id).toBe("actor_specialist");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports --quiet/--no-quiet, --fail-loud/--no-fail-loud, and report-source-failure", async () => {
    const createCmd = command("automation create");
    const updateCmd = command("automation update");
    const reportCmd = command("automation report-source-failure");

    const quietDisabled = await createCmd.normalize(
      args({
        "--name": "Loud check",
        "--content": "Check repo",
        "--every-minutes": "30",
        "--no-quiet": "true",
        "--fail-loud": "true",
      }),
      reader,
    );
    expect(quietDisabled.input.quiet_when_unchanged).toBe(false);
    expect(quietDisabled.input.fail_loud_on_missing_source).toBe(true);

    await expect(
      createCmd.normalize(
        args({
          "--name": "Conflict",
          "--content": "Check repo",
          "--every-minutes": "30",
          "--quiet": "true",
          "--no-quiet": "true",
        }),
        reader,
      ),
    ).rejects.toThrow();

    const updated = await updateCmd.normalize(
      args(
        {
          "--quiet": "true",
          "--no-fail-loud": "true",
        },
        ["routine_quiet_1"],
      ),
      reader,
    );
    expect(updated.input.quiet_when_unchanged).toBe(true);
    expect(updated.input.fail_loud_on_missing_source).toBe(false);

    const reported = await reportCmd.normalize(
      args(
        {
          "--source": "GitHub",
          "--reason": "OAuth token expired (401)",
        },
        ["routine_quiet_1"],
      ),
      reader,
    );
    expect(reported.input).toEqual({
      routine_id: "routine_quiet_1",
      source: "GitHub",
      reason: "OAuth token expired (401)",
    });
  });
});
