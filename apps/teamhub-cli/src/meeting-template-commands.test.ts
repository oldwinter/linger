import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import { formatCommandError } from "./command-errors.js";
import { commandDefinitions, findCommand } from "./domain-commands.js";
import { DRY_RUN_SUPPORTED_COMMANDS } from "./dry-run-contract.js";
import { CliError } from "./errors.js";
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
  const cwd = mkdtempSync(path.join(tmpdir(), "teamhub-mtpl-cwd-"));
  const cfgDir = mkdtempSync(path.join(tmpdir(), "teamhub-mtpl-cfg-"));
  tempDirs.push(cwd, cfgDir);
  const env = writeCliConfig(cfgDir, {
    url: "https://teamhub.test",
    token: "th_agent_mtpl_fixture_token_12345",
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
  return { fetcher, run };
}

describe("Anarlog Meeting Workspace Slice 2 CLI commands (P0-5b)", () => {
  it("registers all 9 commands with exact tiers, approvals, dry-run wiring, and task-context guards", () => {
    const specs: ReadonlyArray<{
      readonly cmd: readonly string[];
      readonly tier: "A" | "B" | "C";
      readonly readOnly: boolean;
      readonly operationId: boolean;
      readonly approval?: "allow" | "confirm";
    }> = [
      {
        cmd: ["meetings", "preferences", "get"],
        tier: "A",
        readOnly: true,
        operationId: false,
      },
      {
        cmd: ["meetings", "preferences", "set"],
        tier: "B",
        readOnly: false,
        operationId: true,
        approval: "allow",
      },
      {
        cmd: ["meetings", "templates", "list"],
        tier: "A",
        readOnly: true,
        operationId: false,
      },
      {
        cmd: ["meetings", "templates", "create"],
        tier: "B",
        readOnly: false,
        operationId: true,
        approval: "allow",
      },
      {
        cmd: ["meetings", "templates", "update"],
        tier: "B",
        readOnly: false,
        operationId: true,
        approval: "allow",
      },
      {
        cmd: ["meetings", "templates", "delete"],
        tier: "C",
        readOnly: false,
        operationId: true,
        approval: "confirm",
      },
      {
        cmd: ["meetings", "templates", "favorite"],
        tier: "B",
        readOnly: false,
        operationId: true,
        approval: "allow",
      },
      {
        cmd: ["meetings", "series-defaults", "set"],
        tier: "B",
        readOnly: false,
        operationId: true,
        approval: "allow",
      },
      {
        cmd: ["meetings", "series-defaults", "delete"],
        tier: "B",
        readOnly: false,
        operationId: true,
        approval: "allow",
      },
    ];
    const ajv = new Ajv({ strict: false, allErrors: true });
    (addFormats as unknown as (instance: Ajv) => void)(ajv);

    for (const spec of specs) {
      const def = findCommand(spec.cmd);
      expect(def, spec.cmd.join(" ")).toBeDefined();
      expect(def?.tier).toBe(spec.tier);
      expect(def?.readOnly).toBe(spec.readOnly);
      expect(def?.operationId).toBe(spec.operationId);
      if (spec.approval) {
        expect(def?.approval).toBe(spec.approval);
      }
      expect(def?.unavailableInTask).toBeTruthy();
      expect(Object.hasOwn(def?.options ?? {}, "--room")).toBe(false);
      expect(DRY_RUN_SUPPORTED_COMMANDS.has(spec.cmd.join(" "))).toBe(
        !spec.readOnly,
      );
      expect(() => ajv.compile(def!.inputSchema!)).not.toThrow();
      expect(() => ajv.compile(def!.outputSchema!)).not.toThrow();
    }
    expect(
      commandDefinitions.filter((d) => d.command[0] === "meetings").length,
    ).toBe(18);
  });

  it("executes meetings preferences get/set with flags, dry-run, expected-version, and operation-id", async () => {
    const seenBodies: Array<Record<string, unknown>> = [];
    const seenOpHeaders: Array<string | null> = [];
    const fixture = createFixture(async (url, init) => {
      const urlText = requestUrlText(url);
      expect(urlText).toBe(
        "https://teamhub.test/api/agent/v1/meetings/preferences",
      );
      if ((init?.method ?? "GET") === "GET") {
        return Response.json({
          auto_summarize_meetings: true,
          default_template_id: "auto",
          default_length_mode: "standard",
          auto_format_preference: {
            instructions: "Highlight action items.",
            variables: ["meeting_title"],
          },
          self_speaker_profile: {
            display_name: "Alice",
            default_speaker_id: "speaker_0",
          },
          allowed_template_variables: ["meeting_title", "attendees"],
          updated_at: "2026-12-30T08:00:00Z",
          state_version: "mpref1:0123456789abcdef",
        });
      }
      const body = readJsonBody(init);
      seenBodies.push(body);
      seenOpHeaders.push(
        url instanceof Request
          ? url.headers.get("x-teamhub-operation-id")
          : new Headers(init?.headers).get("x-teamhub-operation-id"),
      );
      if (body.dry_run === true) {
        return Response.json({
          dry_run: true,
          action: "meetings_preferences_set",
          tier: "B",
          requires_confirmation: false,
          affected_count: 1,
          expected_state_version: "mpref1:0123456789abcdef",
          risk_flags: ["metadata_change"],
          frozen_diff: {
            resource_type: "meeting_workspace_preferences",
            target_id: "ten_1",
            summary: "Update Meeting Workspace preferences",
            changes: [
              {
                field: "auto_summarize_meetings",
                before: "true",
                after: "false",
              },
            ],
          },
        });
      }
      return Response.json({
        auto_summarize_meetings: body.auto_summarize_meetings ?? true,
        default_template_id: body.default_template_id ?? "auto",
        default_length_mode: body.default_length_mode ?? "standard",
        auto_format_preference: body.auto_format_preference ?? {
          instructions: "",
          variables: [],
        },
        allowed_template_variables: ["meeting_title", "attendees"],
        updated_at: "2026-12-30T08:05:00Z",
        state_version: "mpref1:fedcba9876543210",
      });
    });

    const getRes = await fixture.run(["meetings", "preferences", "get"]);
    expect(getRes.code).toBe(0);
    expect(getRes.stderr).toBe("");
    expect(getRes.stdout).toContain("default_template=auto");
    expect(getRes.stdout).toContain("mpref1:0123456789abcdef");

    const dryRes = await fixture.run([
      "meetings",
      "preferences",
      "set",
      "--no-auto-summarize",
      "--default-template",
      "decisions_actions",
      "--default-length",
      "concise",
      "--auto-format-instructions",
      "Focus on {{meeting_title}}",
      "--auto-format-variables",
      "meeting_title,attendees",
      "--self-display-name",
      "Alice Chen",
      "--self-speaker-id",
      "speaker_0",
      "--dry-run",
    ]);
    expect(dryRes.code).toBe(0);
    expect(dryRes.stdout).toContain("Dry-run plan");
    expect(seenBodies[0]).toMatchObject({
      auto_summarize_meetings: false,
      default_template_id: "decisions_actions",
      default_length_mode: "concise",
      auto_format_preference: {
        instructions: "Focus on {{meeting_title}}",
        variables: ["meeting_title", "attendees"],
      },
      self_speaker_profile: {
        display_name: "Alice Chen",
        default_speaker_id: "speaker_0",
      },
      dry_run: true,
    });

    const clearRes = await fixture.run([
      "meetings",
      "preferences",
      "set",
      "--clear-self-speaker-profile",
      "--expected-version",
      "mpref1:0123456789abcdef",
      "--operation-id",
      "op_pref_clear_1",
      "--json",
    ]);
    expect(clearRes.code).toBe(0);
    expect(seenOpHeaders[1]).toBe("op_pref_clear_1");
    expect(seenBodies[1]).toMatchObject({
      clear_self_speaker_profile: true,
      expected_state_version: "mpref1:0123456789abcdef",
      operation_id: "op_pref_clear_1",
    });

    // Local validation failures hit zero HTTP calls.
    const callsBefore = fixture.fetcher.mock.calls.length;
    for (const badArgs of [
      ["meetings", "preferences", "set"],
      [
        "meetings",
        "preferences",
        "set",
        "--auto-summarize",
        "--no-auto-summarize",
      ],
      [
        "meetings",
        "preferences",
        "set",
        "--clear-self-speaker-profile",
        "--self-display-name",
        "Alice",
      ],
      [
        "meetings",
        "preferences",
        "set",
        "--auto-format-variables",
        "meeting_title",
      ],
      [
        "meetings",
        "preferences",
        "set",
        "--auto-format-instructions",
        "Hi",
        "--auto-format-variables",
        "unknown_var",
      ],
      ["meetings", "preferences", "set", "--default-length", "huge"],
    ]) {
      const res = await fixture.run(badArgs);
      expect(res.code, badArgs.join(" ")).toBe(2);
    }
    expect(fixture.fetcher.mock.calls.length).toBe(callsBefore);
  });

  it("executes meetings templates list/create/update/favorite/delete (Tier C exit code 6) and series-defaults set/delete", async () => {
    const requests: Array<{
      method: string;
      url: string;
      body: Record<string, unknown>;
    }> = [];
    const fixture = createFixture(async (url, init) => {
      const urlText = requestUrlText(url);
      const method = init?.method ?? "GET";
      const body = readJsonBody(init);
      requests.push({ method, url: urlText, body });

      if (
        urlText.endsWith("/api/agent/v1/meetings/templates") &&
        method === "GET"
      ) {
        return Response.json({
          items: [
            {
              id: "auto",
              slug: "auto",
              is_builtin: true,
              is_favorite: false,
              name: { en: "Auto", zh_cn: "Auto" },
              description: { en: "Auto structure", zh_cn: "" },
              sections: [],
              prompt_instructions: "",
              allowed_variables: ["meeting_title"],
              default_length_mode: "standard",
              state_version: "mtpl1:auto:0123456789abcdef",
            },
          ],
          series_defaults: [
            {
              calendar_series_id: "cal:weekly@example.com",
              template_id: "auto",
              length_mode: "concise",
              updated_at: "2026-12-30T08:00:00Z",
              state_version: "mser1:0123456789ab:0123456789abcdef",
            },
          ],
          allowed_template_variables: ["meeting_title"],
          state_version: "mtpls1:0123456789abcdef",
        });
      }
      if (
        urlText.endsWith("/api/agent/v1/meetings/templates") &&
        method === "POST"
      ) {
        return Response.json(
          {
            id: "mstpl_new_1",
            slug: body.slug,
            is_builtin: false,
            is_favorite: body.is_favorite === true,
            name: { en: body.name_en, zh_cn: "" },
            description: { en: "", zh_cn: "" },
            sections: body.sections ?? [],
            prompt_instructions: body.prompt_instructions ?? "",
            allowed_variables: body.allowed_variables ?? [],
            default_length_mode: body.default_length_mode ?? "standard",
            state_version: "mtpl1:mstpl_new_1:0123456789abcdef",
          },
          { status: 201 },
        );
      }
      if (
        urlText.endsWith("/api/agent/v1/meetings/templates/mstpl_new_1") &&
        method === "PATCH"
      ) {
        return Response.json({
          id: "mstpl_new_1",
          slug: "weekly_sync",
          is_builtin: false,
          is_favorite: false,
          name: { en: body.name_en ?? "Weekly Sync", zh_cn: "" },
          description: { en: "", zh_cn: "" },
          sections: [],
          prompt_instructions: "",
          allowed_variables: [],
          default_length_mode: body.default_length_mode ?? "detailed",
          state_version: "mtpl1:mstpl_new_1:fedcba9876543210",
        });
      }
      if (
        urlText.endsWith("/api/agent/v1/meetings/templates/one_on_one/favorite")
      ) {
        return Response.json({
          id: "one_on_one",
          slug: "one_on_one",
          is_builtin: true,
          is_favorite: body.is_favorite === true,
          name: { en: "1:1", zh_cn: "" },
          description: { en: "", zh_cn: "" },
          sections: [],
          prompt_instructions: "",
          allowed_variables: [],
          default_length_mode: "standard",
          state_version: "mtpl1:one_on_one:fedcba9876543210",
        });
      }
      if (
        urlText.endsWith("/api/agent/v1/meetings/templates/mstpl_new_1") &&
        method === "DELETE"
      ) {
        if (body.dry_run === true) {
          return Response.json({
            dry_run: true,
            action: "meetings_templates_delete",
            tier: "C",
            requires_confirmation: true,
            affected_count: 2,
            expected_state_version: "mtpl1:mstpl_new_1:fedcba9876543210",
            risk_flags: [
              "destructive",
              "irreversible",
              "confirmation_required",
            ],
            frozen_diff: {
              resource_type: "meeting_summary_template",
              target_id: "mstpl_new_1",
              summary: "Permanently delete custom template mstpl_new_1",
              changes: [
                {
                  field: "template_id",
                  before: "mstpl_new_1",
                  after: "(deleted)",
                },
              ],
            },
          });
        }
        return Response.json({
          status: "pending_confirmation",
          approval_request_id: "dec_tpl_del_1",
          room_id: "room_one",
          message_id: "msg_tpl_del_1",
          expires_at: "2026-12-30T08:15:00Z",
          action_code: "meetings.templates.delete",
          action_summary: "Permanently delete custom template mstpl_new_1",
        });
      }
      if (urlText.includes("/api/agent/v1/meetings/series-defaults/")) {
        if (method === "DELETE") {
          return Response.json({
            calendar_series_id: "cal:weekly@example.com",
            deleted: true,
          });
        }
        return Response.json({
          calendar_series_id: "cal:weekly@example.com",
          template_id: body.template_id,
          length_mode: body.length_mode ?? "concise",
          updated_at: "2026-12-30T08:05:00Z",
          state_version: "mser1:0123456789ab:fedcba9876543210",
        });
      }
      throw new Error(`Unexpected request: ${method} ${urlText}`);
    });

    const listRes = await fixture.run(["meetings", "templates", "list"]);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).toContain(
      "Meeting Summary Templates (1 templates, 1 series defaults)",
    );
    expect(listRes.stdout).toContain("cal:weekly@example.com");

    const createRes = await fixture.run([
      "meetings",
      "templates",
      "create",
      "--slug",
      "weekly_sync",
      "--name-en",
      "Weekly Sync",
      "--sections-json",
      '[{"key":"decisions","heading_en":"Decisions","guidance":"Capture owners"}]',
      "--prompt",
      "Use {{meeting_title}}",
      "--allowed-variables",
      "meeting_title",
      "--default-length",
      "concise",
      "--favorite",
    ]);
    expect(createRes.code).toBe(0);
    expect(createRes.stdout).toContain(
      "Meeting Summary Template mstpl_new_1 (slug=weekly_sync, custom",
    );
    expect(requests.at(-1)?.body).toMatchObject({
      slug: "weekly_sync",
      name_en: "Weekly Sync",
      sections: [
        {
          key: "decisions",
          heading_en: "Decisions",
          guidance: "Capture owners",
        },
      ],
      allowed_variables: ["meeting_title"],
      default_length_mode: "concise",
      is_favorite: true,
    });

    const updRes = await fixture.run([
      "meetings",
      "templates",
      "update",
      "mstpl_new_1",
      "--name-en",
      "Weekly Sync v2",
      "--default-length",
      "detailed",
      "--expected-version",
      "mtpl1:mstpl_new_1:0123456789abcdef",
    ]);
    expect(updRes.code).toBe(0);
    expect(updRes.stdout).toContain(
      "Meeting Summary Template mstpl_new_1 (slug=weekly_sync, custom, length=detailed)",
    );

    const favRes = await fixture.run([
      "meetings",
      "templates",
      "favorite",
      "one_on_one",
      "--favorite",
    ]);
    expect(favRes.code).toBe(0);
    expect(favRes.stdout).toContain(
      "Meeting Summary Template one_on_one (slug=one_on_one, builtin, length=standard) [favorite]",
    );

    // Tier C delete --dry-run exits 0 without confirmation receipt.
    const delDryRes = await fixture.run([
      "meetings",
      "templates",
      "delete",
      "mstpl_new_1",
      "--dry-run",
    ]);
    expect(delDryRes.code).toBe(0);
    expect(delDryRes.stderr).toBe("");
    expect(delDryRes.stdout).toContain("Dry-run plan");

    // Tier C delete real call exits with code 6, prints 7-field receipt to stdout, and keeps stderr empty!
    const delCardRes = await fixture.run([
      "meetings",
      "templates",
      "delete",
      "mstpl_new_1",
      "--rationale",
      "Retired quarterly format",
      "--operation-id",
      "op_del_tpl_1",
      "--json",
    ]);
    expect(delCardRes.code).toBe(6);
    expect(delCardRes.stderr).toBe("");
    expect(JSON.parse(delCardRes.stdout)).toEqual({
      status: "pending_confirmation",
      approval_request_id: "dec_tpl_del_1",
      room_id: "room_one",
      message_id: "msg_tpl_del_1",
      expires_at: "2026-12-30T08:15:00Z",
      action_code: "meetings.templates.delete",
      action_summary: "Permanently delete custom template mstpl_new_1",
    });

    const serSetRes = await fixture.run([
      "meetings",
      "series-defaults",
      "set",
      "cal:weekly@example.com",
      "--template",
      "decisions_actions",
      "--length",
      "concise",
    ]);
    expect(serSetRes.code).toBe(0);
    expect(serSetRes.stdout).toContain("cal:weekly@example.com");

    const serDelRes = await fixture.run([
      "meetings",
      "series-defaults",
      "delete",
      "cal:weekly@example.com",
      "--operation-id",
      "op_ser_del_1",
    ]);
    expect(serDelRes.code).toBe(0);
    expect(serDelRes.stdout).toContain(
      "Removed recurring series default override for cal:weekly@example.com",
    );

    // Local validation rejections incur zero extra HTTP calls.
    const callsBefore = fixture.fetcher.mock.calls.length;
    for (const badArgs of [
      [
        "meetings",
        "templates",
        "create",
        "--slug",
        "bad/slug",
        "--name-en",
        "X",
      ],
      [
        "meetings",
        "templates",
        "create",
        "--slug",
        "ok_slug",
        "--name-en",
        "X",
        "--sections-json",
        '[{"key":"k","heading_en":"H","unknown":"bad"}]',
      ],
      ["meetings", "templates", "update", "mstpl_new_1"],
      [
        "meetings",
        "templates",
        "update",
        "mstpl_new_1",
        "--favorite",
        "--no-favorite",
      ],
      ["meetings", "templates", "favorite", "one_on_one"],
      [
        "meetings",
        "templates",
        "favorite",
        "one_on_one",
        "--favorite",
        "--no-favorite",
      ],
      ["meetings", "series-defaults", "set", "../escape", "--template", "auto"],
      ["meetings", "series-defaults", "delete", "bad..series"],
    ]) {
      const res = await fixture.run(badArgs);
      expect(res.code, badArgs.join(" ")).toBe(2);
    }
    expect(fixture.fetcher.mock.calls.length).toBe(callsBefore);
  });

  it("formats safe version_conflict recovery suggestions for all 7 P0-5b write commands", () => {
    const err = new CliError(
      "version_conflict",
      "stale state",
      { http_status: 409 },
      "remote",
    );
    expect(
      formatCommandError(err, { command: "meetings preferences set" })
        .suggested_command,
    ).toBe("teamhub meetings preferences get --json");
    expect(
      formatCommandError(err, { command: "meetings templates create" })
        .suggested_command,
    ).toBe("teamhub meetings templates list --json");
    expect(
      formatCommandError(err, { command: "meetings templates update" })
        .suggested_command,
    ).toBe("teamhub meetings templates list --json");
    expect(
      formatCommandError(err, {
        command: "meetings templates delete",
        input: { template_id: "mstpl_01" },
      }).suggested_command,
    ).toBe("teamhub meetings templates delete mstpl_01 --dry-run --json");
    expect(
      formatCommandError(err, {
        command: "meetings templates delete",
        input: { template_id: "bad id; rm -rf" },
      }).suggested_command,
    ).toBe("teamhub meetings templates list --json");
    expect(
      formatCommandError(err, {
        command: "meetings templates favorite",
        input: { template_id: "one_on_one", is_favorite: false },
      }).suggested_command,
    ).toBe(
      "teamhub meetings templates favorite one_on_one --no-favorite --dry-run --json",
    );
    expect(
      formatCommandError(err, {
        command: "meetings series-defaults set",
        input: { calendar_series_id: "cal_1" },
      }).suggested_command,
    ).toBe("teamhub meetings templates list --json");
    expect(
      formatCommandError(err, {
        command: "meetings series-defaults delete",
        input: { calendar_series_id: "cal_weekly_eng" },
      }).suggested_command,
    ).toBe(
      "teamhub meetings series-defaults delete cal_weekly_eng --dry-run --json",
    );
    expect(
      formatCommandError(err, {
        command: "meetings series-defaults delete",
        input: { calendar_series_id: "../bad" },
      }).suggested_command,
    ).toBe("teamhub meetings templates list --json");
  });
});
