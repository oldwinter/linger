import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { EXIT_CODE_PENDING_CONFIRMATION } from "./confirmation-contract.js";
import { writeCliConfig } from "./test-support/cli-config.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function runConfigured(
  args: readonly string[],
  options: {
    scope?: { kind: "room" | "task"; id: string };
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "teamhub-room-lifecycle-"));
  roots.push(root);
  const env = writeCliConfig(root, {
    scope: options.scope ?? { kind: "room", id: "room_ctx" },
  });
  const requests: {
    method: string;
    path: string;
    headers: Headers;
    body?: Record<string, unknown>;
  }[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const text = await request.clone().text();
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    requests.push({
      method: request.method,
      path: url.pathname,
      headers: request.headers,
      body,
    });
    if (url.pathname === "/api/agent/v1/rooms/delete") {
      if (body.dry_run === true) {
        return Response.json({
          dry_run: true,
          action: "room_delete",
          tier: "C",
          requires_confirmation: true,
          affected_count: 1,
          expected_state_version: "roomv1:0123456789abcdef",
          risk_flags: ["destructive", "irreversible", "confirmation_required"],
          frozen_diff: {
            resource_type: "room",
            target_id:
              typeof body.room_id === "string" ? body.room_id : "room_ctx",
            target_name: "Platform Ops",
            state_before: "active",
            state_after: "deleted",
            summary: `Permanently delete Room (${String(body.room_id)})`,
            changes: [
              { field: "active_routine_count", before: "2", after: "0" },
              { field: "paused_routine_count", before: "1", after: "0" },
              { field: "one_time_routine_count", before: "1", after: "1" },
              {
                field: "associated_routine_1",
                before: "Daily Standup (routine_1, active)",
                after: "permanently_stopped",
              },
            ],
          },
        });
      }
      return Response.json({
        status: "pending_confirmation",
        approval_request_id: "dec_room_del_1",
        room_id: "room_ctx",
        message_id: "msg_room_del_1",
        expires_at: "2026-12-14T10:15:00Z",
        action_code: "room.delete",
        action_summary: `Permanently delete Room (${String(body.room_id)})`,
      });
    }
    if (
      url.pathname === "/api/agent/v1/rooms/archive" &&
      body.dry_run === true
    ) {
      return Response.json({
        dry_run: true,
        action: "room_archive_update",
        tier: "B",
        requires_confirmation: false,
        affected_count: 1,
        expected_state_version: "roomarc1:0123456789abcdef",
        risk_flags: ["archive_state_change"],
        frozen_diff: {
          resource_type: "room",
          target_id:
            typeof body.room_id === "string" ? body.room_id : "room_ctx",
          target_name: "Platform Ops",
          state_before: body.archived === true ? "active" : "archived",
          state_after: body.archived === true ? "archived" : "active",
          summary: `${body.archived === true ? "Archive" : "Unarchive"} Room`,
          changes: [
            { field: "archived", before: "false", after: "true" },
            { field: "active_routine_count", before: "2", after: "0" },
            {
              field: "associated_routine_1",
              before: "Daily Standup (routine_1, active)",
              after: "paused_while_archived",
            },
          ],
        },
      });
    }
    const archived = body.archived === true;
    return Response.json({
      id: typeof body.room_id === "string" ? body.room_id : "room_ctx",
      tenant_id: "tenant_1",
      name: typeof body.name === "string" ? body.name : "Platform Ops",
      ...(typeof body.description === "string"
        ? { description: body.description }
        : {}),
      kind: "room",
      archived,
      ...(archived ? { archived_at: "2026-12-14T10:05:00Z" } : {}),
      created_at: "2026-12-10T08:00:00Z",
      updated_at: "2026-12-14T10:05:00Z",
    });
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd: root,
    env,
    fetch: fetcher,
    stdout: (chunk) => {
      stdout.push(chunk);
    },
    stderr: (chunk) => {
      stderr.push(chunk);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), requests };
}

