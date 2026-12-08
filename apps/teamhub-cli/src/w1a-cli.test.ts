import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { searchCapabilities } from "./capabilities-index.js";
import { formatCommandError } from "./command-errors.js";
import { resolveCommandApproval } from "./command-manifest.js";
import { EXIT_CODE_PENDING_CONFIRMATION } from "./confirmation-contract.js";
import { commandDefinitions } from "./domain-commands.js";
import { CliError } from "./errors.js";
import { createTeamHubClient, teamHubData } from "./http-client.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function makeTestEnv() {
  const dir = await mkdtemp(path.join(tmpdir(), "teamhub-w1a-cli-"));
  tempRoots.push(dir);
  const env = writeCliConfig(dir, {
    url: "https://teamhub.test",
    token: `th_agent_${"B".repeat(43)}`,
    scope: { kind: "room", id: "room_one" },
  });
  return { cwd: dir, env };
}

describe("Wave 1A CLI hardening & P0 domain guarantees", () => {
  it("defaults capabilities search limit to 5 and avoids false media bridge trigger on Chinese local-model queries", () => {
    const zhLocalModel = "\u672c\u5730\u6a21\u578b";
    const zhResult = searchCapabilities(zhLocalModel, commandDefinitions, {
      resolveApproval: resolveCommandApproval,
    });
    expect(zhResult.matches.length).toBeLessThanOrEqual(5);
    expect(zhResult.matches[0]?.domain).toBe("models");
    for (const match of zhResult.matches) {
      if (match.command === "image-gen" || match.command === "video-gen") {
        expect(match.recommended_invocation).toBeUndefined();
      }
    }

    const bareLocal = searchCapabilities("local", commandDefinitions, {
      resolveApproval: resolveCommandApproval,
    });
    expect(bareLocal.matches.length).toBeLessThanOrEqual(5);
    for (const match of bareLocal.matches) {
      if (match.command === "image-gen" || match.command === "video-gen") {
        expect(match.recommended_invocation).toBeUndefined();
      }
    }
  });

  it("extracts item.reason in normalizeArrayDetailIssues when item.message is absent", async () => {
    const client = createTeamHubClient(
      {
        url: "https://teamhub.test",
        token: `th_agent_${"C".repeat(43)}`,
        scope: { kind: "room", id: "room_one" },
        identityKey: "test-identity-w1a",
      },
      {
        fetch: async () =>
          new Response(
            JSON.stringify({
              error: {
                code: "invalid_request",
                message: "Validation failed",
                request_id: "req_reason_1",
                details: [{ field: "agent", reason: "Agent has active runs" }],
              },
            }),
            {
              status: 400,
              headers: { "content-type": "application/json" },
            },
          ),
      },
    );
    await expect(
      teamHubData(client.api.GET("/api/agent/v1/system/status")),
    ).rejects.toMatchObject({
      code: "invalid_request",
      details: {
        issues: [{ path: "agent", message: "Agent has active runs" }],
      },
    });
  });

  it("never exits 6 for a readOnly command even if payload includes status pending_confirmation", async () => {
    const { cwd, env } = await makeTestEnv();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["system", "status", "--json"], {
      cwd,
      env,
      stdout: (chunk) => {
        stdout.push(chunk);
      },
      stderr: (chunk) => {
        stderr.push(chunk);
      },
      fetch: async () =>
        Response.json({
          status: "pending_confirmation",
          computer_id: "lc_one",
          online: true,
          supported: true,
          memory_pressure: "normal",
          memory_used_gb: 10,
          memory_total_gb: 24,
          disk_free_gb: 120,
          thermal_state: "nominal",
          bottleneck: "healthy",
          active_models_count: 1,
        }),
    });
    expect(code).toBe(0);
    expect(stderr.join("")).toBe("");
    expect(stdout.join("")).toContain('"computer_id":"lc_one"');
  });

  it("exits 6 with stdout-only payload and empty stderr for Tier C pending_confirmation", async () => {
    const { cwd, env } = await makeTestEnv();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(
      ["models", "download", "qwen3-4b:Q4_K_M", "--json"],
      {
        cwd,
        env,
        stdout: (chunk) => {
          stdout.push(chunk);
        },
        stderr: (chunk) => {
          stderr.push(chunk);
        },
        fetch: async () =>
          Response.json({
            status: "pending_confirmation",
            approval_request_id: "dec_1",
            room_id: "room_one",
            message_id: "msg_1",
            expires_at: "2026-12-08T15:00:00Z",
            action_code: "models.download",
            action_summary: "Download qwen3-4b:Q4_K_M",
          }),
      },
    );
    expect(code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(stderr.join("")).toBe("");
    expect(JSON.parse(stdout.join(""))).toMatchObject({
      status: "pending_confirmation",
      action_code: "models.download",
    });
  });

  it("rejects Unicode Bidi, line/paragraph separators, parens, and backslashes in next_command", () => {
    const poisoned = [
      "teamhub models status \u202e --json",
      "teamhub models status \u2028 --json",
      "teamhub models status \u2029 --json",
      "teamhub models status $(whoami)",
      "teamhub models status (subshell)",
      "teamhub models status \\nwhoami",
    ];
    for (const next of poisoned) {
      const formatted = formatCommandError(
        new CliError(
          "invalid_request",
          "bad",
          { next_command: next },
          "remote",
        ),
        { command: "models status" },
      );
      expect(formatted.details?.next_command, next).toBeUndefined();
    }

    const safe = formatCommandError(
      new CliError(
        "invalid_request",
        "bad",
        { next_command: "teamhub models status --json" },
        "remote",
      ),
      { command: "models status" },
    );
    expect(safe.details?.next_command).toBe("teamhub models status --json");
  });

  it("prohibits --api-key on models switch and models byok commands", async () => {
    const { cwd, env } = await makeTestEnv();
    for (const argv of [
      ["models", "byok", "test", "--api-key", "sk-secret"],
      ["models", "byok", "list", "--api-key", "sk-secret"],
      ["models", "switch", "--mode", "byok", "--api-key", "sk-secret"],
    ]) {
      const stderr: string[] = [];
      const code = await runCli(argv, {
        cwd,
        env,
        fetch: async () => {
          throw new Error("unexpected fetch for unknown option");
        },
        stdout: () => {},
        stderr: (chunk) => {
          stderr.push(chunk);
        },
      });
      expect(code, argv.join(" ")).not.toBe(0);
      expect(stderr.join("")).toContain("Unknown flag --api-key");
    }
  });

  it("rejects empty --min-confidence and rejects non-daemon Magpie fallback policies", async () => {
    const { cwd, env } = await makeTestEnv();
    const stderrEmpty: string[] = [];
    const emptyCode = await runCli(
      [
        "privacy",
        "routing",
        "set",
        "background_memory",
        "--min-confidence",
        "",
      ],
      {
        cwd,
        env,
        fetch: async () => {
          throw new Error("unexpected fetch");
        },
        stdout: () => {},
        stderr: (chunk) => {
          stderrEmpty.push(chunk);
        },
      },
    );
    expect(emptyCode).toBe(2);
    expect(stderrEmpty.join("")).toContain("--min-confidence");

    const stderrBadPolicy: string[] = [];
    const badPolicyCode = await runCli(
      ["models", "magpie", "takeover", "--fallback-policy", "strict_local"],
      {
        cwd,
        env,
        fetch: async () => {
          throw new Error("unexpected fetch");
        },
        stdout: () => {},
        stderr: (chunk) => {
          stderrBadPolicy.push(chunk);
        },
      },
    );
    expect(badPolicyCode).toBe(2);
    expect(stderrBadPolicy.join("")).toContain(
      "fail_fast, local_omlx, or direct",
    );
  });
});
