import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { EXIT_CODE_PENDING_CONFIRMATION } from "./confirmation-contract.js";
import { commandSchema, findCommand } from "./domain-commands.js";
import {
  DRY_RUN_SUPPORTED_COMMANDS,
  dryRunPlanOutputSchema,
} from "./dry-run-contract.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { openAPIContract } from "./test-support/openapi-requests.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

let validateRequest: Awaited<
  ReturnType<typeof openAPIContract>
>["validateRequest"];
let validateResponse: Awaited<
  ReturnType<typeof openAPIContract>
>["validateResponse"];

beforeAll(async () => {
  ({ validateRequest, validateResponse } = await openAPIContract());
});

const SAMPLE_TIER_B_PLAN = {
  dry_run: true,
  action: "room_update",
  tier: "B",
  requires_confirmation: false,
  affected_count: 1,
  expected_state_version: "roomv1:0123456789abcdef0123456789abcdef",
  risk_flags: ["metadata_change"],
  frozen_diff: {
    resource_type: "room",
    target_id: "room_123",
    target_name: "Platform Ops",
    state_before: "active",
    state_after: "active",
    summary: 'Update Room "Platform Ops" (room_123) metadata',
    changes: [
      { field: "name", before: "Platform Ops", after: "Release Ops" },
      { field: "description", before: "", after: "Daily release checklist" },
    ],
  },
} as const;

const SAMPLE_TIER_C_PLAN = {
  dry_run: true,
  action: "room_delete",
  tier: "C",
  requires_confirmation: true,
  affected_count: 1,
  expected_state_version: "roomv1:fedcba9876543210fedcba9876543210",
  risk_flags: ["destructive", "irreversible", "confirmation_required"],
  frozen_diff: {
    resource_type: "room",
    target_id: "room_old",
    target_name: "Disposable Room",
    state_before: "active",
    state_after: "deleted",
    summary: 'Permanently delete Room "Disposable Room" (room_old)',
    changes: [
      { field: "room_id", before: "room_old", after: "deleted" },
      { field: "room_name", before: "Disposable Room", after: "" },
      { field: "action", before: "active", after: "permanent_delete" },
    ],
  },
} as const;

async function runWithMock(
  args: readonly string[],
  responder: (req: {
    request: Request;
    method: string;
    path: string;
    headers: Headers;
    body: Record<string, unknown>;
  }) => Response | Promise<Response>,
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-dry-run-"));
  roots.push(cwd);
  const env = writeCliConfig(path.join(cwd, "config"), {
    scope: { kind: "room", id: "room_ctx" },
  });
  const captured: {
    method: string;
    path: string;
    headers: Headers;
    body: Record<string, unknown>;
  }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const raw = await req.clone().text();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const entry = {
      request: req,
      method: req.method,
      path: url.pathname,
      headers: req.headers,
      body,
    };
    captured.push({
      method: entry.method,
      path: entry.path,
      headers: entry.headers,
      body: entry.body,
    });
    return await responder(entry);
  });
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
  return {
    code,
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    captured,
    fetcher,
  };
}

