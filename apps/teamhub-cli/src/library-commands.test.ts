import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { formatCommandError, renderCommandError } from "./command-errors.js";
import {
  EXIT_CODE_PENDING_CONFIRMATION,
  pendingConfirmationOutputSchema,
} from "./confirmation-contract.js";
import { commandSchema, findCommand } from "./domain-commands.js";
import { dryRunPlanOutputSchema } from "./dry-run-contract.js";
import { CliError } from "./errors.js";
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

const SAMPLE_SEARCH_RESPONSE = {
  items: [
    {
      id: "doc_01",
      title: "Quarterly Budget Plan",
      format: "blocknote",
      representation_format: "markdown",
      size_bytes: 4096,
      updated_at: "2026-12-30T10:00:00Z",
      owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
      creator: { id: "actor_human_1", kind: "human", display_name: "Alice" },
      from: [{ binding_kind: "room", context_id: "room_1", label: "Finance" }],
      capabilities: {
        read: true,
        write: true,
        manage: true,
        delete: true,
        can_restore: true,
        duplicate: true,
        export: true,
        comment: true,
        use_as_context: true,
      },
      search_match: {
        body_index_status: "ready",
        body_snippet: "...quarterly budget forecast...",
      },
    },
  ],
  has_more: false,
} as const;

const SAMPLE_STORAGE_RESPONSE = {
  active_documents_count: 12,
  active_logical_bytes: 204800,
  active_unique_bytes: 163840,
  owned: { documents_count: 10, logical_bytes: 184320, unique_bytes: 147456 },
  shared: { documents_count: 2, logical_bytes: 20480, unique_bytes: 16384 },
  trash_documents_count: 2,
  trash_reclaimable_bytes: 8192,
  trash_logical_bytes: 24576,
  trash_snapshot_token: `trash_${"a".repeat(64)}`,
  top_large_documents: [
    {
      id: "doc_01",
      title: "Quarterly Budget Plan",
      format: "blocknote",
      representation_format: "markdown",
      size_bytes: 40960,
      updated_at: "2026-12-30T10:00:00Z",
      owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
      scope: "owned",
      capabilities: { delete: true, can_restore: true },
    },
  ],
  by_owner: [
    {
      owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
      scope: "owned",
      documents_count: 10,
      logical_bytes: 184320,
      unique_bytes: 147456,
    },
  ],
} as const;

const SAMPLE_TRASH_LIST_RESPONSE = {
  items: [
    {
      id: "doc_trash_1",
      title: "Old Draft",
      format: "blocknote",
      representation_format: "markdown",
      owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
      size_bytes: 8192,
      trashed_at: "2026-12-30T09:00:00Z",
    },
  ],
  total_count: 1,
  reclaimable_bytes: 8192,
  logical_bytes: 8192,
  snapshot_token: `trash_${"b".repeat(64)}`,
  has_more: false,
} as const;

const SAMPLE_PURGE_RECEIPT = {
  status: "pending_confirmation",
  approval_request_id: "dec_docs_trash_purge_1",
  room_id: "room_ctx",
  message_id: "msg_docs_trash_purge_1",
  expires_at: "2026-12-30T10:15:00Z",
  action_code: "docs.trash.purge",
  action_summary:
    "Permanently purge 1 eligible Document(s) from all Library Trash Documents (reclaiming ~8192 bytes; 0 protected skipped)",
} as const;

