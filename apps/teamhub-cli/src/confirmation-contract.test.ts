import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import {
  errorExitCode,
  formatCommandError,
  renderCommandError,
} from "./command-errors.js";
import { commandManifest } from "./command-manifest.js";
import {
  EXIT_CODE_PENDING_CONFIRMATION,
  LEGACY_CONFIRM_STATUSES,
  PENDING_CONFIRMATION_STATUS,
  legacyConfirmExitZeroCommands,
  pendingConfirmationOutputSchema,
} from "./confirmation-contract.js";
import { commandDefinitions, commandSchema } from "./domain-commands.js";
import { CliError, type ErrorCode } from "./errors.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

const SAMPLE_PENDING_RECEIPT = {
  status: "pending_confirmation",
  approval_request_id: "decision_01abc",
  room_id: "room_fixture",
  message_id: "message_01xyz",
  expires_at: "2026-12-08T10:45:00Z",
  action_code: "privacy.policy.set",
  action_summary: "Update local privacy router policy to balanced mode.",
} as const;

async function runWithResponse(
  args: readonly string[],
  responseFactory: () => Response,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-confirm-"));
  roots.push(cwd);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    env: writeCliConfig(path.join(cwd, "config"), {
      scope: { kind: "room", id: "room_fixture" },
    }),
    fetch: vi.fn<typeof fetch>(async () => responseFactory()),
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("Wave 0 Tier C pending_confirmation exit code 6 contract", () => {
  it("validates the exact 7-field W0-1 CliPendingConfirmationResponse with additionalProperties: false", () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(pendingConfirmationOutputSchema);

    expect(
      validate(SAMPLE_PENDING_RECEIPT),
      ajv.errorsText(validate.errors),
    ).toBe(true);
    expect(
      validate({ ...SAMPLE_PENDING_RECEIPT, action_code: "vault.clear" }),
    ).toBe(true);

    // Reject extra fields such as duplicate_request.
    expect(
      validate({ ...SAMPLE_PENDING_RECEIPT, duplicate_request: true }),
    ).toBe(false);

    // Reject missing or malformed expires_at.
    const { expires_at: _omitted, ...missingExpiry } = SAMPLE_PENDING_RECEIPT;
    expect(validate(missingExpiry)).toBe(false);
    expect(validate({ ...SAMPLE_PENDING_RECEIPT, expires_at: "" })).toBe(false);
    expect(
      validate({ ...SAMPLE_PENDING_RECEIPT, expires_at: "not-a-timestamp" }),
    ).toBe(false);

    // Reject legacy status literals.
    for (const legacyStatus of LEGACY_CONFIRM_STATUSES) {
      expect(
        validate({ ...SAMPLE_PENDING_RECEIPT, status: legacyStatus }),
      ).toBe(false);
    }

    // Enforce 2- or 3-segment action_code regex matching W0-1 cliActionCodePattern.
    expect(validate({ ...SAMPLE_PENDING_RECEIPT, action_code: "single" })).toBe(
      false,
    );
    expect(
      validate({ ...SAMPLE_PENDING_RECEIPT, action_code: "a.b.c.d" }),
    ).toBe(false);
    expect(
      validate({ ...SAMPLE_PENDING_RECEIPT, action_code: "Privacy.Policy" }),
    ).toBe(false);
  });

  it("emits pending_confirmation exclusively on stdout (empty stderr) with exit code 6 in JSON and text modes", async () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(pendingConfirmationOutputSchema);

    const jsonRes = await runWithResponse(
      ["routine", "pause", "routine_123", "--json"],
      () => Response.json(SAMPLE_PENDING_RECEIPT),
    );
    expect(jsonRes.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(jsonRes.code).toBe(6);
    expect(jsonRes.stderr).toBe("");
    const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
    expect(parsed.status).toBe(PENDING_CONFIRMATION_STATUS);
    expect(validate(parsed), ajv.errorsText(validate.errors)).toBe(true);

    const textRes = await runWithResponse(
      ["routine", "pause", "routine_123"],
      () => Response.json(SAMPLE_PENDING_RECEIPT),
    );
    expect(textRes.code).toBe(6);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain("pending_confirmation");
    expect(textRes.stdout).toContain("decision_01abc");
    expect(textRes.stdout).toContain("privacy.policy.set");
    expect(textRes.stdout).toContain("2026-12-08T10:45:00Z");
  });

  it("freezes the 14-command legacyConfirmExitZeroCommands ratchet and blocks legacy statuses on new confirm/Tier C commands", async () => {
    expect([...legacyConfirmExitZeroCommands].sort()).toEqual([
      "agent create",
      "agent update",
      "apps execute",
      "feishu-mail reply",
      "feishu-mail send",
      "github comment",
      "github create-issue",
      "gmail reply",
      "gmail send",
      "notion edit",
      "outlook reply",
      "outlook send",
      "room create",
      "slack send",
    ]);

    const definedKeys = new Set(
      commandDefinitions.map((def) => def.command.join(" ")),
    );
    for (const key of legacyConfirmExitZeroCommands) {
      expect(definedKeys.has(key), `stale legacy entry "${key}"`).toBe(true);
    }

    const manifest = commandManifest();
    const approvalByKey = new Map(
      manifest.commands.map((entry) => [
        entry.command.join(" "),
        entry.approval,
      ]),
    );
    for (const def of commandDefinitions) {
      const key = def.command.join(" ");
      if (legacyConfirmExitZeroCommands.has(key)) continue;
      if (def.tier !== "C" && approvalByKey.get(key) !== "confirm") continue;
      const schemaText = JSON.stringify(
        (await commandSchema(def)).output_schema ?? {},
      );
      for (const legacyStatus of LEGACY_CONFIRM_STATUSES) {
        expect(
          schemaText.includes(`"${legacyStatus}"`),
          `non-legacy Tier C/confirm command "${key}" must not emit legacy status "${legacyStatus}"`,
        ).toBe(false);
      }
    }
  });
});

