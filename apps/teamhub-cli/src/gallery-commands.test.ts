import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { formatCommandError } from "./command-errors.js";
import {
  EXIT_CODE_PENDING_CONFIRMATION,
  pendingConfirmationOutputSchema,
} from "./confirmation-contract.js";
import { commandSchema, findCommand } from "./domain-commands.js";
import { dryRunPlanOutputSchema } from "./dry-run-contract.js";
import { CliError } from "./errors.js";
import { JSONRPC_ERROR, McpProtocolError } from "./mcp/protocol.js";
import { dispatchMcpToolCall } from "./mcp/tools.js";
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

const SAMPLE_LIST_RESPONSE = {
  items: [
    {
      document_version_id: "doc_ver_01",
      document_id: "doc_01",
      message_id: "msg_01",
      room_id: "room_design",
      room_name: "Design Studio",
      filename: "poster.png",
      media_type: "image/png",
      size_bytes: 128000,
      sha256: "a".repeat(64),
      image_width: 1024,
      image_height: 768,
      origin: "generated",
      author: {
        id: "actor_agent_1",
        kind: "agent",
        display_name: "Linger",
      },
      created_at: "2026-12-28T08:00:00Z",
    },
  ],
  total_count: 1,
  hidden_count: 2,
  rooms: [
    {
      id: "room_design",
      name: "Design Studio",
      image_count: 1,
    },
  ],
  has_more: false,
} as const;

const SAMPLE_CLEAR_RECEIPT = {
  status: "pending_confirmation",
  approval_request_id: "dec_gal_clear_1",
  room_id: "room_ctx",
  message_id: "msg_gal_clear_1",
  expires_at: "2026-12-28T09:10:00Z",
  action_code: "gallery.clear",
  action_summary:
    "Soft-hide 1 visible Library Gallery image (origin=generated); reversible via restore-all",
} as const;

const SAMPLE_CLEAR_DRY_RUN_PLAN = {
  dry_run: true,
  action: "gallery_clear",
  tier: "C",
  requires_confirmation: true,
  affected_count: 1,
  expected_state_version: "galv1:0123456789abcdef0123456789abcdef",
  risk_flags: ["confirmation_required"],
  frozen_diff: {
    resource_type: "library_gallery",
    target_id: "tenant_1",
    target_name: "Library Gallery",
    state_before: "visible",
    state_after: "hidden",
    summary:
      "Soft-hide 1 visible Library Gallery image (origin=generated); reversible via restore-all",
    changes: [
      { field: "origin", before: "generated", after: "generated" },
      { field: "room_id", before: "all", after: "all" },
      { field: "visible_count", before: "1", after: "0" },
    ],
  },
} as const;

async function runGallery(
  args: readonly string[],
  responder: (req: {
    request: Request;
    method: string;
    path: string;
    url: URL;
    headers: Headers;
    body: Record<string, unknown>;
  }) => Response | Promise<Response>,
  scope: { kind: "room" | "task"; id: string } = {
    kind: "room",
    id: "room_ctx",
  },
) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-gallery-cli-"));
  roots.push(cwd);
  const env = writeCliConfig(path.join(cwd, "config"), { scope });
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const raw = await req.clone().text();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    return await responder({
      request: req,
      method: req.method,
      path: url.pathname,
      url,
      headers: req.headers,
      body,
    });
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
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), fetcher };
}

