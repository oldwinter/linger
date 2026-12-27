import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { formatCommandError } from "./command-errors.js";
import { CliError } from "./errors.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { requestUrlText } from "./test-support/fetch-text.js";
import type { CliTiming } from "./timing.js";

const roots: string[] = [];

afterEach(() => {
  roots
    .splice(0)
    .forEach((root) => rmSync(root, { recursive: true, force: true }));
});

function createWaitFixture(
  fetchImpl: typeof fetch,
  options?: { initialNowMs?: number },
) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-wait-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-wait-cfg-"));
  roots.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_wait_test_token_123456",
    scope: { kind: "room", id: "room_one" },
  });

  let nowMs = options?.initialNowMs ?? 1_000_000;
  const sleptMs: number[] = [];
  const timing: CliTiming = {
    now: () => nowMs,
    record: () => {},
    measure: async <T>(_phase: string, fn: () => Promise<T>) => fn(),
    flush: async () => true,
  };
  const sleep = async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) throw new Error("aborted");
    sleptMs.push(ms);
    nowMs += ms;
  };

  const stdout: string[] = [];
  const stderr: string[] = [];
  const fetcher = vi.fn<typeof fetch>(fetchImpl);

  const run = async (args: readonly string[], signal?: AbortSignal) => {
    stdout.length = 0;
    stderr.length = 0;
    sleptMs.length = 0;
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
      timing,
      sleep,
      ...(signal ? { signal } : {}),
    });
    return {
      code,
      stdout: stdout.join(""),
      stderr: stderr.join(""),
      sleptMs: [...sleptMs],
    };
  };

  return { run, fetcher };
}