describe("Wave 0 structured error contract and HTTP status mapping", () => {
  it("maps HTTP 422 to exit code 2 and HTTP 410 to exit code 5", async () => {
    expect(
      errorExitCode(new CliError("invalid_input", "bad", { http_status: 422 })),
    ).toBe(2);
    expect(
      errorExitCode(
        new CliError("future_code" as ErrorCode, "unprocessable", {
          http_status: 422,
        }),
      ),
    ).toBe(2);
    expect(
      errorExitCode(new CliError("not_found", "gone", { http_status: 410 })),
    ).toBe(5);
    expect(
      errorExitCode(
        new CliError("future_code" as ErrorCode, "expired", {
          http_status: 410,
        }),
      ),
    ).toBe(5);

    const res422 = await runWithResponse(["routine", "list", "--json"], () =>
      Response.json(
        {
          error: {
            code: "secret_scan_blocked",
            message: "Blocked by scanner",
            details: [
              {
                field: "pages[0]",
                reason: "secret_detected",
                message: "API key found",
              },
            ],
          },
        },
        { status: 422 },
      ),
    );
    expect(res422.code).toBe(2);
    const err422 = JSON.parse(res422.stderr) as {
      error: {
        details?: {
          retryable?: boolean;
          dispatched?: boolean;
          issues?: unknown[];
        };
      };
    };
    expect(err422.error.details?.retryable).toBe(false);
    expect(err422.error.details?.dispatched).toBe(false);
    expect(err422.error.details?.issues).toHaveLength(1);

    const res410 = await runWithResponse(["routine", "list", "--json"], () =>
      Response.json({ message: "Confirmation expired" }, { status: 410 }),
    );
    expect(res410.code).toBe(5);
    const err410 = JSON.parse(res410.stderr) as {
      error: {
        code: string;
        details?: { retryable?: boolean; dispatched?: boolean };
      };
    };
    expect(err410.error.code).toBe("not_found");
    expect(err410.error.details?.retryable).toBe(false);
    expect(err410.error.details?.dispatched).toBe(false);
  });

  it("includes retryable, dispatched, and sanitized single-line next_command while rejecting unsafe strings", () => {
    const safe = formatCommandError(
      new CliError("invalid_input", "Unsupported model", {
        retryable: false,
        dispatched: false,
        next_command: 'teamhub capabilities search "local image" --json',
      }),
      {},
    );
    expect(safe.details).toEqual({
      retryable: false,
      dispatched: false,
      next_command: 'teamhub capabilities search "local image" --json',
    });
    expect(renderCommandError(safe)).toContain(
      'Next: teamhub capabilities search "local image" --json',
    );

    const unsafeCandidates = [
      "rm -rf /",
      "teamhub docs list; cat /etc/passwd",
      "teamhub docs list\nrm -rf /",
      "teamhub docs list $(whoami)",
      "teamhub docs list `id`",
      "teamhub docs list | sh",
    ];
    for (const candidate of unsafeCandidates) {
      const formatted = formatCommandError(
        new CliError("invalid_input", "Bad", {
          retryable: "yes",
          dispatched: 1,
          next_command: candidate,
        }),
        {},
      );
      expect(formatted.details?.next_command, candidate).toBeUndefined();
      expect(formatted.details?.retryable, candidate).toBeUndefined();
      expect(formatted.details?.dispatched, candidate).toBeUndefined();
    }
  });
});