describe("Library Image Gallery CLI commands", () => {
  it("lists gallery images with filters, validates OpenAPI, and supports Wave 2 --fields/--compact/--max-tokens", async () => {
    const res = await runGallery(
      [
        "gallery",
        "list",
        "--origin",
        "generated",
        "--room-id",
        "room_design",
        "--query",
        "poster",
        "--hidden-only",
        "--limit",
        "20",
        "--cursor",
        "cur_page_1",
        "--json",
      ],
      async (req) => {
        expect(req.method).toBe("GET");
        expect(req.path).toBe("/api/agent/v1/library/gallery");
        expect(req.url.searchParams.get("origin")).toBe("generated");
        expect(req.url.searchParams.get("room_id")).toBe("room_design");
        expect(req.url.searchParams.get("q")).toBe("poster");
        expect(req.url.searchParams.get("hidden_only")).toBe("true");
        expect(req.url.searchParams.get("limit")).toBe("20");
        expect(req.url.searchParams.get("cursor")).toBe("cur_page_1");
        await validateRequest(req.request.clone());
        const response = Response.json(SAMPLE_LIST_RESPONSE);
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toBe("");
    expect(JSON.parse(res.stdout)).toEqual(SAMPLE_LIST_RESPONSE);

    const fieldsRes = await runGallery(
      ["gallery", "list", "--fields", "total_count,hidden_count,has_more"],
      () => Response.json(SAMPLE_LIST_RESPONSE),
    );
    expect(fieldsRes.code, fieldsRes.stderr).toBe(0);
    expect(JSON.parse(fieldsRes.stdout)).toEqual({
      total_count: 1,
      hidden_count: 2,
      has_more: false,
    });

    const textRes = await runGallery(["gallery", "list"], () =>
      Response.json(SAMPLE_LIST_RESPONSE),
    );
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain("Library Gallery: total=1  hidden=2");
    expect(textRes.stdout).toContain("doc_ver_01");
    expect(textRes.stdout).toContain("poster.png");
  });

  it("executes Tier B hide, restore, and restore-all with operation_id and --dry-run plans", async () => {
    const hideRes = await runGallery(
      [
        "gallery",
        "hide",
        "doc_ver_01",
        "--operation-id",
        "op_hide_1",
        "--json",
      ],
      async (req) => {
        expect(req.path).toBe("/api/agent/v1/library/gallery/hide");
        expect(req.body).toEqual({
          document_version_id: "doc_ver_01",
          operation_id: "op_hide_1",
        });
        expect(req.headers.get("x-teamhub-operation-id")).toBe("op_hide_1");
        await validateRequest(req.request.clone());
        const response = Response.json({
          document_version_id: "doc_ver_01",
          hidden: true,
        });
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(hideRes.code, hideRes.stderr).toBe(0);
    expect(JSON.parse(hideRes.stdout)).toEqual({
      document_version_id: "doc_ver_01",
      hidden: true,
    });

    const restoreRes = await runGallery(
      [
        "gallery",
        "restore",
        "doc_ver_01",
        "--operation-id",
        "op_restore_1",
        "--json",
      ],
      async (req) => {
        expect(req.path).toBe("/api/agent/v1/library/gallery/restore");
        expect(req.body).toEqual({
          document_version_id: "doc_ver_01",
          operation_id: "op_restore_1",
        });
        await validateRequest(req.request.clone());
        const response = Response.json({
          document_version_id: "doc_ver_01",
          restored: true,
        });
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(restoreRes.code, restoreRes.stderr).toBe(0);
    expect(JSON.parse(restoreRes.stdout)).toEqual({
      document_version_id: "doc_ver_01",
      restored: true,
    });

    const restoreAllRes = await runGallery(
      ["gallery", "restore-all", "--operation-id", "op_ra_1", "--json"],
      async (req) => {
        expect(req.path).toBe("/api/agent/v1/library/gallery/restore-all");
        expect(req.body).toEqual({ operation_id: "op_ra_1" });
        await validateRequest(req.request.clone());
        const response = Response.json({ restored_count: 3 });
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(restoreAllRes.code, restoreAllRes.stderr).toBe(0);
    expect(JSON.parse(restoreAllRes.stdout)).toEqual({ restored_count: 3 });

    // Tier B dry-run sends dry_run: true without synthetic operation_id.
    const hideDryRes = await runGallery(
      ["gallery", "hide", "doc_ver_01", "--dry-run", "--json"],
      async (req) => {
        expect(req.body).toEqual({
          document_version_id: "doc_ver_01",
          dry_run: true,
        });
        expect(req.headers.get("x-teamhub-operation-id")).toBeNull();
        await validateRequest(req.request.clone());
        const plan = {
          dry_run: true,
          action: "gallery_hide",
          tier: "B",
          requires_confirmation: false,
          affected_count: 1,
          expected_state_version: "galitemv1:0123456789abcdef0123456789abcdef",
          risk_flags: ["metadata_change"],
          frozen_diff: {
            resource_type: "library_gallery_item",
            target_id: "doc_ver_01",
            target_name: "poster.png",
            state_before: "visible",
            state_after: "hidden",
            summary: "Soft-hide Library Gallery image doc_ver_01 (poster.png)",
            changes: [
              { field: "visibility", before: "visible", after: "hidden" },
            ],
          },
        };
        const response = Response.json(plan);
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(hideDryRes.code, hideDryRes.stderr).toBe(0);
    expect(JSON.parse(hideDryRes.stdout).dry_run).toBe(true);
  });

  it("handles Tier C gallery clear: --dry-run exits 0, apply exits 6 with 7-field stdout receipt and empty stderr", async () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validateReceipt = ajv.compile(pendingConfirmationOutputSchema);
    const validatePlan = ajv.compile(dryRunPlanOutputSchema);

    const dryRes = await runGallery(
      ["gallery", "clear", "--origin", "generated", "--dry-run", "--json"],
      async (req) => {
        expect(req.path).toBe("/api/agent/v1/library/gallery/clear");
        expect(req.body).toEqual({ origin: "generated", dry_run: true });
        expect(req.headers.get("x-teamhub-operation-id")).toBeNull();
        await validateRequest(req.request.clone());
        const response = Response.json(SAMPLE_CLEAR_DRY_RUN_PLAN);
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(dryRes.code, dryRes.stderr).toBe(0);
    expect(dryRes.stderr).toBe("");
    const parsedPlan = JSON.parse(dryRes.stdout) as Record<string, unknown>;
    expect(validatePlan(parsedPlan), ajv.errorsText(validatePlan.errors)).toBe(
      true,
    );

    const applyRes = await runGallery(
      [
        "gallery",
        "clear",
        "--origin",
        "generated",
        "--rationale",
        "Clean old drafts",
        "--operation-id",
        "op_clear_1",
        "--expected-version",
        "galv1:0123456789abcdef0123456789abcdef",
        "--json",
      ],
      async (req) => {
        expect(req.path).toBe("/api/agent/v1/library/gallery/clear");
        expect(req.body).toEqual({
          origin: "generated",
          rationale: "Clean old drafts",
          operation_id: "op_clear_1",
          expected_state_version: "galv1:0123456789abcdef0123456789abcdef",
        });
        await validateRequest(req.request.clone());
        const response = Response.json(SAMPLE_CLEAR_RECEIPT);
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(applyRes.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(applyRes.stderr).toBe("");
    const parsedReceipt = JSON.parse(applyRes.stdout) as Record<
      string,
      unknown
    >;
    expect(
      validateReceipt(parsedReceipt),
      ajv.errorsText(validateReceipt.errors),
    ).toBe(true);
    expect(Object.keys(parsedReceipt).sort()).toEqual([
      "action_code",
      "action_summary",
      "approval_request_id",
      "expires_at",
      "message_id",
      "room_id",
      "status",
    ]);
  });

  it("blocks all 5 gallery commands in Task Context with zero HTTP calls and validates inputs strictly", async () => {
    const taskCommands: readonly (readonly string[])[] = [
      ["gallery", "list", "--json"],
      ["gallery", "hide", "doc_ver_01", "--json"],
      ["gallery", "restore", "doc_ver_01", "--json"],
      ["gallery", "restore-all", "--json"],
      ["gallery", "clear", "--json"],
    ];
    for (const args of taskCommands) {
      const res = await runGallery(
        args,
        () => {
          throw new Error("Task context must fail before HTTP");
        },
        { kind: "task", id: "task_1" },
      );
      expect(res.code, args.join(" ")).toBe(4);
      expect(res.fetcher).not.toHaveBeenCalled();
    }

    const badInvocations: readonly (readonly string[])[] = [
      ["gallery", "list", "--origin", "invalid"],
      ["gallery", "list", "--origin", "--hidden-only"],
      ["gallery", "list", "--limit", "0"],
      ["gallery", "list", "--limit", "101"],
      ["gallery", "list", "--room-id", "bad id"],
      ["gallery", "list", "--room-id", "--hidden-only"],
      ["gallery", "list", "--query", "--hidden-only"],
      ["gallery", "list", "--query", "-draft"],
      ["gallery", "list", "--cursor", "--hidden-only"],
      ["gallery", "hide"],
      ["gallery", "hide", "../evil"],
      ["gallery", "restore", "bad version"],
      ["gallery", "restore-all", "extra_pos"],
      ["gallery", "clear", "--origin", "bogus"],
      ["gallery", "clear", "--origin", "--dry-run"],
      ["gallery", "clear", "--rationale", "r".repeat(241)],
      ["gallery", "clear", "--rationale", "--dry-run"],
      ["gallery", "clear", "--rationale", "--expected-version=stale"],
      ["gallery", "clear", "--rationale=--dry-run"],
      ["gallery", "clear", "--operation-id", "--dry-run"],
    ];
    for (const args of badInvocations) {
      const res = await runGallery(args, () => {
        throw new Error("Invalid input must fail before HTTP");
      });
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.fetcher).not.toHaveBeenCalled();
    }
  });

  it("exposes strictly English --schema offline and enforces MCP --read-only isolation for gallery", async () => {
    for (const cmd of [
      ["gallery", "list"],
      ["gallery", "hide"],
      ["gallery", "restore"],
      ["gallery", "restore-all"],
      ["gallery", "clear"],
    ]) {
      const def = findCommand(cmd);
      expect(def, cmd.join(" ")).toBeDefined();
      const schema = await commandSchema(def!);
      expect(/\p{Script=Han}/u.test(JSON.stringify(schema))).toBe(false);
    }

    const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-gallery-mcp-"));
    roots.push(cwd);
    const env = writeCliConfig(path.join(cwd, "config"), {
      scope: { kind: "room", id: "room_ctx" },
    });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json(SAMPLE_LIST_RESPONSE),
    );

    const readOnlyRuntime = {
      cwd,
      env,
      fetch: fetchMock,
      readOnly: true,
    };

    // MCP discover_capabilities in --read-only finds gallery list (Tier A) and excludes writes.
    const discoverRes = await dispatchMcpToolCall(
      "discover_capabilities",
      { query: "\u56fe\u5e93", domain: "gallery" },
      readOnlyRuntime,
    );
    expect(discoverRes.isError).toBeUndefined();
    const discoverBody = JSON.parse(discoverRes.content[0].text) as {
      hits: Array<{ command: string }>;
    };
    expect(discoverBody.hits.map((h) => h.command)).toEqual(["gallery list"]);

    // MCP invoke_capability in --read-only allows gallery list and blocks all 4 writes.
    const listMcp = await dispatchMcpToolCall(
      "invoke_capability",
      { command: "gallery list", args: { origin: "generated" } },
      readOnlyRuntime,
    );
    expect(listMcp.isError).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    for (const writeCmd of [
      { command: "gallery hide", args: { document_version_id: "doc_ver_01" } },
      {
        command: "gallery restore",
        args: { document_version_id: "doc_ver_01" },
      },
      { command: "gallery restore-all", args: {} },
      { command: "gallery clear", args: { origin: "generated" } },
    ]) {
      const blocked = await dispatchMcpToolCall(
        "invoke_capability",
        writeCmd,
        readOnlyRuntime,
      );
      expect(blocked.isError, writeCmd.command).toBe(true);
      expect(blocked.action_receipt?.outcome, writeCmd.command).toBe("denied");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("round-trips 200-char CJK query pagination without hitting cursor length limits", async () => {
    const cjkQuery = "\u56fe".repeat(200);
    const compactCursor = Buffer.from(
      JSON.stringify({
        kind: "gallery",
        principal_hash: "a".repeat(64),
        filter: "gf2:" + "b".repeat(32),
        updated: "2026-12-28T08:00:00Z",
        id: "doc_ver_01",
      }),
    ).toString("base64url");
    expect(Buffer.byteLength(compactCursor, "utf8")).toBeLessThanOrEqual(1024);

    const page1 = await runGallery(
      ["gallery", "list", "--query", cjkQuery, "--limit", "1", "--json"],
      async (req) => {
        expect(req.url.searchParams.get("q")).toBe(cjkQuery);
        await validateRequest(req.request.clone());
        const response = Response.json({
          ...SAMPLE_LIST_RESPONSE,
          has_more: true,
          next_cursor: compactCursor,
        });
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(page1.code, page1.stderr).toBe(0);
    const parsedPage1 = JSON.parse(page1.stdout) as {
      has_more: boolean;
      next_cursor: string;
    };
    expect(parsedPage1.has_more).toBe(true);
    expect(parsedPage1.next_cursor).toBe(compactCursor);

    const page2 = await runGallery(
      [
        "gallery",
        "list",
        "--query",
        cjkQuery,
        "--limit",
        "1",
        "--cursor",
        parsedPage1.next_cursor,
        "--json",
      ],
      async (req) => {
        expect(req.url.searchParams.get("q")).toBe(cjkQuery);
        expect(req.url.searchParams.get("cursor")).toBe(compactCursor);
        await validateRequest(req.request.clone());
        const response = Response.json(SAMPLE_LIST_RESPONSE);
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(page2.code, page2.stderr).toBe(0);
  });

  it("round-trips MCP describe_capability input_schema keys directly into invoke_capability for all 5 gallery commands", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-gallery-mcp-rt-"));
    roots.push(cwd);
    const env = writeCliConfig(path.join(cwd, "config"), {
      scope: { kind: "room", id: "room_ctx" },
    });

    const recorded: Array<{
      method: string;
      path: string;
      search: string;
      body: Record<string, unknown>;
    }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const req =
        input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const raw = await req.clone().text();
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      recorded.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
        body,
      });
      if (url.pathname === "/api/agent/v1/library/gallery") {
        return Response.json(SAMPLE_LIST_RESPONSE);
      }
      if (url.pathname === "/api/agent/v1/library/gallery/hide") {
        return Response.json({
          document_version_id: "doc_ver_01",
          hidden: true,
        });
      }
      if (url.pathname === "/api/agent/v1/library/gallery/restore") {
        return Response.json({
          document_version_id: "doc_ver_01",
          restored: true,
        });
      }
      if (url.pathname === "/api/agent/v1/library/gallery/restore-all") {
        return Response.json({ restored_count: 2 });
      }
      if (url.pathname === "/api/agent/v1/library/gallery/clear") {
        return Response.json(
          body.dry_run === true
            ? SAMPLE_CLEAR_DRY_RUN_PLAN
            : SAMPLE_CLEAR_RECEIPT,
        );
      }
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    });

    const runtime = { cwd, env, fetch: fetchMock, readOnly: false };

    const cases: ReadonlyArray<{
      readonly command: string;
      readonly args: Record<string, unknown>;
    }> = [
      {
        command: "gallery list",
        args: {
          origin: "generated",
          room_id: "room_design",
          query: "poster",
          hidden_only: true,
          limit: 10,
          cursor: "cur_1",
        },
      },
      {
        command: "gallery hide",
        args: {
          document_version_id: "doc_ver_01",
          expected_state_version: "galitemv1:11111111111111111111111111111111",
        },
      },
      {
        command: "gallery restore",
        args: {
          document_version_id: "doc_ver_01",
          expected_state_version: "galitemv1:22222222222222222222222222222222",
        },
      },
      {
        command: "gallery restore-all",
        args: {
          expected_state_version: "galrav1:33333333333333333333333333333333",
        },
      },
      {
        command: "gallery clear",
        args: {
          origin: "generated",
          room_id: "room_design",
          rationale: "Tidy old drafts",
          expected_state_version: "galv1:44444444444444444444444444444444",
          dry_run: true,
        },
      },
    ];

    for (const tc of cases) {
      const desc = await dispatchMcpToolCall(
        "describe_capability",
        { command: tc.command },
        runtime,
      );
      expect(desc.isError, tc.command).toBeUndefined();
      const described = JSON.parse(desc.content[0].text) as {
        input_schema: { properties: Record<string, unknown> };
      };
      // Every key passed in tc.args MUST be advertised by describe_capability!
      for (const key of Object.keys(tc.args)) {
        expect(
          described.input_schema.properties,
          `${tc.command} missing ${key} in describe_capability`,
        ).toHaveProperty(key);
      }

      const invoked = await dispatchMcpToolCall(
        "invoke_capability",
        { command: tc.command, args: tc.args },
        runtime,
      );
      expect(
        invoked.isError,
        `${tc.command}: ${invoked.content[0]?.text}`,
      ).toBeUndefined();
    }

    expect(recorded).toHaveLength(5);
    expect(recorded[0]!.search).toContain("q=poster");
    expect(recorded[1]!.body.expected_state_version).toBe(
      "galitemv1:11111111111111111111111111111111",
    );
    expect(recorded[2]!.body.expected_state_version).toBe(
      "galitemv1:22222222222222222222222222222222",
    );
    expect(recorded[3]!.body.expected_state_version).toBe(
      "galrav1:33333333333333333333333333333333",
    );
    expect(recorded[4]!.body).toMatchObject({
      origin: "generated",
      room_id: "room_design",
      rationale: "Tidy old drafts",
      expected_state_version: "galv1:44444444444444444444444444444444",
      dry_run: true,
    });
  });

  it("preserves target args and scope flags in 409 version_conflict suggested_command (and omits incomplete commands)", async () => {
    const conflictResponse = () =>
      Response.json(
        {
          error: {
            code: "version_conflict",
            message: "Library Gallery state changed",
            request_id: "req_gal_409",
          },
        },
        { status: 409 },
      );

    const hideConflict = await runGallery(
      [
        "gallery",
        "hide",
        "doc_ver_01",
        "--expected-version",
        "galitemv1:stale",
        "--json",
      ],
      conflictResponse,
    );
    expect(hideConflict.code).toBe(3);
    expect(JSON.parse(hideConflict.stderr).error.suggested_command).toBe(
      "teamhub gallery hide doc_ver_01 --dry-run --json",
    );

    const restoreConflict = await runGallery(
      [
        "gallery",
        "restore",
        "doc_ver_01",
        "--expected-version",
        "galitemv1:stale",
        "--json",
      ],
      conflictResponse,
    );
    expect(restoreConflict.code).toBe(3);
    expect(JSON.parse(restoreConflict.stderr).error.suggested_command).toBe(
      "teamhub gallery restore doc_ver_01 --dry-run --json",
    );

    const restoreAllConflict = await runGallery(
      [
        "gallery",
        "restore-all",
        "--expected-version",
        "galrav1:stale",
        "--json",
      ],
      conflictResponse,
    );
    expect(restoreAllConflict.code).toBe(3);
    expect(JSON.parse(restoreAllConflict.stderr).error.suggested_command).toBe(
      "teamhub gallery restore-all --dry-run --json",
    );

    const clearScopedConflict = await runGallery(
      [
        "gallery",
        "clear",
        "--origin",
        "generated",
        "--room-id",
        "room_design",
        "--expected-version",
        "galv1:stale",
        "--json",
      ],
      conflictResponse,
    );
    expect(clearScopedConflict.code).toBe(3);
    expect(JSON.parse(clearScopedConflict.stderr).error.suggested_command).toBe(
      "teamhub gallery clear --origin generated --room-id room_design --dry-run --json",
    );

    // Without validated input context, incomplete target/scope commands are omitted.
    const rawErr = new CliError("version_conflict", "conflict", {
      http_status: 409,
    });
    expect(
      formatCommandError(rawErr, { command: "gallery hide" }).suggested_command,
    ).toBeUndefined();
    expect(
      formatCommandError(rawErr, { command: "gallery restore" })
        .suggested_command,
    ).toBeUndefined();
    expect(
      formatCommandError(rawErr, { command: "gallery clear" })
        .suggested_command,
    ).toBeUndefined();
    expect(
      formatCommandError(rawErr, { command: "gallery restore-all" })
        .suggested_command,
    ).toBe("teamhub gallery restore-all --dry-run --json");
  });

  it("rejects duplicate positional-slot aliases in MCP invoke_capability without dispatching HTTP", async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-gallery-mcp-dup-"));
    roots.push(cwd);
    const env = writeCliConfig(path.join(cwd, "config"), {
      scope: { kind: "room", id: "room_ctx" },
    });

    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new Error("HTTP must not be called on invalid positional aliases");
    });
    const runtime = { cwd, env, fetch: fetchMock, readOnly: false };

    const duplicateCases: ReadonlyArray<{
      readonly label: string;
      readonly command: string;
      readonly args: Record<string, unknown>;
    }> = [
      {
        label: "hide snake_case + camelCase",
        command: "gallery hide",
        args: {
          document_version_id: "doc_ver_A",
          documentVersionId: "doc_ver_B",
        },
      },
      {
        label: "restore snake_case + camelCase",
        command: "gallery restore",
        args: {
          document_version_id: "doc_ver_A",
          documentVersionId: "doc_ver_B",
        },
      },
      {
        label: "hide snake_case + kebab-case",
        command: "gallery hide",
        args: {
          document_version_id: "doc_ver_A",
          "document-version-id": "doc_ver_B",
        },
      },
      {
        label: "hide _positionals + named positional",
        command: "gallery hide",
        args: {
          _positionals: ["doc_ver_A"],
          document_version_id: "doc_ver_B",
        },
      },
      {
        label: "hide empty _positionals + named positional",
        command: "gallery hide",
        args: {
          _positionals: [],
          document_version_id: "doc_ver_A",
        },
      },
      {
        label: "hide named positional + empty _positionals",
        command: "gallery hide",
        args: {
          document_version_id: "doc_ver_A",
          _positionals: [],
        },
      },
      {
        label: "hide empty positionals + named positional",
        command: "gallery hide",
        args: {
          positionals: [],
          document_version_id: "doc_ver_A",
        },
      },
      {
        label: "restore named positional + empty positionals",
        command: "gallery restore",
        args: {
          document_version_id: "doc_ver_A",
          positionals: [],
        },
      },
      {
        label: "restore _positionals + positionals",
        command: "gallery restore",
        args: {
          _positionals: ["doc_ver_A"],
          positionals: ["doc_ver_B"],
        },
      },
    ];

    for (const tc of duplicateCases) {
      let caught: unknown;
      try {
        await dispatchMcpToolCall(
          "invoke_capability",
          { command: tc.command, args: tc.args },
          runtime,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(McpProtocolError);
      if (caught instanceof McpProtocolError) {
        expect(caught.code, tc.label).toBe(JSONRPC_ERROR.INVALID_PARAMS);
      }
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts inline --query=-draft on CLI and {query: '-draft'} via MCP invoke_capability", async () => {
    const cliRes = await runGallery(
      ["gallery", "list", "--query=-draft", "--json"],
      async (req) => {
        expect(req.url.searchParams.get("q")).toBe("-draft");
        await validateRequest(req.request.clone());
        const response = Response.json(SAMPLE_LIST_RESPONSE);
        await validateResponse(req.request.clone(), response.clone());
        return response;
      },
    );
    expect(cliRes.code, cliRes.stderr).toBe(0);

    const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-gallery-mcp-q-"));
    roots.push(cwd);
    const env = writeCliConfig(path.join(cwd, "config"), {
      scope: { kind: "room", id: "room_ctx" },
    });
    let seenQuery: string | null = null;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const req =
        input instanceof Request ? input : new Request(String(input), init);
      seenQuery = new URL(req.url).searchParams.get("q");
      return Response.json(SAMPLE_LIST_RESPONSE);
    });
    const invoked = await dispatchMcpToolCall(
      "invoke_capability",
      { command: "gallery list", args: { query: "-draft" } },
      { cwd, env, fetch: fetchMock, readOnly: false },
    );
    expect(invoked.isError, invoked.content[0]?.text).toBeUndefined();
    expect(seenQuery).toBe("-draft");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