describe("Wave 3 unified --dry-run and --expected-version CLI contract", () => {
  it("exposes --dry-run, --expected-version, and AgentDryRunPlan schema on all 7 supported commands", async () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validatePlan = ajv.compile(dryRunPlanOutputSchema);

    expect(
      validatePlan(SAMPLE_TIER_B_PLAN),
      ajv.errorsText(validatePlan.errors),
    ).toBe(true);
    expect(
      validatePlan(SAMPLE_TIER_C_PLAN),
      ajv.errorsText(validatePlan.errors),
    ).toBe(true);
    expect(validatePlan({ ...SAMPLE_TIER_B_PLAN, dry_run: false })).toBe(false);
    expect(validatePlan({ ...SAMPLE_TIER_B_PLAN, extra: true })).toBe(false);

    for (const key of DRY_RUN_SUPPORTED_COMMANDS) {
      const def = findCommand(key.split(" "));
      expect(def, `missing command ${key}`).toBeDefined();
      const schema = await commandSchema(def!);
      const inputProps = (
        schema.input_schema as { properties?: Record<string, unknown> }
      ).properties;
      expect(inputProps, key).toHaveProperty("dry_run");
      expect(inputProps, key).toHaveProperty("expected_state_version");

      const cliOpts = (schema.cli as { options: Record<string, unknown> })
        .options;
      expect(cliOpts, key).toHaveProperty("--dry-run");
      expect(cliOpts, key).toHaveProperty("--expected-version");

      const outputSchema = schema.output_schema as { oneOf?: unknown[] };
      expect(Array.isArray(outputSchema.oneOf), key).toBe(true);
      const validateOut = ajv.compile(outputSchema);
      expect(
        validateOut(SAMPLE_TIER_B_PLAN),
        `${key}: ${ajv.errorsText(validateOut.errors)}`,
      ).toBe(true);
    }
  });

  it("sends dry_run: true without synthetic operation_id and renders JSON and readable text for Tier B and Tier C (exit 0)", async () => {
    const cases: readonly {
      readonly args: readonly string[];
      readonly endpoint: string;
      readonly plan: Record<string, unknown>;
    }[] = [
      {
        args: [
          "room",
          "update",
          "room_123",
          "--name",
          "Release Ops",
          "--dry-run",
        ],
        endpoint: "/api/agent/v1/rooms/update",
        plan: SAMPLE_TIER_B_PLAN,
      },
      {
        args: ["room", "archive", "room_123", "--dry-run"],
        endpoint: "/api/agent/v1/rooms/archive",
        plan: {
          ...SAMPLE_TIER_B_PLAN,
          action: "room_archive_update",
          risk_flags: ["archive_state_change"],
        },
      },
      {
        args: ["room", "unarchive", "room_123", "--dry-run"],
        endpoint: "/api/agent/v1/rooms/archive",
        plan: {
          ...SAMPLE_TIER_B_PLAN,
          action: "room_archive_update",
          affected_count: 0,
          risk_flags: [],
        },
      },
      {
        args: ["room", "delete", "room_old", "--dry-run"],
        endpoint: "/api/agent/v1/rooms/delete",
        plan: SAMPLE_TIER_C_PLAN,
      },
      {
        args: [
          "wiki",
          "annotations",
          "update",
          "wanno_1",
          "--content",
          "Updated rule",
          "--dry-run",
        ],
        endpoint: "/api/agent/v1/wiki/annotations/update",
        plan: {
          ...SAMPLE_TIER_B_PLAN,
          action: "wiki_annotations_update",
          expected_state_version: "wannov1:0123456789abcdef0123456789abcdef",
          frozen_diff: {
            resource_type: "wiki_annotation",
            target_id: "wanno_1",
            target_name: "projects/lingerx",
            state_before: "pinned_fact",
            state_after: "pinned_fact",
            summary: "Update pinned_fact annotation wanno_1",
            changes: [{ field: "content", before: "Old", after: "Updated" }],
          },
        },
      },
      {
        args: ["wiki", "annotations", "delete", "wanno_1", "--dry-run"],
        endpoint: "/api/agent/v1/wiki/annotations/delete",
        plan: {
          ...SAMPLE_TIER_C_PLAN,
          action: "wiki_annotations_delete",
          expected_state_version: "wannov1:fedcba9876543210fedcba9876543210",
          frozen_diff: {
            resource_type: "wiki_annotation",
            target_id: "wanno_1",
            target_name: "projects/lingerx",
            state_before: "pinned_fact",
            state_after: "deleted",
            summary: "Delete pinned_fact annotation wanno_1",
            changes: [
              { field: "annotation_id", before: "wanno_1", after: "deleted" },
            ],
          },
        },
      },
      {
        args: ["widgets", "delete", "pwid_1", "--dry-run"],
        endpoint: "/api/agent/v1/widgets/delete",
        plan: {
          ...SAMPLE_TIER_C_PLAN,
          action: "widgets_delete",
          expected_state_version: "pwidv1:fedcba9876543210fedcba9876543210",
          frozen_diff: {
            resource_type: "pinned_widget",
            target_id: "pwid_1",
            target_name: "Sprint Burndown",
            state_before: "desktop_pinned",
            state_after: "deleted",
            summary: 'Delete pinned live card "Sprint Burndown" (pwid_1)',
            changes: [
              { field: "widget_id", before: "pwid_1", after: "deleted" },
            ],
          },
        },
      },
    ];

    for (const tc of cases) {
      // JSON mode + OpenAPI request/response contract check.
      const jsonRes = await runWithMock([...tc.args, "--json"], async (req) => {
        expect(req.path).toBe(tc.endpoint);
        expect(req.body.dry_run).toBe(true);
        expect(req.body.operation_id).toBeUndefined();
        expect(req.headers.get("x-teamhub-operation-id")).toBeNull();
        await validateRequest(req.request.clone());
        const response = Response.json(tc.plan);
        await validateResponse(req.request.clone(), response.clone());
        return response;
      });
      expect(jsonRes.code, tc.args.join(" ")).toBe(0);
      expect(jsonRes.stderr).toBe("");
      expect(JSON.parse(jsonRes.stdout)).toEqual(tc.plan);

      // Readable text mode.
      const textRes = await runWithMock(tc.args, () => Response.json(tc.plan));
      expect(textRes.code, tc.args.join(" ")).toBe(0);
      expect(textRes.stderr).toBe("");
      expect(textRes.stdout).toContain("dry_run=true");
      expect(textRes.stdout).toContain(`tier=${String(tc.plan.tier)}`);
      expect(textRes.stdout).toContain(
        `affected_count=${String(tc.plan.affected_count)}`,
      );
      expect(textRes.stdout).toContain(
        `requires_confirmation=${String(tc.plan.requires_confirmation)}`,
      );
      expect(textRes.stdout).toContain(String(tc.plan.expected_state_version));
      expect(textRes.stdout).toContain("Risk flags:");
      expect(textRes.stdout).toContain(
        `--expected-version ${String(tc.plan.expected_state_version)}`,
      );
    }
  });

  it("forwards --expected-version on apply (Tier B exit 0, Tier C exit 6) and rejects malformed/leading-hyphen tokens before HTTP", async () => {
    // Tier B apply with --expected-version.
    const tierBApply = await runWithMock(
      [
        "room",
        "update",
        "room_123",
        "--name",
        "Release Ops",
        "--expected-version",
        "roomv1:0123456789abcdef0123456789abcdef",
        "--json",
      ],
      async (req) => {
        expect(req.body.expected_state_version).toBe(
          "roomv1:0123456789abcdef0123456789abcdef",
        );
        expect(req.body.dry_run).toBeUndefined();
        await validateRequest(req.request.clone());
        const response = Response.json({
          id: "room_123",
          tenant_id: "tenant_1",
          name: "Release Ops",
          kind: "room",
          archived: false,
          created_at: "2026-12-10T08:00:00Z",
          updated_at: "2026-12-14T10:05:00Z",
        });
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(tierBApply.code, tierBApply.stderr).toBe(0);

    // Tier C apply with --expected-version still exits with code 6 on pending_confirmation.
    const tierCApply = await runWithMock(
      [
        "widgets",
        "delete",
        "pwid_1",
        "--expected-version",
        "pwidv1:fedcba9876543210fedcba9876543210",
        "--json",
      ],
      async (req) => {
        expect(req.body.expected_state_version).toBe(
          "pwidv1:fedcba9876543210fedcba9876543210",
        );
        await validateRequest(req.request.clone());
        const response = Response.json({
          status: "pending_confirmation",
          approval_request_id: "dec_wid_1",
          room_id: "room_ctx",
          message_id: "msg_wid_1",
          expires_at: "2026-12-14T10:15:00Z",
          action_code: "widgets.delete",
          action_summary: "Delete pinned live card",
        });
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(tierCApply.code, tierCApply.stderr).toBe(
      EXIT_CODE_PENDING_CONFIRMATION,
    );

    // Leading-hyphen and empty values must be rejected with exit code 2 and ZERO HTTP calls.
    const badInvocations: readonly (readonly string[])[] = [
      [
        "room",
        "update",
        "room_123",
        "--name",
        "X",
        "--expected-version",
        "--json",
      ],
      [
        "room",
        "update",
        "room_123",
        "--name",
        "X",
        "--expected-version",
        "-v",
        "--json",
      ],
      ["room", "update", "room_123", "--name", "X", "--expected-version"],
      [
        "room",
        "update",
        "room_123",
        "--name",
        "X",
        "--expected-version=--json",
        "--json",
      ],
      [
        "room",
        "update",
        "room_123",
        "--name",
        "X",
        "--expected-version=",
        "--json",
      ],
      [
        "room",
        "delete",
        "room_123",
        "--expected-version",
        "bad token",
        "--json",
      ],
      [
        "wiki",
        "annotations",
        "delete",
        "wanno_1",
        "--expected-version",
        "--json",
      ],
      [
        "widgets",
        "delete",
        "pwid_1",
        "--expected-version",
        "--dry-run",
        "--json",
      ],
    ];
    for (const badArgs of badInvocations) {
      const res = await runWithMock(badArgs, () => {
        throw new Error("should not call fetch");
      });
      expect(res.code, badArgs.join(" ")).toBe(2);
      expect(res.fetcher).not.toHaveBeenCalled();
      if (badArgs.includes("--json")) {
        const err = JSON.parse(res.stderr) as {
          error: { next_action: string; retryable: boolean };
        };
        expect(err.error.next_action, badArgs.join(" ")).toBe("fix_arguments");
        expect(err.error.retryable, badArgs.join(" ")).toBe(false);
      }
    }
  });

  it("maps HTTP 409 version_conflict (and uppercase VERSION_CONFLICT) to structured retryable recovery with --dry-run refresh hint", async () => {
    for (const wireCode of ["version_conflict", "VERSION_CONFLICT"]) {
      const jsonRes = await runWithMock(
        [
          "room",
          "delete",
          "room_old",
          "--expected-version",
          "roomv1:stale",
          "--json",
        ],
        () =>
          Response.json(
            {
              error: {
                code: wireCode,
                message: "internal secret prose /Users/alice/leak",
                request_id: "req_conflict_1",
              },
            },
            { status: 409 },
          ),
      );
      expect(jsonRes.code).toBe(3);
      const parsed = JSON.parse(jsonRes.stderr) as {
        error: {
          code: string;
          message: string;
          next_action: string;
          suggested_command?: string;
          retryable: boolean;
        };
      };
      expect(parsed.error.code).toBe("version_conflict");
      expect(parsed.error.next_action).toBe("retry_with_operation_id");
      expect(parsed.error.retryable).toBe(true);
      expect(parsed.error.suggested_command).toBe(
        "teamhub room delete --dry-run --json",
      );
      expect(parsed.error.message).not.toContain("/Users/alice");

      const textRes = await runWithMock(
        [
          "wiki",
          "annotations",
          "update",
          "wanno_1",
          "--content",
          "Fresh",
          "--expected-version",
          "wannov1:stale",
        ],
        () =>
          Response.json(
            {
              error: {
                code: wireCode,
                message: "State drifted",
                request_id: "req_conflict_2",
              },
            },
            { status: 409 },
          ),
      );
      expect(textRes.code).toBe(3);
      expect(textRes.stderr).toContain("teamhub: version_conflict:");
      expect(textRes.stderr).toContain(
        "Next: teamhub wiki annotations update --dry-run --json",
      );
    }
  });

  it("composes --dry-run cleanly with Wave 2 --fields, --compact, and --max-tokens output budget flags", async () => {
    const fieldsRes = await runWithMock(
      [
        "room",
        "delete",
        "room_old",
        "--dry-run",
        "--fields",
        "dry_run,tier,expected_state_version,requires_confirmation,frozen_diff.target_id",
      ],
      () => Response.json(SAMPLE_TIER_C_PLAN),
    );
    expect(fieldsRes.code, fieldsRes.stderr).toBe(0);
    expect(JSON.parse(fieldsRes.stdout)).toEqual({
      dry_run: true,
      tier: "C",
      expected_state_version: SAMPLE_TIER_C_PLAN.expected_state_version,
      requires_confirmation: true,
      frozen_diff: {
        target_id: "room_old",
      },
    });

    const compactRes = await runWithMock(
      [
        "room",
        "update",
        "room_123",
        "--name",
        "Release Ops",
        "--dry-run",
        "--compact",
      ],
      () => Response.json(SAMPLE_TIER_B_PLAN),
    );
    expect(compactRes.code, compactRes.stderr).toBe(0);
    expect(compactRes.stdout.trim().includes("\n")).toBe(false);
    const compactBody = JSON.parse(compactRes.stdout) as Record<
      string,
      unknown
    >;
    expect(compactBody.dry_run).toBe(true);
    expect(compactBody.requires_confirmation).toBe(false);
    expect(compactBody.expected_state_version).toBe(
      SAMPLE_TIER_B_PLAN.expected_state_version,
    );

    const budgetRes = await runWithMock(
      ["room", "delete", "room_old", "--dry-run", "--max-tokens", "64"],
      () =>
        Response.json({
          ...SAMPLE_TIER_C_PLAN,
          frozen_diff: {
            ...SAMPLE_TIER_C_PLAN.frozen_diff,
            summary: "A".repeat(300),
            changes: Array.from({ length: 12 }, (_, idx) => ({
              field: `field_${idx}`,
              before: "B".repeat(120),
              after: "C".repeat(120),
            })),
          },
        }),
    );
    expect(budgetRes.code, budgetRes.stderr).toBe(0);
    const budgeted = JSON.parse(budgetRes.stdout) as {
      _budget?: { truncated: boolean; max_tokens: number };
    };
    expect(budgeted._budget?.truncated).toBe(true);
    expect(budgeted._budget?.max_tokens).toBe(64);
    expect(
      Math.ceil(Buffer.byteLength(budgetRes.stdout.trim(), "utf8") / 4),
    ).toBeLessThanOrEqual(64);
  });
});