describe("room lifecycle CLI commands", () => {
  it("gets current room by default or explicit room ID via positional or --room", async () => {
    const defRes = await runConfigured(["room", "get", "--json"]);
    expect(defRes.code, defRes.stderr).toBe(0);
    expect(defRes.requests[0]?.path).toBe("/api/agent/v1/rooms/get");
    expect(defRes.requests[0]?.body).toEqual({});

    const posRes = await runConfigured(["room", "get", "room_42"]);
    expect(posRes.code, posRes.stderr).toBe(0);
    expect(posRes.requests[0]?.body).toEqual({ room_id: "room_42" });
    expect(posRes.stdout).toContain("Room: Platform Ops (room_42)");

    const flagRes = await runConfigured([
      "room",
      "get",
      "--room-id",
      "room_99",
    ]);
    expect(flagRes.code, flagRes.stderr).toBe(0);
    expect(flagRes.requests[0]?.body).toEqual({ room_id: "room_99" });

    // Passing both positional and --room-id is rejected.
    const conflict = await runConfigured([
      "room",
      "get",
      "room_42",
      "--room-id",
      "room_99",
    ]);
    expect(conflict.code).toBe(2);
    expect(conflict.requests).toHaveLength(0);
  });

  it("updates Room name and description with --operation-id forwarding", async () => {
    const res = await runConfigured([
      "room",
      "update",
      "room_42",
      "--name",
      "Release Ops",
      "--description",
      "Daily release coordination",
      "--operation-id",
      "op_room_upd_1",
      "--json",
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(res.requests[0]?.path).toBe("/api/agent/v1/rooms/update");
    expect(res.requests[0]?.headers.get("x-teamhub-operation-id")).toBe(
      "op_room_upd_1",
    );
    expect(res.requests[0]?.body).toEqual({
      room_id: "room_42",
      name: "Release Ops",
      description: "Daily release coordination",
      operation_id: "op_room_upd_1",
    });

    const missing = await runConfigured(["room", "update", "room_42"]);
    expect(missing.code).toBe(2);
    expect(missing.requests).toHaveLength(0);
  });

  it("archives and unarchives Rooms with correct boolean flags", async () => {
    const archRes = await runConfigured([
      "room",
      "archive",
      "room_42",
      "--operation-id",
      "op_arch_1",
      "--json",
    ]);
    expect(archRes.code, archRes.stderr).toBe(0);
    expect(archRes.requests[0]?.path).toBe("/api/agent/v1/rooms/archive");
    expect(archRes.requests[0]?.body).toEqual({
      room_id: "room_42",
      archived: true,
      operation_id: "op_arch_1",
    });
    expect(JSON.parse(archRes.stdout)).toMatchObject({ archived: true });

    const unarchRes = await runConfigured(["room", "unarchive", "--json"]);
    expect(unarchRes.code, unarchRes.stderr).toBe(0);
    expect(unarchRes.requests[0]?.body?.archived).toBe(false);
    expect(unarchRes.requests[0]?.body?.room_id).toBeUndefined();
    expect(JSON.parse(unarchRes.stdout)).toMatchObject({ archived: false });
  });

  it("requires explicit room_id for room delete and exits with code 6 on pending_confirmation", async () => {
    const missingId = await runConfigured(["room", "delete"]);
    expect(missingId.code).toBe(2);
    expect(missingId.requests).toHaveLength(0);

    const jsonRes = await runConfigured([
      "room",
      "delete",
      "room_old",
      "--rationale",
      "Project completed",
      "--operation-id",
      "op_del_1",
      "--json",
    ]);
    expect(jsonRes.code).toBe(EXIT_CODE_PENDING_CONFIRMATION);
    expect(jsonRes.code).toBe(6);
    expect(jsonRes.stderr).toBe("");
    expect(jsonRes.requests[0]?.path).toBe("/api/agent/v1/rooms/delete");
    expect(jsonRes.requests[0]?.body).toEqual({
      room_id: "room_old",
      rationale: "Project completed",
      operation_id: "op_del_1",
    });
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      status: "pending_confirmation",
      action_code: "room.delete",
      approval_request_id: "dec_room_del_1",
    });

    const textRes = await runConfigured(["room", "delete", "room_old"]);
    expect(textRes.code).toBe(6);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain("pending_confirmation");
    expect(textRes.stdout).toContain("room.delete");
  });

  it("supports --keep-routines-paused, repeatable --pause-routine, and routine dry-run output", async () => {
    const keepPausedRes = await runConfigured([
      "room",
      "unarchive",
      "room_42",
      "--keep-routines-paused",
      "--json",
    ]);
    expect(keepPausedRes.code, keepPausedRes.stderr).toBe(0);
    expect(keepPausedRes.requests[0]?.body).toMatchObject({
      room_id: "room_42",
      archived: false,
      keep_routines_paused: true,
    });

    const selectiveRes = await runConfigured([
      "room",
      "unarchive",
      "room_42",
      "--pause-routine",
      "routine_1",
      "--pause-routine",
      "routine_2",
      "--pause-routine",
      "routine_1",
      "--json",
    ]);
    expect(selectiveRes.code, selectiveRes.stderr).toBe(0);
    expect(selectiveRes.requests[0]?.body).toMatchObject({
      room_id: "room_42",
      archived: false,
      pause_routine_ids: ["routine_1", "routine_2"],
    });

    const conflictRes = await runConfigured([
      "room",
      "unarchive",
      "room_42",
      "--keep-routines-paused",
      "--pause-routine",
      "routine_1",
    ]);
    expect(conflictRes.code).toBe(2);
    expect(conflictRes.requests).toHaveLength(0);

    const invalidIdRes = await runConfigured([
      "room",
      "unarchive",
      "room_42",
      "--pause-routine",
      "bad id",
    ]);
    expect(invalidIdRes.code).toBe(2);
    expect(invalidIdRes.requests).toHaveLength(0);

    const archiveDry = await runConfigured([
      "room",
      "archive",
      "room_42",
      "--dry-run",
    ]);
    expect(archiveDry.code, archiveDry.stderr).toBe(0);
    expect(archiveDry.stdout).toContain("active_routine_count");
    expect(archiveDry.stdout).toContain("Daily Standup (routine_1, active)");

    const deleteDryJson = await runConfigured([
      "room",
      "delete",
      "room_old",
      "--dry-run",
      "--json",
    ]);
    expect(deleteDryJson.code, deleteDryJson.stderr).toBe(0);
    expect(JSON.parse(deleteDryJson.stdout)).toMatchObject({
      dry_run: true,
      action: "room_delete",
      frozen_diff: {
        changes: expect.arrayContaining([
          { field: "active_routine_count", before: "2", after: "0" },
          {
            field: "associated_routine_1",
            before: "Daily Standup (routine_1, active)",
            after: "permanently_stopped",
          },
        ]),
      },
    });
  });
});