describe("teamhub wait approval", () => {
  it("polls pending until approved with adaptive backoff and supports JSON, text, and output budget flags", async () => {
    let calls = 0;
    const f = createWaitFixture(async (url) => {
      calls += 1;
      expect(requestUrlText(url)).toBe(
        "https://teamhub.test/api/agent/v1/confirmations/dec_1234",
      );
      if (calls < 3) {
        return Response.json({
          request_id: "dec_1234",
          action: "room.delete",
          status: "pending",
          created_at: "2026-12-27T06:00:00Z",
          expires_at: "2026-12-27T06:10:00Z",
          execution_status: "pending",
          summary: "Delete room",
        });
      }
      return Response.json({
        request_id: "dec_1234",
        action: "room.delete",
        status: "approved",
        created_at: "2026-12-27T06:00:00Z",
        decided_at: "2026-12-27T06:00:06Z",
        expires_at: "2026-12-27T06:10:00Z",
        execution_status: "succeeded",
        summary: "Room deleted.",
      });
    });

    const jsonRes = await f.run([
      "wait",
      "approval",
      "dec_1234",
      "--interval",
      "1s",
      "--timeout",
      "30s",
      "--json",
    ]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(jsonRes.sleptMs).toEqual([1000, 1250]);
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      request_id: "dec_1234",
      action: "room.delete",
      status: "approved",
      execution_status: "succeeded",
    });

    // Composes with Wave 2 --fields and --compact.
    calls = 2;
    const budgetRes = await f.run([
      "wait",
      "approval",
      "dec_1234",
      "--fields",
      "request_id,status",
      "--compact",
    ]);
    expect(budgetRes.code).toBe(0);
    expect(JSON.parse(budgetRes.stdout)).toEqual({
      request_id: "dec_1234",
      status: "approved",
    });

    // Readable text output.
    calls = 2;
    const textRes = await f.run(["wait", "approval", "dec_1234"]);
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("Approval dec_1234: approved");
    expect(textRes.stdout).toContain("Action: room.delete");
    expect(textRes.stdout).toContain("Execution: succeeded");
  });

  it("returns structured non-zero errors for rejected, cancelled, and expired statuses", async () => {
    for (const tc of [
      {
        status: "rejected",
        wantExit: 4,
        wantCode: "approval_rejected",
        wantNextAction: "inspect_error",
        wantRetryable: false,
      },
      {
        status: "cancelled",
        wantExit: 4,
        wantCode: "approval_cancelled",
        wantNextAction: "inspect_error",
        wantRetryable: false,
      },
      {
        status: "expired",
        wantExit: 3,
        wantCode: "approval_expired",
        wantNextAction: "retry_later",
        wantRetryable: true,
      },
    ]) {
      const f = createWaitFixture(async () =>
        Response.json({
          request_id: "dec_term_1",
          action: "widgets.delete",
          status: tc.status,
          created_at: "2026-12-27T06:00:00Z",
        }),
      );
      const res = await f.run(["wait", "approval", "dec_term_1", "--json"]);
      expect(res.code, tc.status).toBe(tc.wantExit);
      expect(res.stdout).toBe("");
      const errBody = JSON.parse(res.stderr).error as Record<string, unknown>;
      expect(errBody.code).toBe(tc.wantCode);
      expect(errBody.next_action).toBe(tc.wantNextAction);
      expect(errBody.retryable).toBe(tc.wantRetryable);
      expect(errBody.details).toMatchObject({
        request_id: "dec_term_1",
        approval_status: tc.status,
        action: "widgets.delete",
      });
    }
  });

  it("returns retryable wait_for_approval timeout when confirmation stays pending past deadline", async () => {
    const f = createWaitFixture(async () =>
      Response.json({
        request_id: "dec_slow_42",
        action: "room.delete",
        status: "pending",
        created_at: "2026-12-27T06:00:00Z",
      }),
    );

    const res = await f.run([
      "wait",
      "approval",
      "dec_slow_42",
      "--timeout",
      "2s",
      "--interval",
      "1s",
      "--json",
    ]);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe("");
    const errBody = JSON.parse(res.stderr).error as Record<string, unknown>;
    expect(errBody.code).toBe("approval_timeout");
    expect(errBody.next_action).toBe("wait_for_approval");
    expect(errBody.retryable).toBe(true);
    expect(errBody.suggested_command).toBe(
      "teamhub wait approval dec_slow_42 --json",
    );
  });

  it("recovers from transient 503 and 429 responses within timeout and fails fast on 404", async () => {
    let attempt = 0;
    const f = createWaitFixture(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: "dependency_unavailable",
              message: "temporary",
              request_id: "req_1",
            },
          }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      if (attempt === 2) {
        return new Response(
          JSON.stringify({
            error: {
              code: "rate_limited",
              message: "slow down",
              request_id: "req_2",
            },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "2",
            },
          },
        );
      }
      return Response.json({
        request_id: "dec_retry_1",
        action: "room.delete",
        status: "approved",
        created_at: "2026-12-27T06:00:00Z",
      });
    });

    const okRes = await f.run([
      "wait",
      "approval",
      "dec_retry_1",
      "--interval",
      "500ms",
      "--timeout",
      "20s",
      "--json",
    ]);
    expect(okRes.code).toBe(0);
    expect(okRes.sleptMs).toEqual([500, 2000]);

    const notFound = createWaitFixture(async () =>
      Response.json(
        {
          error: {
            code: "not_found",
            message: "missing",
            request_id: "req_404",
          },
        },
        { status: 404 },
      ),
    );
    const nfRes = await notFound.run([
      "wait",
      "approval",
      "dec_missing_1",
      "--json",
    ]);
    expect(nfRes.code).toBe(5);
    expect(notFound.fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid durations and leading-hyphen values cleanly with exit code 2 and fix_arguments", async () => {
    const f = createWaitFixture(async () => {
      throw new Error("should not reach network");
    });

    for (const args of [
      ["wait", "approval", "dec_1234", "--timeout", "0s", "--json"],
      ["wait", "approval", "dec_1234", "--timeout", "31m", "--json"],
      ["wait", "approval", "dec_1234", "--timeout", "--json"],
      ["wait", "approval", "dec_1234", "--timeout=-5s", "--json"],
      ["wait", "approval", "dec_1234", "--interval", "100ms", "--json"],
      ["wait", "approval", "dec_1234", "--interval", "31s", "--json"],
      ["wait", "approval", "dec_1234", "--interval", "--json"],
      ["wait", "approval", "dec_1234", "--interval=-1s", "--json"],
      ["wait", "approval", "dec_1234", "--timeout", "notaduration", "--json"],
    ]) {
      const res = await f.run(args);
      expect(res.code, args.join(" ")).toBe(2);
      const errBody = JSON.parse(res.stderr).error as Record<string, unknown>;
      expect(errBody.next_action, args.join(" ")).toBe("fix_arguments");
      expect(errBody.retryable, args.join(" ")).toBe(false);
    }
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it("populates suggested_command on exit-code-6 errors only for wait-approval-valid request_ids", () => {
    for (const validId of ["dec_0123456789_abc-DEF", "dec.v1:42"]) {
      const safe = formatCommandError(
        new CliError("authorization_required", "Confirmation required", {
          exit_code: 6,
          reason: "cli_action_confirmation",
          request_id: validId,
        }),
        { command: "room delete" },
      );
      expect(safe.next_action, validId).toBe("wait_for_approval");
      expect(safe.suggested_command, validId).toBe(
        `teamhub wait approval ${validId} --json`,
      );
    }

    for (const maliciousId of [
      "dec;rm -rf /",
      "dec$(whoami)",
      "dec`id`",
      "dec_1 | cat /etc/passwd",
      "dec\ninjected",
      "../etc/passwd",
      "",
      "_test",
      "-leading-dash",
      ".dotstart",
      ":colonstart",
      "a".repeat(129),
    ]) {
      const unsafe = formatCommandError(
        new CliError("authorization_required", "Confirmation required", {
          exit_code: 6,
          reason: "cli_action_confirmation",
          request_id: maliciousId,
        }),
        { command: "room delete" },
      );
      expect(unsafe.next_action, maliciousId).toBe("wait_for_approval");
      expect(unsafe.suggested_command, maliciousId).toBeUndefined();
    }
  });

  it("discovers wait approval offline in English and Chinese via capabilities search", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-wait-cap-"));
    roots.push(cwd);
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new Error("offline search must not call fetch");
    });

    for (const query of ["wait approval", "\u7b49\u5f85\u5ba1\u6279"]) {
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
        payload.matches.some((m) => m.command === "wait approval"),
        `expected wait approval for "${query}"`,
      ).toBe(true);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});
