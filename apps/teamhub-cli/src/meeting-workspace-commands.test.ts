import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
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
  const run = async (args: string[], stdinText?: string) => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(args, {
      cwd,
      env,
      fetch: fetcher,
      ...(stdinText !== undefined
        ? {
            readInput: async (source: string) => {
              if (source === "-") return stdinText;
              throw new Error(`Unexpected readInput source: ${source}`);
            },
          }
        : {}),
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
    ).toBe(18);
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

    // P2-13: 409 version_conflict for speakers set/delete suggests dry-run on the same speaker command (mspk1 token), NOT transcript get.
    const spkSetConflict = await fixture.run([
      "meetings",
      "speakers",
      "set",
      "cap_01",
      "speaker_0",
      "--display-name",
      "Alice Chen",
      "--expected-version",
      "mspk1:speaker_0:0123456789abcdef",
      "--json",
    ]);
    expect(spkSetConflict.code).toBe(3);
    const parsedSpkSetErr = JSON.parse(spkSetConflict.stderr) as {
      error: { code: string; suggested_command?: string };
    };
    expect(parsedSpkSetErr.error.code).toBe("version_conflict");
    expect(parsedSpkSetErr.error.suggested_command).toBe(
      'teamhub meetings speakers set cap_01 speaker_0 --display-name "Alice Chen" --dry-run --json',
    );

    const spkDelConflict = await fixture.run([
      "meetings",
      "speakers",
      "delete",
      "cap_01",
      "speaker_0",
      "--expected-version",
      "mspk1:speaker_0:0123456789abcdef",
      "--json",
    ]);
    expect(spkDelConflict.code).toBe(3);
    const parsedSpkDelErr = JSON.parse(spkDelConflict.stderr) as {
      error: { code: string; suggested_command?: string };
    };
    expect(parsedSpkDelErr.error.code).toBe("version_conflict");
    expect(parsedSpkDelErr.error.suggested_command).toBe(
      "teamhub meetings speakers delete cap_01 speaker_0 --dry-run --json",
    );
  });

  it("P1-2 & P2-9: rejects swallowed known flags and blank/duplicate --segment-ids before HTTP while preserving stdin, bullets, and = literals", async () => {
    const sentMemos: string[] = [];
    const fixture = createFixture(async (input, init) => {
      const urlText = requestUrlText(input);
      if (urlText.endsWith("/api/agent/v1/meetings/memo")) {
        const body = readJsonBody(init);
        const memoText =
          typeof body.memo_markdown === "string" ? body.memo_markdown : "";
        sentMemos.push(memoText);
        return Response.json({
          capture_id: "cap_01",
          memo_markdown: memoText,
          version: sentMemos.length,
          updated_at: "2026-12-29T06:00:00Z",
          state_version: `mmemo1:${sentMemos.length}:1766988000000000000`,
        });
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    // P1-2: Known flags after --content / --file MUST exit 2 with ZERO fetch calls.
    for (const badArgs of [
      ["meetings", "memo", "set", "cap_01", "--content", "--dry-run"],
      ["meetings", "memo", "set", "cap_01", "--file", "--dry-run"],
      ["meetings", "memo", "set", "cap_01", "--content", "--json"],
      [
        "meetings",
        "memo",
        "set",
        "cap_01",
        "--file",
        "--expected-version=mmemo1:0:0",
      ],
      // P2-9: Blank or duplicate --segment-ids MUST exit 2 with ZERO fetch calls.
      [
        "meetings",
        "transcript",
        "edit",
        "cap_01",
        "--operation",
        "merge_segments",
        "--segment-ids",
        "seg_1, ,seg_2",
      ],
      [
        "meetings",
        "transcript",
        "edit",
        "cap_01",
        "--operation",
        "merge_segments",
        "--segment-ids",
        ",seg_1,seg_2",
      ],
      [
        "meetings",
        "transcript",
        "edit",
        "cap_01",
        "--operation",
        "merge_segments",
        "--segment-ids",
        "seg_1,seg_2,",
      ],
      [
        "meetings",
        "transcript",
        "edit",
        "cap_01",
        "--operation",
        "merge_segments",
        "--segment-ids",
        "seg_1,seg_1",
      ],
    ]) {
      const res = await fixture.run(badArgs);
      expect(res.code, badArgs.join(" ")).toBe(2);
    }
    expect(fixture.fetcher).not.toHaveBeenCalled();

    // Preserved valid forms: Markdown bullet, inline = literal, and --file - stdin.
    const bulletRes = await fixture.run([
      "meetings",
      "memo",
      "set",
      "cap_01",
      "--content",
      "- bullet item",
      "--json",
    ]);
    expect(bulletRes.code, bulletRes.stderr).toBe(0);

    const eqLiteralRes = await fixture.run([
      "meetings",
      "memo",
      "set",
      "cap_01",
      "--content=--dry-run",
      "--json",
    ]);
    expect(eqLiteralRes.code, eqLiteralRes.stderr).toBe(0);

    const stdinRes = await fixture.run(
      ["meetings", "memo", "set", "cap_01", "--file", "-", "--json"],
      "Memo from stdin\n",
    );
    expect(stdinRes.code, stdinRes.stderr).toBe(0);
    expect(sentMemos).toEqual([
      "- bullet item",
      "--dry-run",
      "Memo from stdin\n",
    ]);
  });

  it("P2-11 & P2-12: validates 64-char speaker dry-run schemas with Ajv and renders original transcript in plain text", async () => {
    const cap64 = "c".repeat(64);
    const spk64 = "s".repeat(64);
    let transcriptCall = 0;

    const fixture = createFixture(async (input) => {
      const urlText = requestUrlText(input);
      if (
        urlText.endsWith("/api/agent/v1/meetings/speakers/set") ||
        urlText.endsWith("/api/agent/v1/meetings/speakers/delete")
      ) {
        const isDelete = urlText.endsWith("/delete");
        return Response.json({
          dry_run: true,
          action: isDelete ? "meetings_speaker_delete" : "meetings_speaker_set",
          tier: "B",
          requires_confirmation: false,
          affected_count: 1,
          expected_state_version: `mspk1:${spk64}:0123456789abcdef`,
          risk_flags: ["metadata_change"],
          frozen_diff: {
            resource_type: "meeting_speaker",
            target_id: cap64,
            target_name: "Long Speaker",
            state_before: "bound",
            state_after: isDelete ? "fallback" : "bound",
            summary: isDelete
              ? "Remove custom speaker binding"
              : "Bind speaker",
            changes: [
              { field: "speaker_id", before: spk64, after: spk64 },
              { field: "display_name", before: "Old", after: "Long Speaker" },
            ],
          },
        });
      }
      if (urlText.includes("/api/agent/v1/meetings/transcript?")) {
        transcriptCall++;
        if (transcriptCall === 1) {
          return Response.json({
            capture_id: "cap_01",
            revision_version: 1,
            updated_at: "2026-12-29T06:00:00Z",
            base_offset_ms: 0,
            has_edits: true,
            state_version: "mtrans1:1:1766988000000000000",
            segments: [
              {
                id: "seg_1",
                source_segment_ids: ["seg_1"],
                start_offset_ms: 0,
                end_offset_ms: 5000,
                speaker_id: "speaker_0",
                speaker_name: "Alice",
                speaker_is_self: false,
                text: "Revised line",
                edited: true,
              },
            ],
            speakers: [],
            rendered_markdown: "Alice: Revised line",
            original_markdown: "Speaker 1: Original markdown line",
            original_segments: [
              {
                id: "seg_1",
                start_offset_ms: 0,
                end_offset_ms: 5000,
                speaker_id: "speaker_0",
                text: "Original markdown line",
              },
            ],
          });
        }
        return Response.json({
          capture_id: "cap_01",
          revision_version: 1,
          updated_at: "2026-12-29T06:00:00Z",
          base_offset_ms: 0,
          has_edits: true,
          state_version: "mtrans1:1:1766988000000000000",
          segments: [],
          speakers: [],
          rendered_markdown: "Alice: Revised fallback test",
          original_segments: [
            {
              id: "seg_1",
              start_offset_ms: 1000,
              end_offset_ms: 4000,
              speaker_id: "speaker_0",
              text: "Raw ASR fallback segment",
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    // P2-11: Ajv validates 64-char capture_id + 64-char speaker_id dry-run output schemas.
    const ajv = new Ajv({ strict: false, allErrors: true });
    (addFormats as unknown as (instance: Ajv) => void)(ajv);
    const spkSetDef = findCommand(["meetings", "speakers", "set"])!;
    const spkDelDef = findCommand(["meetings", "speakers", "delete"])!;
    const validateSet = ajv.compile(spkSetDef.outputSchema!);
    const validateDel = ajv.compile(spkDelDef.outputSchema!);

    const setDry = await fixture.run([
      "meetings",
      "speakers",
      "set",
      cap64,
      spk64,
      "--display-name",
      "Long Speaker",
      "--dry-run",
      "--json",
    ]);
    expect(setDry.code, setDry.stderr).toBe(0);
    const parsedSetDry = JSON.parse(setDry.stdout) as {
      frozen_diff: { target_id: string };
    };
    expect(parsedSetDry.frozen_diff.target_id).toBe(cap64);
    expect(parsedSetDry.frozen_diff.target_id.length).toBeLessThanOrEqual(128);
    expect(validateSet(parsedSetDry), ajv.errorsText(validateSet.errors)).toBe(
      true,
    );

    const delDry = await fixture.run([
      "meetings",
      "speakers",
      "delete",
      cap64,
      spk64,
      "--dry-run",
      "--json",
    ]);
    expect(delDry.code, delDry.stderr).toBe(0);
    const parsedDelDry = JSON.parse(delDry.stdout) as {
      frozen_diff: { target_id: string };
    };
    expect(parsedDelDry.frozen_diff.target_id).toBe(cap64);
    expect(parsedDelDry.frozen_diff.target_id.length).toBeLessThanOrEqual(128);
    expect(validateDel(parsedDelDry), ajv.errorsText(validateDel.errors)).toBe(
      true,
    );

    // P2-12: Plain-text rendering with --include-original shows both sections (with original_markdown and fallback original_segments).
    const plainWithMd = await fixture.run([
      "meetings",
      "transcript",
      "get",
      "cap_01",
      "--include-original",
    ]);
    expect(plainWithMd.code, plainWithMd.stderr).toBe(0);
    expect(plainWithMd.stdout).toContain("Revised Transcript:");
    expect(plainWithMd.stdout).toContain("Alice: Revised line");
    expect(plainWithMd.stdout).toContain("Original Transcript:");
    expect(plainWithMd.stdout).toContain("Speaker 1: Original markdown line");

    const plainWithSegsOnly = await fixture.run([
      "meetings",
      "transcript",
      "get",
      "cap_01",
      "--include-original",
    ]);
    expect(plainWithSegsOnly.code, plainWithSegsOnly.stderr).toBe(0);
    expect(plainWithSegsOnly.stdout).toContain("Original Transcript:");
    expect(plainWithSegsOnly.stdout).toContain(
      "[00:00:01 - 00:00:04] speaker_0: Raw ASR fallback segment",
    );
  });

  it("R2-P2-5 & R2-P2-6: normalizes original_segments timestamps by base_offset_ms and emits valid leading-hyphen & bounded 409 suggestions", async () => {
    const fixture = createFixture(async (input) => {
      const urlText = requestUrlText(input);
      if (urlText.includes("/api/agent/v1/meetings/transcript?")) {
        return Response.json({
          capture_id: "cap_01",
          revision_version: 1,
          updated_at: "2026-12-29T06:00:00Z",
          base_offset_ms: 3_600_000,
          has_edits: true,
          state_version: "mtrans1:1:1766988000000000000",
          segments: [],
          speakers: [],
          rendered_markdown: "[00:00:01 - 00:00:04] Alice: Revised",
          original_segments: [
            {
              id: "seg_1",
              start_offset_ms: 3_601_000,
              end_offset_ms: 3_604_000,
              speaker_id: "speaker_0",
              text: "Offset-aligned original",
            },
            {
              id: "seg_2",
              start_offset_ms: 3_590_000,
              end_offset_ms: 3_580_000,
              speaker_id: "speaker_0",
              text: "Clamped before base",
            },
            {
              id: "seg_3",
              start_offset_ms: 3_605_000,
              end_offset_ms: 3_602_000,
              speaker_id: "speaker_0",
              text: "Clamped inverted end",
            },
          ],
        });
      }
      if (urlText.endsWith("/api/agent/v1/meetings/speakers/set")) {
        return Response.json(
          {
            error: {
              code: "version_conflict",
              message: "Speaker binding changed",
              request_id: "req_r2_p2_6",
            },
          },
          { status: 409 },
        );
      }
      throw new Error(`Unexpected URL: ${urlText}`);
    });

    // R2-P2-5: base_offset_ms=3600000 shifts 3601000..3604000 -> 00:00:01 - 00:00:04 and clamps negative/inverted ranges.
    const plainRes = await fixture.run([
      "meetings",
      "transcript",
      "get",
      "cap_01",
      "--include-original",
    ]);
    expect(plainRes.code, plainRes.stderr).toBe(0);
    expect(plainRes.stdout).toContain(
      "[00:00:01 - 00:00:04] speaker_0: Offset-aligned original",
    );
    expect(plainRes.stdout).toContain(
      "[00:00:00 - 00:00:00] speaker_0: Clamped before base",
    );
    expect(plainRes.stdout).toContain(
      "[00:00:05 - 00:00:05] speaker_0: Clamped inverted end",
    );

    // R2-P2-6(a): 409 on --display-name=-Director emits --display-name="-Director"
    // and re-running the shell-tokenized suggested command parses cleanly (never exit 2).
    const dashConflict = await fixture.run([
      "meetings",
      "speakers",
      "set",
      "cap_01",
      "speaker_0",
      "--display-name=-Director",
      "--expected-version",
      "mspk1:speaker_0:0123456789abcdef",
      "--json",
    ]);
    expect(dashConflict.code).toBe(3);
    const parsedDashErr = JSON.parse(dashConflict.stderr) as {
      error: { code: string; suggested_command?: string };
    };
    const suggestedDash = parsedDashErr.error.suggested_command ?? "";
    expect(suggestedDash).toBe(
      'teamhub meetings speakers set cap_01 speaker_0 --display-name="-Director" --dry-run --json',
    );

    // Shell-tokenize suggested command (strip leading `teamhub` and POSIX quotes) and run through CLI!
    const shellTokens: string[] = [];
    for (const match of suggestedDash.matchAll(
      /"([^"]*)"|([^\s"]+"[^"]*"[^\s"]*)|(\S+)/gu,
    )) {
      const raw = match[1] ?? match[2] ?? match[3] ?? "";
      shellTokens.push(raw.replace(/"/gu, ""));
    }
    expect(shellTokens[0]).toBe("teamhub");
    const dryFixture = createFixture(async () =>
      Response.json({
        dry_run: true,
        action: "meetings_speaker_set",
        tier: "B",
        requires_confirmation: false,
        affected_count: 1,
        expected_state_version: "mspk1:speaker_0:abcdef0123456789",
        risk_flags: ["metadata_change"],
        frozen_diff: {
          resource_type: "meeting_speaker",
          target_id: "cap_01",
          target_name: "-Director",
          state_before: "unbound",
          state_after: "bound",
          summary: "Bind speaker",
          changes: [],
        },
      }),
    );
    const rerunRes = await dryFixture.run(shellTokens.slice(1));
    expect(rerunRes.code, rerunRes.stderr).toBe(0);

    // 409 on unsanitizable display name (e.g. brackets) replaces only --display-name
    // with "NAME" while preserving valid optional flags and re-parsing cleanly.
    const bracketConflict = await fixture.run([
      "meetings",
      "speakers",
      "set",
      "cap_01",
      "speaker_0",
      "--display-name",
      "Alex [Host]",
      "--wiki-contact-id",
      "contact_1",
      "--contact-document-id",
      "doc_1",
      "--self",
      "--no-save-self-profile",
      "--expected-version",
      "mspk1:speaker_0:0123456789abcdef",
      "--json",
    ]);
    expect(bracketConflict.code).toBe(3);
    const parsedBracketErr = JSON.parse(bracketConflict.stderr) as {
      error: { code: string; suggested_command?: string };
    };
    const suggestedBracket = parsedBracketErr.error.suggested_command ?? "";
    expect(suggestedBracket).toBe(
      'teamhub meetings speakers set cap_01 speaker_0 --display-name "NAME" --wiki-contact-id contact_1 --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json',
    );
    const bracketTokens: string[] = [];
    for (const match of suggestedBracket.matchAll(
      /"([^"]*)"|([^\s"]+"[^"]*"[^\s"]*)|(\S+)/gu,
    )) {
      const raw = match[1] ?? match[2] ?? match[3] ?? "";
      bracketTokens.push(raw.replace(/"/gu, ""));
    }
    expect(bracketTokens[0]).toBe("teamhub");
    const bracketRerunRes = await dryFixture.run(bracketTokens.slice(1));
    expect(bracketRerunRes.code, bracketRerunRes.stderr).toBe(0);

    // R2-P2-1: 409 with leading-hyphen trimmed --wiki-contact-id (" -contact_1 ")
    // omits only --wiki-contact-id (which rejects leading hyphens on replay) while
    // preserving --contact-document-id, --self, and --no-save-self-profile.
    const dashWikiConflict = await fixture.run([
      "meetings",
      "speakers",
      "set",
      "cap_1",
      "speaker_0",
      "--display-name",
      "Alex [Host]",
      "--wiki-contact-id",
      " -contact_1 ",
      "--contact-document-id",
      "doc_1",
      "--self",
      "--no-save-self-profile",
      "--expected-version",
      "mspk1:speaker_0:0123456789abcdef",
      "--json",
    ]);
    expect(dashWikiConflict.code).toBe(3);
    const parsedDashWikiErr = JSON.parse(dashWikiConflict.stderr) as {
      error: { code: string; suggested_command?: string };
    };
    const suggestedDashWiki = parsedDashWikiErr.error.suggested_command ?? "";
    expect(suggestedDashWiki).toBe(
      'teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json',
    );
    const dashWikiTokens: string[] = [];
    for (const match of suggestedDashWiki.matchAll(
      /"([^"]*)"|([^\s"]+"[^"]*"[^\s"]*)|(\S+)/gu,
    )) {
      const raw = match[1] ?? match[2] ?? match[3] ?? "";
      dashWikiTokens.push(raw.replace(/"/gu, ""));
    }
    expect(dashWikiTokens[0]).toBe("teamhub");
    const dashWikiRerunRes = await dryFixture.run(dashWikiTokens.slice(1));
    expect(dashWikiRerunRes.code, dashWikiRerunRes.stderr).toBe(0);

    // R2-P2-2: 409 preserves OpenAPI-valid 121-char and 256-char --wiki-contact-id
    // values when total suggestion length fits within 500 chars and replays cleanly.
    for (const [wikiLen, expectedTotalLen] of [
      [121, 283],
      [256, 418],
    ] as const) {
      const longWiki = "w".repeat(wikiLen);
      const longWikiConflict = await fixture.run([
        "meetings",
        "speakers",
        "set",
        "cap_01",
        "speaker_0",
        "--display-name",
        "Alex [Host]",
        "--wiki-contact-id",
        longWiki,
        "--contact-document-id",
        "doc_1",
        "--self",
        "--no-save-self-profile",
        "--expected-version",
        "mspk1:speaker_0:0123456789abcdef",
        "--json",
      ]);
      expect(longWikiConflict.code, `wikiLen=${wikiLen}`).toBe(3);
      const parsedLongWikiErr = JSON.parse(longWikiConflict.stderr) as {
        error: { code: string; suggested_command?: string };
      };
      const suggestedLongWiki = parsedLongWikiErr.error.suggested_command ?? "";
      expect(suggestedLongWiki, `wikiLen=${wikiLen}`).toBe(
        `teamhub meetings speakers set cap_01 speaker_0 --display-name "NAME" --wiki-contact-id ${longWiki} --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json`,
      );
      expect(suggestedLongWiki.length, `wikiLen=${wikiLen}`).toBe(
        expectedTotalLen,
      );
      const longWikiTokens: string[] = [];
      for (const match of suggestedLongWiki.matchAll(
        /"([^"]*)"|([^\s"]+"[^"]*"[^\s"]*)|(\S+)/gu,
      )) {
        const raw = match[1] ?? match[2] ?? match[3] ?? "";
        longWikiTokens.push(raw.replace(/"/gu, ""));
      }
      expect(longWikiTokens[0]).toBe("teamhub");
      const longWikiRerunRes = await dryFixture.run(longWikiTokens.slice(1));
      expect(longWikiRerunRes.code, longWikiRerunRes.stderr).toBe(0);
    }

    // R2-P2-6(b) & R3-P2-2: Exact 500 / 501 / 509 total-character boundary checks
    // (including the 8-char "teamhub " prefix) using 64-char capture/speaker/doc IDs
    // + 120-char display name + 50/51/59-char wiki contact IDs.
    const cap64 = "c".repeat(64);
    const spk64 = "s".repeat(64);
    const name120 = "N".repeat(120);
    const doc64 = "d".repeat(64);
    const runLongSpeakerConflict = async (wikiLen: number) => {
      const wiki = "w".repeat(wikiLen);
      const res = await fixture.run([
        "meetings",
        "speakers",
        "set",
        cap64,
        spk64,
        "--display-name",
        name120,
        "--wiki-contact-id",
        wiki,
        "--contact-document-id",
        doc64,
        "--self",
        "--no-save-self-profile",
        "--json",
      ]);
      expect(res.code).toBe(3);
      return (
        JSON.parse(res.stderr) as {
          error: { code: string; suggested_command?: string };
        }
      ).error.suggested_command;
    };

    const exact500 = await runLongSpeakerConflict(50);
    expect(exact500).toBe(
      `teamhub meetings speakers set ${cap64} ${spk64} --display-name "${name120}" --wiki-contact-id ${"w".repeat(50)} --contact-document-id ${doc64} --self --no-save-self-profile --dry-run --json`,
    );
    expect(exact500?.length).toBe(500);

    const expectedFallback = `teamhub meetings speakers set ${cap64} ${spk64} --display-name "NAME" --dry-run --json`;
    expect(expectedFallback.length).toBeLessThanOrEqual(500);

    for (const overflowWikiLen of [51, 59, 120]) {
      const suggestion = await runLongSpeakerConflict(overflowWikiLen);
      expect(suggestion, `wikiLen=${overflowWikiLen}`).toBe(expectedFallback);
      expect((suggestion ?? "").length).toBeLessThanOrEqual(500);
    }

    // R3-P2-1: Ajv validates 64-char capture_id + 64-char speaker_id ripple plans
    // using fixed field "effective_speaker" (never colon-containing dynamic keys).
    const ajv = new Ajv({ strict: false, allErrors: true });
    (addFormats as unknown as (instance: Ajv) => void)(ajv);
    const validateSet = ajv.compile(
      findCommand(["meetings", "speakers", "set"])!.outputSchema!,
    );
    const validateDel = ajv.compile(
      findCommand(["meetings", "speakers", "delete"])!.outputSchema!,
    );
    const spkA64 = "a" + "1".repeat(63);
    const spkB64 = "b" + "2".repeat(63);
    const rippleSetPlan = {
      dry_run: true,
      action: "meetings_speaker_set",
      tier: "B",
      requires_confirmation: false,
      affected_count: 1,
      expected_state_version: `mspk1:${spkB64}:absent`,
      risk_flags: ["metadata_change"],
      frozen_diff: {
        resource_type: "meeting_speaker",
        target_id: cap64,
        target_name: "Guest B",
        state_before: "unbound",
        state_after: "bound",
        summary: `Bind speaker ${spkB64} on meeting ${cap64} to "Guest B"`,
        changes: [
          { field: "speaker_id", before: spkB64, after: spkB64 },
          { field: "display_name", before: "(unbound)", after: "Guest B" },
          { field: "is_self", before: "false", after: "true" },
          {
            field: "effective_speaker",
            before: `${spkA64}: display_name="Owner Long", is_self=true, wiki_contact_id=contact_alice`,
            after: `${spkA64}: display_name="Speaker", is_self=false`,
          },
        ],
      },
    };
    expect(validateSet(rippleSetPlan), ajv.errorsText(validateSet.errors)).toBe(
      true,
    );

    const rippleDelPlan = {
      ...rippleSetPlan,
      action: "meetings_speaker_delete",
      expected_state_version: `mspk1:${spkB64}:0123456789abcdef`,
      frozen_diff: {
        ...rippleSetPlan.frozen_diff,
        state_before: "bound",
        state_after: "fallback",
        changes: [
          { field: "speaker_id", before: spkB64, after: spkB64 },
          { field: "display_name", before: "Guest B", after: "Speaker" },
          { field: "is_self", before: "true", after: "false" },
          {
            field: "effective_speaker",
            before: `${spkA64}: display_name="Speaker", is_self=false`,
            after: `${spkA64}: display_name="Owner Long", is_self=true, wiki_contact_id=contact_alice`,
          },
        ],
      },
    };
    expect(validateDel(rippleDelPlan), ajv.errorsText(validateDel.errors)).toBe(
      true,
    );
  });
});
