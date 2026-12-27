import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import {
  classifyErrorRecovery,
  formatCommandError,
  type ErrorNextAction,
} from "./command-errors.js";
import { commandSchema, findCommand } from "./domain-commands.js";
import { CliError } from "./errors.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function runWithEnv(
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof fetch;
    configured?: boolean;
    token?: string;
    scope?: { kind: "room" | "task"; id: string };
  } = {},
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-whoami-doctor-"));
  roots.push(cwd);
  const env =
    options.env ??
    (options.configured
      ? writeCliConfig(path.join(cwd, "secret-config-dir"), {
          token: options.token ?? "th_agent_super_secret_token_999",
          scope: options.scope ?? { kind: "room", id: "room_1" },
        })
      : { HOME: path.join(cwd, "missing-home") });
  const fetcher = vi.fn<typeof fetch>(
    options.fetch ??
      (async () => {
        throw new Error("unexpected fetch");
      }),
  );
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
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), fetcher };
}

const sampleWhoamiPayload = {
  actor: {
    kind: "anotherme",
    agent_id: "agent_1",
    tenant_id: "tenant_1",
    room_id: "room_1",
    task_context: false,
    sponsor_bound: true,
  },
  policy: {
    mode: "default",
    read_only_sweep: false,
    external_taint: false,
    allowed_tiers: ["tier_a", "tier_b", "tier_c", "legacy"],
    allowed_action_count: 185,
    restricted_reasons: [],
  },
  sandbox_passport: {
    backend: "seatbelt",
    enforced: true,
    read_only_sweep: false,
    network_mode: "loopback_only",
    writable_scope_labels: ["workspace"],
    denied_categories: ["ssh_keys"],
    git_gateway_repos: ["oldwinter/linger"],
  },
  output_controls: {
    supported_flags: ["fields", "compact", "max_tokens"],
  },
};