async function runLibrary(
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
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-library-cli-"));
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

describe("Library Search, Storage, and Trash CLI commands (P0-4)", () => {
  it("supports offline --help and --schema for all 6 commands and blocks Task context", async () => {
    const commands = [
      ["docs", "search"],
      ["docs", "storage"],
      ["docs", "trash", "list"],
      ["docs", "trash", "move"],
      ["docs", "trash", "restore"],
      ["docs", "trash", "purge"],
    ] as const;

    for (const cmd of commands) {
      const def = findCommand(cmd);
      expect(def?.unavailableInTask).toBeTruthy();
      const schemaDoc = await commandSchema(def!);
      expect(schemaDoc.command).toEqual([...cmd]);

      const helpRes = await runLibrary([...cmd, "--help"], () =>
        Promise.reject(new Error("offline")),
      );
      expect(helpRes.code).toBe(0);
      expect(helpRes.stderr).toBe("");
      expect(helpRes.stdout).toContain(`teamhub ${cmd.join(" ")}`);

      const schemaRes = await runLibrary([...cmd, "--schema", "--json"], () =>
        Promise.reject(new Error("offline")),
      );
      expect(schemaRes.code).toBe(0);
      expect(schemaRes.stderr).toBe("");
      expect(JSON.parse(schemaRes.stdout).command).toEqual([...cmd]);
    }

    const taskRes = await runLibrary(
      ["docs", "storage", "--json"],
      () => Promise.reject(new Error("should fail before HTTP")),
      { kind: "task", id: "task_123" },
    );
    expect(taskRes.code).not.toBe(0);
    expect(taskRes.fetcher).not.toHaveBeenCalled();
  });

  it("executes Tier A docs search, docs storage, and docs trash list against OpenAPI contracts", async () => {
    const searchRes = await runLibrary(
      ["docs", "search", "quarterly budget", "--limit", "10", "--json"],
      async ({ request, path: reqPath, url }) => {
        expect(reqPath).toBe("/api/agent/v1/library/documents/search");
        expect(url.searchParams.get("q")).toBe("quarterly budget");
        expect(url.searchParams.get("limit")).toBe("10");
        await validateRequest(request.clone());
        const resp = Response.json(SAMPLE_SEARCH_RESPONSE);
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(searchRes.code, searchRes.stderr).toBe(0);
    expect(searchRes.stderr).toBe("");
    expect(JSON.parse(searchRes.stdout).items[0].id).toBe("doc_01");

    const storageRes = await runLibrary(
      ["docs", "storage", "--json"],
      async ({ request, path: reqPath }) => {
        expect(reqPath).toBe("/api/agent/v1/library/storage/summary");
        await validateRequest(request.clone());
        const resp = Response.json(SAMPLE_STORAGE_RESPONSE);
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(storageRes.code, storageRes.stderr).toBe(0);
    const parsedStorage = JSON.parse(storageRes.stdout) as Record<
      string,
      unknown
    >;
    expect(parsedStorage.active_documents_count).toBe(12);
    expect(parsedStorage).not.toHaveProperty("database_size_bytes");

    const trashListRes = await runLibrary(
      ["docs", "trash", "list", "--limit", "25"],
      async ({ request, path: reqPath, url }) => {
        expect(reqPath).toBe("/api/agent/v1/library/trash");
        expect(url.searchParams.get("limit")).toBe("25");
        await validateRequest(request.clone());
        const resp = Response.json(SAMPLE_TRASH_LIST_RESPONSE);
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(trashListRes.code).toBe(0);
    expect(trashListRes.stdout).toContain("Old Draft");
    expect(trashListRes.stdout).toContain("snapshot=trash_");
  });

  it("executes Tier B docs trash move and restore with dry-run, repeatable --document-id, and operation_id", async () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validateDryRun = ajv.compile(dryRunPlanOutputSchema);

    const dryPlan = {
      dry_run: true,
      action: "library_trash_move",
      tier: "B",
      requires_confirmation: false,
      affected_count: 2,
      expected_state_version: `ltrashv1:${"c".repeat(64)}`,
      risk_flags: ["archive_state_change", "multi_item"],
      frozen_diff: {
        resource_type: "library_document",
        target_id: "doc_1",
        target_name: "2 Library Documents",
        state_before: "active",
        state_after: "trashed",
        summary: "Move 2 active Document(s) to Library Trash",
        changes: [{ field: "status", before: "active", after: "trashed" }],
      },
    };

    const dryRes = await runLibrary(
      [
        "docs",
        "trash",
        "move",
        "--document-id",
        "doc_1",
        "--document-id",
        "doc_2",
        "--dry-run",
        "--json",
      ],
      async ({ request, path: reqPath, body }) => {
        expect(reqPath).toBe("/api/agent/v1/library/trash/move");
        expect(body).toEqual({
          document_ids: ["doc_1", "doc_2"],
          dry_run: true,
        });
        await validateRequest(request.clone());
        const resp = Response.json(dryPlan);
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(dryRes.code, dryRes.stderr).toBe(0);
    expect(validateDryRun(JSON.parse(dryRes.stdout))).toBe(true);

    const restoreRes = await runLibrary(
      [
        "docs",
        "trash",
        "restore",
        "doc_1",
        "--expected-version",
        `ltrashv1:${"c".repeat(64)}`,
        "--operation-id",
        "op_res_1",
        "--json",
      ],
      async ({ request, path: reqPath, headers, body }) => {
        expect(reqPath).toBe("/api/agent/v1/library/trash/restore");
        expect(headers.get("x-teamhub-operation-id")).toBe("op_res_1");
        expect(body).toEqual({
          document_id: "doc_1",
          expected_state_version: `ltrashv1:${"c".repeat(64)}`,
          operation_id: "op_res_1",
        });
        await validateRequest(request.clone());
        const payload = {
          document_id: "doc_1",
          restored: true,
          state_version: `ltrashv1:${"d".repeat(64)}`,
        };
        const resp = Response.json(payload);
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(restoreRes.code).toBe(0);
    expect(JSON.parse(restoreRes.stdout).restored).toBe(true);
  });

  it("executes Tier C docs trash purge with exit code 6, exact 7-field stdout receipt, and empty stderr", async () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validateReceipt = ajv.compile(pendingConfirmationOutputSchema);

    const res = await runLibrary(
      [
        "docs",
        "trash",
        "purge",
        "--all",
        "--rationale",
        "Reclaim storage space",
        "--operation-id",
        "op_purge_1",
        "--json",
      ],
      async ({ request, path: reqPath, headers, body }) => {
        expect(reqPath).toBe("/api/agent/v1/library/trash/purge");
        expect(headers.get("x-teamhub-operation-id")).toBe("op_purge_1");
        expect(body).toEqual({
          purge_all: true,
          rationale: "Reclaim storage space",
          operation_id: "op_purge_1",
        });
        await validateRequest(request.clone());
        const resp = Response.json(SAMPLE_PURGE_RECEIPT);
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(res.code, res.stderr).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(res.stderr).toBe("");
    const receipt = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(
      validateReceipt(receipt),
      ajv.errorsText(validateReceipt.errors),
    ).toBe(true);
    expect(Object.keys(receipt).sort()).toEqual([
      "action_code",
      "action_summary",
      "approval_request_id",
      "expires_at",
      "message_id",
      "room_id",
      "status",
    ]);
  });

  it("distinguishes empty Library Trash from an empty trailing cursor page in docs trash list", async () => {
    const emptyTrashRes = await runLibrary(
      ["docs", "trash", "list"],
      async ({ request }) => {
        await validateRequest(request.clone());
        const resp = Response.json({
          items: [],
          total_count: 0,
          reclaimable_bytes: 0,
          logical_bytes: 0,
          snapshot_token: `trash_${"0".repeat(64)}`,
          has_more: false,
        });
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(emptyTrashRes.code).toBe(0);
    expect(emptyTrashRes.stdout).toContain("Library Trash is empty.");

    const emptyPageRes = await runLibrary(
      ["docs", "trash", "list", "--cursor", "opaque_page_end"],
      async ({ request }) => {
        await validateRequest(request.clone());
        const resp = Response.json({
          items: [],
          total_count: 3,
          reclaimable_bytes: 8192,
          logical_bytes: 16384,
          snapshot_token: `trash_${"1".repeat(64)}`,
          has_more: false,
        });
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(emptyPageRes.code).toBe(0);
    expect(emptyPageRes.stdout).not.toContain("Library Trash is empty.");
    expect(emptyPageRes.stdout).toContain(
      "No trashed Documents on this page (total in Library Trash: 3).",
    );
  });

  it("renders newly moved, already-trashed no-op, and mixed docs trash move results accurately", async () => {
    const noopRes = await runLibrary(
      ["docs", "trash", "move", "doc_1"],
      async ({ request }) => {
        await validateRequest(request.clone());
        const resp = Response.json({
          succeeded: [],
          already_trashed: ["doc_1"],
          failed: [],
          state_version: `ltrashv1:${"e".repeat(64)}`,
        });
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(noopRes.code).toBe(0);
    expect(noopRes.stdout).not.toContain("Moved 1 Document(s)");
    expect(noopRes.stdout).toContain(
      "No active Documents moved (1 already in Library Trash, 0 failed; no-op).",
    );

    const mixedRes = await runLibrary(
      [
        "docs",
        "trash",
        "move",
        "--document-id",
        "doc_1",
        "--document-id",
        "doc_2",
      ],
      async ({ request }) => {
        await validateRequest(request.clone());
        const resp = Response.json({
          succeeded: ["doc_1"],
          already_trashed: ["doc_2"],
          failed: [],
          state_version: `ltrashv1:${"f".repeat(64)}`,
        });
        await validateResponse(request.clone(), resp.clone());
        return resp;
      },
    );
    expect(mixedRes.code).toBe(0);
    expect(mixedRes.stdout).toContain(
      "Moved 1 Document(s) to Library Trash (1 already trashed, 0 failed).",
    );
  });

  it("enforces strict mutual exclusion and purge_all=true in both CLI inputSchema and OpenAPI AgentLibraryTrashPurgeRequest", async () => {
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const purgeDef = findCommand(["docs", "trash", "purge"]);
    expect(purgeDef).toBeDefined();
    const validateInput = ajv.compile(purgeDef!.inputSchema!);

    expect(validateInput({ all: true })).toBe(true);
    expect(
      validateInput({ all: true, dry_run: true, rationale: "Reclaim space" }),
    ).toBe(true);
    expect(validateInput({ document_ids: ["doc_1"] })).toBe(true);
    expect(
      validateInput({
        document_ids: ["doc_1", "doc_2"],
        expected_state_version: "lpurgev1:abc",
      }),
    ).toBe(true);

    for (const invalidInput of [
      {},
      { all: false },
      { all: true, document_ids: ["doc_1"] },
      { document_ids: [] },
      { document_ids: ["doc_1", "doc_1"] },
      { all: true, unknown_field: 1 },
    ]) {
      expect(validateInput(invalidInput), JSON.stringify(invalidInput)).toBe(
        false,
      );
    }

    const mkPurgeReq = (payload: Record<string, unknown>) =>
      new Request("https://teamhub.test/api/agent/v1/library/trash/purge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    await expect(
      validateRequest(mkPurgeReq({ purge_all: true })),
    ).resolves.toBe("purgeAgentLibraryTrash");
    await expect(
      validateRequest(mkPurgeReq({ document_ids: ["doc_1"] })),
    ).resolves.toBe("purgeAgentLibraryTrash");

    for (const invalidPayload of [
      {},
      { purge_all: false },
      { purge_all: true, document_ids: ["doc_1"] },
      { document_ids: [] },
      { document_ids: ["doc_1", "doc_1"] },
    ]) {
      await expect(
        validateRequest(mkPurgeReq(invalidPayload)),
        JSON.stringify(invalidPayload),
      ).rejects.toThrow();
    }
  });

  it("rejects conflicting, duplicate, or invalid local inputs with exit code 2 and 0 HTTP calls", async () => {
    const invalidCases: readonly (readonly string[])[] = [
      ["docs", "search"],
      ["docs", "search", "foo", "--query", "bar"],
      ["docs", "trash", "move"],
      ["docs", "trash", "move", "doc_1", "--document-id", "doc_2"],
      [
        "docs",
        "trash",
        "move",
        "--document-id",
        "doc_1",
        "--document-id",
        "doc_1",
      ],
      ["docs", "trash", "move", "--document-ids", "doc_1, ,doc_2"],
      ["docs", "trash", "purge"],
      ["docs", "trash", "purge", "--all", "--document-id", "doc_1"],
      ["docs", "trash", "purge", "--all", "--rationale", "   "],
    ];
    for (const argv of invalidCases) {
      const res = await runLibrary(argv, () =>
        Promise.reject(new Error("must fail locally")),
      );
      expect(res.code, argv.join(" ")).toBe(2);
      expect(res.fetcher, argv.join(" ")).not.toHaveBeenCalled();
    }
  });

  it("builds sanitized <=500-char --dry-run recovery suggestions and surfaces current_state_version on 409 version_conflict", () => {
    const moveErr = formatCommandError(
      new CliError("version_conflict", "State changed", {
        http_status: 409,
        current_state_version: "ltrashv1:fresh123",
      }),
      {
        command: "docs trash move",
        input: { document_ids: ["doc_1", "doc_2"] },
      },
    );
    expect(moveErr.suggested_command).toBe(
      "teamhub docs trash move --document-ids doc_1,doc_2 --dry-run --json",
    );
    expect(moveErr.details?.current_state_version).toBe("ltrashv1:fresh123");
    expect(renderCommandError(moveErr)).toContain(
      "Current state version: ltrashv1:fresh123",
    );

    const restoreErr = formatCommandError(
      new CliError("version_conflict", "State changed", { http_status: 409 }),
      { command: "docs trash restore", input: { document_id: "doc_9" } },
    );
    expect(restoreErr.suggested_command).toBe(
      "teamhub docs trash restore doc_9 --dry-run --json",
    );

    const purgeAllErr = formatCommandError(
      new CliError("version_conflict", "State changed", { http_status: 409 }),
      { command: "docs trash purge", input: { all: true } },
    );
    expect(purgeAllErr.suggested_command).toBe(
      "teamhub docs trash purge --all --dry-run --json",
    );

    // Huge batch falls back cleanly to <= 500 chars without overflow.
    const hugeIds = Array.from({ length: 100 }, (_, i) => `doc_long_id_${i}`);
    const purgeHugeErr = formatCommandError(
      new CliError("version_conflict", "State changed", { http_status: 409 }),
      { command: "docs trash purge", input: { document_ids: hugeIds } },
    );
    expect(purgeHugeErr.suggested_command).toBe(
      "teamhub docs trash list --json",
    );
    expect((purgeHugeErr.suggested_command ?? "").length).toBeLessThanOrEqual(
      500,
    );
  });
});
