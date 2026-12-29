import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { commandDefinitions, findCommand } from "./domain-commands.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { requestUrlText } from "./test-support/fetch-text.js";

const tempDirs: string[] = [];

afterEach(() => {
  tempDirs
    .splice(0)
    .forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function readJsonBody(init: RequestInit | undefined): Record<string, unknown> {
  return typeof init?.body === "string"
    ? (JSON.parse(init.body) as Record<string, unknown>)
    : {};
}

function createFixture(fetchImpl: typeof fetch) {
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-meetings-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-meetings-cfg-"));
  tempDirs.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_meetings_fixture_token_12345",
    scope: { kind: "room", id: "room_one" },
  });
  const fetcher = vi.fn<typeof fetch>(fetchImpl);
  const run = async (args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(args, {
      cwd,
      env,
      fetch: fetcher,
      stdout: (chunk) => {
        stdout += chunk;
      },
      stderr: (chunk) => {
        stderr += chunk;
      },
    });
    return { code, stdout, stderr };
  };
  return { cwd, fetcher, run };
}

describe("Anarlog Meeting Workspace CLI commands (P0-5a)", () => {
  it("registers all 7 commands with clean tiers, no --room flag, and task-context guards", () => {
    const specs: ReadonlyArray<{
      readonly cmd: readonly string[];
      readonly tier: "A" | "B" | "C";
      readonly readOnly: boolean;
      readonly operationId: boolean;
    }> = [
      {
        cmd: ["meetings", "memo", "get"],
        tier: "A",
        readOnly: true,
        operationId: false,
      },
      {
        cmd: ["meetings", "memo", "set"],
        tier: "B",
        readOnly: false,
        operationId: true,
      },
      {
        cmd: ["meetings", "transcript", "get"],
        tier: "A",
        readOnly: true,
        operationId: false,
      },
      {
        cmd: ["meetings", "transcript", "edit"],
        tier: "B",
        readOnly: false,
        operationId: true,
      },
      {
        cmd: ["meetings", "speakers", "set"],
        tier: "B",
        readOnly: false,
        operationId: true,
      },
      {
        cmd: ["meetings", "speakers", "delete"],
        tier: "B",
        readOnly: false,
        operationId: true,
      },
      {
        cmd: ["meetings", "hide"],
        tier: "C",
        readOnly: false,
        operationId: true,
      },
    ];
    for (const spec of specs) {
      const def = findCommand(spec.cmd);
      expect(def, spec.cmd.join(" ")).toBeDefined();
      expect(def?.tier).toBe(spec.tier);
      expect(def?.readOnly).toBe(spec.readOnly);
      expect(def?.operationId).toBe(spec.operationId);
      expect(def?.unavailableInTask).toBeTruthy();
      expect(Object.hasOwn(def?.options ?? {}, "--room")).toBe(false);
    }
    expect(
      commandDefinitions.filter((d) => d.command[0] === "meetings").length,
    ).toBe(9);
  });

  it("executes memo get/set (including --file, --dry-run, --operation-id) and renders cleanly", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const seenHeaders: Array<string | null> = [];
    const fixture = createFixture(async (url, init) => {
      const urlText = requestUrlText(url);
      if (urlText.includes("/api/agent/v1/meetings/memo?")) {
        expect(urlText).toContain("capture_id=cap_01");
        return Response.json({
          capture_id: "cap_01",
          memo_markdown: "Existing note",
          version: 1,
          updated_at: "2026-12-29T05:00:00Z",
          state_version: "mmemo1:1:1798520400000000000",
        });
      }
      if (urlText.endsWith("/api/agent/v1/meetings/memo")) {
        const body = readJsonBody(init);
        seenBodies.push(body);
        seenHeaders.push(
          new Headers(init?.headers).get("X-TeamHub-Operation-Id"),
        );
        if (body.dry_run === true) {
          return Response.json({
            dry_run: true,
            action: "meetings_memo_set",
            tier: "B",
            requires_confirmation: false,
            affected_count: 1,
            expected_state_version: "mmemo1:1:1798520400000000000",
            risk_flags: ["metadata_change"],
            frozen_diff: {
              resource_type: "meeting_memo",
              target_id: "cap_01",
              summary: "Save private memo for meeting cap_01 (version 1 -> 2)",
              changes: [],
            },
          });
        }
        return Response.json({
          capture_id: "cap_01",
          memo_markdown: body.memo_markdown,
          version: 2,
          updated_at: "2026-12-29T05:05:00Z",
          state_version: "mmemo1:2:1798520700000000000",
        });
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    const getRes = await fixture.run(["meetings", "memo", "get", "cap_01"]);
    expect(getRes.code).toBe(0);
    expect(getRes.stdout).toContain("Meeting Memo cap_01 (v1");
    expect(getRes.stdout).toContain("Existing note");

    const memoPath = path.join(fixture.cwd, "memo.md");
    writeFileSync(memoPath, "- Ship P0-5a\n", "utf8");
    const dryRes = await fixture.run([
      "meetings",
      "memo",
      "set",
      "cap_01",
      "--file",
      memoPath,
      "--dry-run",
      "--expected-version",
      "mmemo1:1:1798520400000000000",
      "--json",
    ]);
    expect(dryRes.code).toBe(0);
    expect(JSON.parse(dryRes.stdout)).toMatchObject({
      dry_run: true,
      action: "meetings_memo_set",
    });

    const setRes = await fixture.run([
      "meetings",
      "memo",
      "set",
      "cap_01",
      "--content",
      "Inline note",
      "--operation-id",
      "op_memo_cli_1",
      "--json",
    ]);
    expect(setRes.code).toBe(0);
    expect(seenBodies[1]).toMatchObject({
      capture_id: "cap_01",
      memo_markdown: "Inline note",
      operation_id: "op_memo_cli_1",
    });
    expect(seenHeaders[1]).toBe("op_memo_cli_1");
  });

  it("executes transcript get/edit, speakers set/delete, and Tier C hide exit code 6", async () => {
    const fixture = createFixture(async (url, init) => {
      const urlText = requestUrlText(url);
      if (urlText.includes("/api/agent/v1/meetings/transcript?")) {
        expect(urlText).toContain("include_original=true");
        return Response.json({
          capture_id: "cap_01",
          revision_version: 0,
          base_offset_ms: 0,
          has_edits: false,
          state_version: "mtrans1:0:0",
          segments: [],
          speakers: [],
          rendered_markdown: "",
          original_segments: [],
          original_markdown: "",
        });
      }
      if (urlText.endsWith("/api/agent/v1/meetings/transcript/edits")) {
        const body = readJsonBody(init);
        expect(body.operation).toBe("merge_segments");
        expect(body.segment_ids).toEqual(["seg_1", "seg_2"]);
        return Response.json({
          capture_id: "cap_01",
          revision_version: 1,
          base_offset_ms: 0,
          has_edits: true,
          state_version: "mtrans1:1:1798520700000000000",
          segments: [],
          speakers: [],
          rendered_markdown: "**Alice**: Merged",
        });
      }
      if (urlText.endsWith("/api/agent/v1/meetings/speakers/set")) {
        const body = readJsonBody(init);
        expect(body).toMatchObject({
          capture_id: "cap_01",
          speaker_id: "speaker_0",
          display_name: "Alice",
          is_self: true,
          save_as_self_profile: false,
        });
        return Response.json({
          capture_id: "cap_01",
          speaker: {
            speaker_id: "speaker_0",
            fallback_label: "Speaker 1",
            display_name: "Alice",
            is_self: true,
            segment_count: 2,
          },
          state_version: "mspk1:speaker_0:0123456789abcdef",
        });
      }
      if (urlText.endsWith("/api/agent/v1/meetings/speakers/delete")) {
        return Response.json({
          capture_id: "cap_01",
          speaker_id: "speaker_0",
          deleted: true,
        });
      }
      if (urlText.endsWith("/api/agent/v1/meetings/hide")) {
        const body = readJsonBody(init);
        if (body.dry_run === true) {
          return Response.json({
            dry_run: true,
            action: "meetings_hide",
            tier: "C",
            requires_confirmation: true,
            affected_count: 1,
            expected_state_version: "mhide1:cap_01:0:1:1",
            risk_flags: [
              "destructive",
              "irreversible",
              "confirmation_required",
            ],
            frozen_diff: {
              resource_type: "meeting",
              target_id: "cap_01",
              summary: "Hide meeting cap_01",
              changes: [],
            },
          });
        }
        return Response.json({
          status: "pending_confirmation",
          approval_request_id: "dec_mtg_hide_1",
          room_id: "room_one",
          message_id: "msg_mtg_hide_1",
          expires_at: "2026-12-29T05:15:00Z",
          action_code: "meetings.hide",
          action_summary: "Hide meeting cap_01 from your Meetings view",
        });
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    expect(
      (
        await fixture.run([
          "meetings",
          "transcript",
          "get",
          "cap_01",
          "--include-original",
          "--json",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await fixture.run([
          "meetings",
          "transcript",
          "edit",
          "cap_01",
          "--operation",
          "merge_segments",
          "--segment-ids",
          "seg_1,seg_2",
          "--json",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await fixture.run([
          "meetings",
          "speakers",
          "set",
          "cap_01",
          "speaker_0",
          "--display-name",
          "Alice",
          "--self",
          "--no-save-self-profile",
          "--json",
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await fixture.run([
          "meetings",
          "speakers",
          "delete",
          "cap_01",
          "speaker_0",
          "--json",
        ])
      ).code,
    ).toBe(0);

    const hideDry = await fixture.run([
      "meetings",
      "hide",
      "cap_01",
      "--dry-run",
      "--json",
    ]);
    expect(hideDry.code).toBe(0);

    const hideLive = await fixture.run([
      "meetings",
      "hide",
      "cap_01",
      "--rationale",
      "Test recording",
      "--json",
    ]);
    expect(hideLive.code).toBe(6);
    expect(JSON.parse(hideLive.stdout)).toMatchObject({
      status: "pending_confirmation",
      approval_request_id: "dec_mtg_hide_1",
      action_code: "meetings.hide",
    });
  });

  it("rejects invalid flags locally and preserves capture_id on 409 version_conflict suggestions", async () => {
    const fixture = createFixture(async () =>
      Response.json(
        {
          error: {
            code: "version_conflict",
            message: "Meeting memo changed",
            request_id: "req_1",
          },
        },
        { status: 409 },
      ),
    );

    // Mutually exclusive --content and --file.
    const conflictFlags = await fixture.run([
      "meetings",
      "memo",
      "set",
      "cap_01",
      "--content",
      "a",
      "--file",
      "b.md",
      "--json",
    ]);
    expect(conflictFlags.code).toBe(2);

    // --no-save-self-profile without --self.
    const badSelf = await fixture.run([
      "meetings",
      "speakers",
      "set",
      "cap_01",
      "speaker_0",
      "--display-name",
      "Alice",
      "--no-save-self-profile",
      "--json",
    ]);
    expect(badSelf.code).toBe(2);

    // Uppercase speaker_id rejected before HTTP.
    const badSpeaker = await fixture.run([
      "meetings",
      "speakers",
      "delete",
      "cap_01",
      "SPEAKER_0",
      "--json",
    ]);
    expect(badSpeaker.code).toBe(2);

    // Flag-like rationale rejected before HTTP.
    const badRationale = await fixture.run([
      "meetings",
      "hide",
      "cap_01",
      "--rationale",
      "--dry-run",
      "--json",
    ]);
    expect(badRationale.code).toBe(2);

    // Conflicting transcript edit flags rejected before HTTP.
    const badEdit = await fixture.run([
      "meetings",
      "transcript",
      "edit",
      "cap_01",
      "--operation",
      "reset_to_original",
      "--segment-id",
      "seg_1",
      "--json",
    ]);
    expect(badEdit.code).toBe(2);
    expect(fixture.fetcher).not.toHaveBeenCalled();

    // 409 version_conflict exits with code 3 and suggests capture-scoped recovery command.
    const conflictResp = await fixture.run([
      "meetings",
      "memo",
      "set",
      "cap_01",
      "--content",
      "stale",
      "--json",
    ]);
    expect(conflictResp.code).toBe(3);
    const parsedErr = JSON.parse(conflictResp.stderr) as {
      error: { code: string; suggested_command?: string };
    };
    expect(parsedErr.error.code).toBe("version_conflict");
    expect(parsedErr.error.suggested_command).toBe(
      "teamhub meetings memo get cap_01 --json",
    );

    const hideConflictResp = await fixture.run([
      "meetings",
      "hide",
      "cap_01",
      "--json",
    ]);
    expect(hideConflictResp.code).toBe(3);
    const parsedHideErr = JSON.parse(hideConflictResp.stderr) as {
      error: { code: string; suggested_command?: string };
    };
    expect(parsedHideErr.error.code).toBe("version_conflict");
    expect(parsedHideErr.error.suggested_command).toBe(
      "teamhub meetings hide cap_01 --dry-run --json",
    );
  });
});