describe("teamhub whoami and doctor", () => {
  it("runs teamhub whoami --capabilities in JSON and text modes and validates against output_schema", async () => {
    const def = findCommand(["whoami"])!;
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const jsonRes = await runWithEnv(["whoami", "--capabilities", "--json"], {
      configured: true,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        expect(url).toContain("/api/agent/v1/whoami/capabilities");
        return Response.json(sampleWhoamiPayload, {
          headers: { "Cache-Control": "no-store" },
        });
      },
    });
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    const parsed = JSON.parse(jsonRes.stdout);
    expect(validate(parsed), ajv.errorsText(validate.errors)).toBe(true);
    expect(parsed.actor.kind).toBe("anotherme");
    expect(parsed.sandbox_passport.enforced).toBe(true);

    const textRes = await runWithEnv(["whoami", "--capabilities"], {
      configured: true,
      fetch: async () => Response.json(sampleWhoamiPayload),
    });
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("Actor: anotherme");
    expect(textRes.stdout).toContain("SandboxPassport: enforced");
    expect(textRes.stdout).toContain("--fields, --compact, --max-tokens");

    // Works with global output budget flags (--fields + --compact).
    const projectedRes = await runWithEnv(
      [
        "whoami",
        "--capabilities",
        "--fields",
        "actor.kind,policy.mode",
        "--compact",
        "--json",
      ],
      {
        configured: true,
        fetch: async () => Response.json(sampleWhoamiPayload),
      },
    );
    expect(projectedRes.code).toBe(0);
    expect(JSON.parse(projectedRes.stdout)).toEqual({
      actor: { kind: "anotherme" },
      policy: { mode: "default" },
    });
  });

  it("runs teamhub doctor --json offline with zero credentials and leaks zero paths or secrets", async () => {
    const def = findCommand(["doctor"])!;
    expect(def.offline).toBe(true);
    const schemaDoc = await commandSchema(def);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const res = await runWithEnv(["doctor", "--json"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.fetcher).not.toHaveBeenCalled();

    const parsed = JSON.parse(res.stdout);
    expect(validate(parsed), ajv.errorsText(validate.errors)).toBe(true);
    expect(parsed.status).toBe("warn");
    expect(parsed.config.configured).toBe(false);
    expect(parsed.config.auth_present).toBe(false);
    expect(parsed.capabilities_index.healthy).toBe(true);
    expect(parsed.capabilities_index.command_count).toBeGreaterThan(50);
    expect(parsed.api_reachable).toBe(false);
    expect(parsed.policy_mode).toBeNull();
    expect(parsed.read_only_sweep).toBeNull();
    expect(parsed.sandbox_passport_enforced).toBeNull();
    expect(res.stdout).not.toContain("missing-home");
  });

  it("skips live probe on teamhub doctor --offline even when credentials exist and never leaks tokens or config paths", async () => {
    const res = await runWithEnv(["doctor", "--offline", "--json"], {
      configured: true,
      token: "th_run_secret_token_never_print",
    });
    expect(res.code).toBe(0);
    expect(res.fetcher).not.toHaveBeenCalled();
    expect(res.stdout).not.toContain("th_run_secret_token_never_print");
    expect(res.stdout).not.toContain("secret-config-dir");
    const parsed = JSON.parse(res.stdout);
    expect(parsed.offline_mode).toBe(true);
    expect(parsed.config.configured).toBe(true);
    expect(parsed.config.auth_present).toBe(true);
    expect(parsed.config.token_kind).toBe("run_token");
    expect(parsed.live_probe.attempted).toBe(false);
    expect(parsed.api_reachable).toBe(false);
  });

  it("probes GET /api/agent/v1/whoami/capabilities on live teamhub doctor --json and reports health and failure hints", async () => {
    const okRes = await runWithEnv(["doctor", "--json"], {
      configured: true,
      fetch: async () =>
        Response.json({
          ...sampleWhoamiPayload,
          policy: {
            ...sampleWhoamiPayload.policy,
            mode: "read_only_sweep",
            read_only_sweep: true,
          },
        }),
    });
    expect(okRes.code).toBe(0);
    expect(okRes.fetcher).toHaveBeenCalledTimes(1);
    expect(okRes.stdout).not.toContain("th_agent_super_secret_token_999");
    expect(okRes.stdout).not.toContain("secret-config-dir");
    const okParsed = JSON.parse(okRes.stdout);
    expect(okParsed.status).toBe("ok");
    expect(okParsed.api_reachable).toBe(true);
    expect(okParsed.policy_mode).toBe("read_only_sweep");
    expect(okParsed.read_only_sweep).toBe(true);
    expect(okParsed.sandbox_passport_enforced).toBe(true);

    // 401 failure during live probe still exits 0 with actionable fail check.
    const failRes = await runWithEnv(["doctor", "--json"], {
      configured: true,
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "agent_credential_invalid",
              message: "revoked",
              request_id: "req_1",
            },
          },
          { status: 401 },
        ),
    });
    expect(failRes.code).toBe(0);
    const failParsed = JSON.parse(failRes.stdout);
    expect(failParsed.status).toBe("fail");
    expect(failParsed.api_reachable).toBe(false);
    expect(failParsed.live_probe.error_code).toBe("agent_credential_invalid");
    const apiCheck = (
      failParsed.checks as Array<{
        name: string;
        status: string;
        next_action?: string;
        suggested_command?: string;
      }>
    ).find((c) => c.name === "api_probe");
    expect(apiCheck).toMatchObject({
      name: "api_probe",
      status: "fail",
      next_action: "reauthenticate",
      suggested_command: "teamhub doctor --json",
    });
  });

  it("discovers whoami and doctor in English and Chinese offline capability search", async () => {
    const zhSelfCheck = "\u81ea\u68c0";
    const zhWhoami = "\u6211\u662f\u8c01";

    for (const [query, expected] of [
      ["whoami", "whoami"],
      [zhWhoami, "whoami"],
      ["doctor", "doctor"],
      [zhSelfCheck, "doctor"],
    ] as const) {
      const res = await runWithEnv(["capabilities", "search", query, "--json"]);
      expect(res.code, query).toBe(0);
      expect(res.fetcher).not.toHaveBeenCalled();
      const parsed = JSON.parse(res.stdout) as {
        matches: Array<{ command: string }>;
      };
      expect(
        parsed.matches.some((m) => m.command === expected),
        `expected ${expected} for ${query}`,
      ).toBe(true);
    }
  });
});

