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

async function setupContext(scopeKind: "room" | "task") {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-watch-pr-cli-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    url: "http://teamhub.test",
    token: "tok_test",
    scope:
      scopeKind === "room"
        ? { kind: "room", id: "room_watch" }
        : { kind: "task", id: "task_watch" },
  });
  return { root, env };
}

describe("teamhub routine watch-pr and watch-pr stop", () => {
  it("normalizes PR references and sends structured watch-pr options", async () => {
    const { root, env } = await setupContext("room");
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
      return Response.json({
        routine: {
          id: "routine_watch_42",
          name: "Watch PR oldwinter/linger#42",
          instruction: "Watch GitHub PR oldwinter/linger#42",
          mention_actor_id: "actor_me",
          schedule: {
            kind: "once_wait",
            wait_event_source: "github",
            wait_event_key: "oldwinter/linger#42",
            wait_event_kinds: [
              "ci_failed",
              "ci_finished",
              "ci_passed",
              "comment",
              "pr_closed",
              "pr_conflicted",
              "pr_merged",
              "pr_pushed",
              "review",
              "review_comment",
            ],
            run_at: "2026-12-30T18:00:00Z",
            timezone: "UTC",
          },
          watch_pr: {
            pr_subject: "oldwinter/linger#42",
            attempt: 0,
            max_attempts: 3,
            last_head_sha: "abc1234",
            awaiting_push: false,
            work_item_id: "wi_42",
            task_id: "task_42",
          },
          enabled: true,
          revision: 1,
        },
      });
    });

    let stdout = "";
    let stderr = "";
    const code = await runCli(
      [
        "routine",
        "watch-pr",
        "https://github.com/OldWinter/Linger/pull/42/files",
        "--for",
        "3h30m",
        "--max-attempts",
        "3",
        "--work-item-id",
        "wi_42",
        "--task-id",
        "task_42",
        "--head-sha",
        "ABC1234",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (chunk) => {
          stdout += chunk;
        },
        stderr: (chunk) => {
          stderr += chunk;
        },
      },
    );
    expect(code, stderr).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("/api/agent/v1/routines/watch-pr");
    expect(calls[0]?.body).toMatchObject({
      pr: "oldwinter/linger#42",
      for_duration: "3h30m",
      max_attempts: 3,
      work_item_id: "wi_42",
      task_id: "task_42",
      head_sha: "abc1234",
      mention_actor_id: "self",
    });
    expect(stdout).toContain("PR: oldwinter/linger#42");
    expect(stdout).toContain("Attempts: 0/3");
    expect(stdout).toContain("Head SHA: abc1234");
    expect(stdout).toContain("Work Item ID: wi_42");
    expect(stdout).toContain("Task ID: task_42");
  });

  it("stops an active watch-pr and handles idempotent already-stopped responses", async () => {
    const { root, env } = await setupContext("room");
    let count = 0;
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
      expect(url).toContain("/api/agent/v1/routines/watch-pr/stop");
      expect(body.pr).toBe("oldwinter/linger#88");
      count += 1;
      if (count === 1) {
        return Response.json({
          stopped: true,
          pr_subject: "oldwinter/linger#88",
          routine_id: "routine_watch_88",
        });
      }
      return Response.json({
        stopped: false,
        pr_subject: "oldwinter/linger#88",
      });
    });

    let out1 = "";
    const code1 = await runCli(
      [
        "routine",
        "watch-pr",
        "stop",
        "https://github.com/OldWinter/Linger/pull/88",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (c) => {
          out1 += c;
        },
        stderr: () => {},
      },
    );
    expect(code1).toBe(0);
    expect(out1).toContain(
      "Stopped watch-pr for oldwinter/linger#88 (routine_watch_88)",
    );

    let out2 = "";
    const code2 = await runCli(
      ["routine", "watch-pr", "stop", "oldwinter/linger#88"],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (c) => {
          out2 += c;
        },
        stderr: () => {},
      },
    );
    expect(code2).toBe(0);
    expect(out2).toContain("No active watch-pr found for oldwinter/linger#88");
  });

  it("rejects conflicting horizon flags, out-of-range options, invalid PR refs, and task context", async () => {
    const { root, env } = await setupContext("room");
    const noFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("should not call fetch");
    });

    const invalidCases = [
      [
        "routine",
        "watch-pr",
        "oldwinter/linger#42",
        "--for",
        "2h",
        "--by",
        "2026-12-30T18:00:00Z",
      ],
      ["routine", "watch-pr", "oldwinter/linger#42", "--for", "8d"],
      ["routine", "watch-pr", "oldwinter/linger#42", "--for", "30s"],
      ["routine", "watch-pr", "oldwinter/linger#42", "--max-attempts", "4"],
      ["routine", "watch-pr", "oldwinter/linger#42", "--head-sha", "not-hex!"],
      ["routine", "watch-pr", "https://github.com/oldwinter/linger/issues/42"],
      ["routine", "watch-pr", "https://evil.com/oldwinter/linger/pull/42"],
    ];
    for (const args of invalidCases) {
      let stderr = "";
      const code = await runCli(args, {
        cwd: root,
        env,
        fetch: noFetch,
        stdout: () => {},
        stderr: (c) => {
          stderr += c;
        },
      });
      expect(code, `expected non-zero exit for ${args.join(" ")}`).not.toBe(0);
      expect(stderr.length).toBeGreaterThan(0);
    }
    expect(noFetch).not.toHaveBeenCalled();

    const taskCtx = await setupContext("task");
    let taskErr = "";
    const taskCode = await runCli(
      ["routine", "watch-pr", "oldwinter/linger#42"],
      {
        cwd: taskCtx.root,
        env: taskCtx.env,
        fetch: noFetch,
        stdout: () => {},
        stderr: (c) => {
          taskErr += c;
        },
      },
    );
    expect(taskCode).not.toBe(0);
    expect(taskErr).toContain("unavailable inside a Task context");
  });

  it("supports automation watch-pr and watch-pr stop with --target-agent-id", async () => {
    const { root, env } = await setupContext("room");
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
      if (url.endsWith("/api/agent/v1/routines/watch-pr/stop")) {
        return Response.json({
          stopped: true,
          pr_subject: "oldwinter/linger#99",
          routine_id: "routine_watch_99",
        });
      }
      return Response.json({
        routine: {
          id: "routine_watch_99",
          room_id: "room_direct_specialist",
          name: "Watch PR oldwinter/linger#99",
          instruction: "Watch GitHub PR oldwinter/linger#99",
          schedule: {
            kind: "once_wait",
            wait_event_source: "github",
            wait_event_key: "oldwinter/linger#99",
            wait_event_kinds: ["ci_passed", "ci_failed"],
            run_at: "2026-12-30T18:00:00Z",
            timezone: "UTC",
          },
          watch_pr: {
            pr_subject: "oldwinter/linger#99",
            attempt: 0,
            max_attempts: 2,
            awaiting_push: false,
          },
          mention_actor_id: "actor_specialist",
          enabled: true,
          revision: 1,
        },
      });
    });

    let startOut = "";
    const startCode = await runCli(
      [
        "automation",
        "watch-pr",
        "oldwinter/linger#99",
        "--for",
        "2h",
        "--target-agent-id",
        "actor_specialist",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (c) => {
          startOut += c;
        },
        stderr: () => {},
      },
    );
    expect(startCode).toBe(0);
    expect(calls[0]?.url).toContain("/api/agent/v1/routines/watch-pr");
    expect(calls[0]?.body.target_agent_id).toBe("actor_specialist");
    expect(calls[0]?.body.pr).toBe("oldwinter/linger#99");
    expect(startOut).toContain("Created automation routine_watch_99");
    expect(startOut).toContain("Room ID: room_direct_specialist");
    expect(startOut).toContain("PR: oldwinter/linger#99");
    expect(startOut).toContain("Attempts: 0/2");

    let stopOut = "";
    const stopCode = await runCli(
      [
        "automation",
        "watch-pr",
        "stop",
        "oldwinter/linger#99",
        "--target-agent-id",
        "actor_specialist",
      ],
      {
        cwd: root,
        env,
        fetch: fetchMock,
        stdout: (c) => {
          stopOut += c;
        },
        stderr: () => {},
      },
    );
    expect(stopCode).toBe(0);
    expect(calls[1]?.url).toContain("/api/agent/v1/routines/watch-pr/stop");
    expect(calls[1]?.body).toMatchObject({
      pr: "oldwinter/linger#99",
      target_agent_id: "actor_specialist",
    });
    expect(calls[1]?.body.invocation_id).toEqual(expect.any(String));
    expect(stopOut).toContain(
      "Stopped watch-pr for oldwinter/linger#99 (routine_watch_99)",
    );
  });
});