describe("structured CliError recovery guidance", () => {
  it("maps every error category deterministically to next_action, suggested_command, and retryable", () => {
    const cases: ReadonlyArray<{
      name: string;
      error: CliError;
      wantAction: ErrorNextAction;
      wantRetryable: boolean;
      wantCommand?: string;
    }> = [
      {
        name: "confirmation required (exit code 6)",
        error: new CliError("authorization_required", "approval needed", {
          exit_code: 6,
          reason: "cli_action_confirmation",
        }),
        wantAction: "wait_for_approval",
        wantRetryable: false,
      },
      {
        name: "401 unauthenticated",
        error: new CliError(
          "unauthenticated",
          "bad token",
          { http_status: 401 },
          "remote",
        ),
        wantAction: "reauthenticate",
        wantRetryable: false,
        wantCommand: "teamhub doctor --json",
      },
      {
        name: "missing credentials configuration_error",
        error: new CliError("configuration_error", "missing config"),
        wantAction: "reauthenticate",
        wantRetryable: false,
        wantCommand: "teamhub doctor --json",
      },
      {
        name: "403 policy / read_only_sweep forbidden",
        error: new CliError(
          "operation_forbidden",
          "blocked",
          { http_status: 403, reason: "read_only_sweep" },
          "remote",
        ),
        wantAction: "check_capabilities",
        wantRetryable: false,
        wantCommand: "teamhub whoami --capabilities --json",
      },
      {
        name: "context mismatch",
        error: new CliError("context_identity_invalid", "wrong context"),
        wantAction: "switch_context",
        wantRetryable: false,
        wantCommand: "teamhub whoami --capabilities --json",
      },
      {
        name: "409 idempotency conflict",
        error: new CliError(
          "idempotency_conflict",
          "conflict",
          { http_status: 409, retryable: false },
          "remote",
        ),
        wantAction: "retry_with_operation_id",
        wantRetryable: true,
      },
      {
        name: "400 validation error",
        error: new CliError("invalid_input", "bad flag", { http_status: 400 }),
        wantAction: "fix_arguments",
        wantRetryable: false,
      },
      {
        name: "413 payload too large",
        error: new CliError("payload_too_large", "too big", {
          http_status: 413,
        }),
        wantAction: "narrow_scope",
        wantRetryable: false,
      },
      {
        name: "429 rate limited",
        error: new CliError(
          "rate_limited",
          "slow down",
          { http_status: 429 },
          "remote",
        ),
        wantAction: "retry_later",
        wantRetryable: true,
      },
      {
        name: "503 transient dependency unavailable",
        error: new CliError(
          "dependency_unavailable",
          "down",
          { http_status: 503 },
          "remote",
        ),
        wantAction: "retry_later",
        wantRetryable: true,
      },
      {
        name: "external outcome_unknown non-retryable",
        error: new CliError("outcome_unknown", "external write", {
          operation_id: "op_1",
          retryable: false,
          dispatched: true,
        }),
        wantAction: "inspect_error",
        wantRetryable: false,
      },
      {
        name: "404 not found",
        error: new CliError(
          "not_found",
          "missing",
          { http_status: 404 },
          "remote",
        ),
        wantAction: "inspect_error",
        wantRetryable: false,
      },
    ];

    for (const tc of cases) {
      const formatted = formatCommandError(tc.error, { command: "whoami" });
      expect(formatted.next_action, tc.name).toBe(tc.wantAction);
      expect(formatted.retryable, tc.name).toBe(tc.wantRetryable);
      if (tc.wantCommand !== undefined) {
        expect(formatted.suggested_command, tc.name).toBe(tc.wantCommand);
      } else {
        expect(formatted.suggested_command, tc.name).toBeUndefined();
      }
    }
  });

  it("never embeds unsanitized shell injection or tokens into suggested_command", () => {
    const poisoned = formatCommandError(
      new CliError("invalid_request", "bad", {
        next_command: "teamhub whoami --token th_agent_leak; rm -rf /",
      }),
      { command: "whoami" },
    );
    expect(poisoned.suggested_command).toBeUndefined();
    expect(poisoned.details?.next_command).toBeUndefined();

    const direct = classifyErrorRecovery(
      new CliError("unauthenticated", "bad", { http_status: 401 }),
    );
    expect(direct.suggested_command).toBe("teamhub doctor --json");
  });
});
