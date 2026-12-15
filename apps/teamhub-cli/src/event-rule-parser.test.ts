import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { writeCliConfig } from "./test-support/cli-config.js";
import { commandDefinitions, parseDomainCommand } from "./domain-commands.js";
import {
  commandManifest,
  resolveCommandApprovalForArgs,
} from "./command-manifest.js";
import { renderBusinessResult } from "./business-render.js";
import {
  formatEventRuleDsl,
  parseEventRuleDsl,
  parseEventRulesDsl,
} from "./event-rule-parser.js";

describe("event-rule-parser (--on DSL)", () => {
  it("parses quote-aware rules across all wired sources and round-trips cleanly", () => {
    const samples = [
      'github.pr_opened in=Acme/API,acme/web from=me,Alice except=dependabot[bot] contains="release note"',
      "github.labeled in=oldwinter/linger label='Priority: P0' subject=https://github.com/oldwinter/linger/pull/42",
      'linear.issue.create in=ENG project="Platform Core" label=Urgent contains=OOM',
      'linear.assigned in=ENG project="Platform Core" from=alice',
      'linear.mentioned in=ENG subject=ENG-123 contains="review"',
      "linear.issue_moved in=ENG project=core-api label=release",
      'slack.mention in=#ops,C999 from=alice contains="deploy"',
      'slack.message in=#ops subject=1700000000.000100 from=alice except=bot1 contains="incident"',
      "slack.reaction in=#ops on=mine",
      'webhook.call webhook_id=wh_opaque_1234567890abcdef subject=deploy/prod contains="failed"',
      'calendar.updated contains="Design Review"',
      "gmail.new_mail from=boss@example.com except=noreply@example.com",
    ];
    for (const sample of samples) {
      const parsed = parseEventRuleDsl(sample);
      const formatted = formatEventRuleDsl(
        parsed as unknown as Record<string, unknown>,
      );
      const reparsed = parseEventRuleDsl(formatted);
      expect(reparsed).toEqual(parsed);
    }
  });

  it("rejects invalid sources, events, filter pairings, unclosed quotes, and rule counts > 8", () => {
    const invalid = [
      "",
      "discord.message",
      "github.unknown",
      "github.comment from=me",
      "github.comment label=bug",
      "github.comment project=core",
      "slack.mention on=mine",
      "slack.message on=mine",
      "slack.reaction on=other",
      "slack.channel_topic in=#ops",
      "github.comment webhook_id=wh_123",
      "webhook.call from=alice",
      "gmail.new_mail in=inbox",
      'github.comment contains="unclosed',
      "github.comment in=a/b in=c/d",
      "github.comment foo=bar",
      `github.comment contains=${"a".repeat(513)}`,
      `github.comment contains=${"🚀".repeat(513)}`,
    ];
    for (const raw of invalid) {
      expect(() => parseEventRuleDsl(raw), raw).toThrow();
    }
    expect(() => parseEventRulesDsl([])).toThrow();
    expect(() =>
      parseEventRulesDsl(Array.from({ length: 9 }, () => "webhook.call")),
    ).toThrow();
  });

  it("counts Unicode code points (not UTF-16 code units) for 512-char contains limits", () => {
    const emoji512 = "🚀".repeat(512);
    const parsed = parseEventRuleDsl(`github.comment contains=${emoji512}`);
    expect(parsed.contains).toBe(emoji512);
    expect(() =>
      parseEventRuleDsl(`github.comment contains=${"🚀".repeat(513)}`),
    ).toThrow();
  });
});

describe("automation create/update --on CLI & rendering", () => {
  const normalize = async (argv: string[]) => {
    return await parseDomainCommand(argv, {
      cwd: "/ws",
      readInput: async () => "",
    });
  };

  it("accepts repeatable --on on automation create and update (and routine alias)", async () => {
    const created = await normalize([
      "automation",
      "create",
      "--name",
      "PR & Linear Watch",
      "--content",
      "Triage events",
      "--on",
      'github.pr_opened in=oldwinter/linger from=me contains="Wave 3"',
      "--on",
      'linear.issue.create in=ENG project="Automation"',
    ]);
    expect(created.body.input).toMatchObject({
      name: "PR & Linear Watch",
      instruction: "Triage events",
      schedule: {
        kind: "event_listener",
        event_rules: [
          {
            source: "github",
            event: "pr_opened",
            in: ["oldwinter/linger"],
            from: ["me"],
            contains: "Wave 3",
          },
          {
            source: "linear",
            event: "issue_created",
            in: ["eng"],
            project: "Automation",
          },
        ],
      },
    });

    const updated = await normalize([
      "routine",
      "update",
      "routine_1",
      "--on",
      "webhook.call webhook_id=wh_opaque_abcdef0123456789",
      "--enable",
    ]);
    expect(updated.body.input).toMatchObject({
      routine_id: "routine_1",
      enabled: true,
      schedule: {
        kind: "event_listener",
        event_rules: [
          {
            source: "webhook",
            event: "call",
            webhook_id: "wh_opaque_abcdef0123456789",
          },
        ],
      },
    });
    expect(updated.warnings).toBeUndefined();
  });

  it("parses --rrule, external --results-to channel:/linear:, and renders redacted webhook_provisioning", async () => {
    const rruleCreated = await normalize([
      "automation",
      "create",
      "--name",
      "Monthly First Monday",
      "--content",
      "Prepare monthly review",
      "--rrule",
      "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
      "--timezone",
      "America/New_York",
      "--results-to",
      "channel:ext_chan_ops_1",
      "--precheck",
      "test -f .ready",
    ]);
    expect(rruleCreated.body.input).toMatchObject({
      name: "Monthly First Monday",
      instruction: "Prepare monthly review",
      schedule: {
        kind: "rrule",
        rrule: "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
        timezone: "America/New_York",
      },
      results_to_mode: "external_channel",
      results_to_target: "ext_chan_ops_1",
      precheck_command: "test -f .ready",
    });

    const linearDelivery = await normalize([
      "automation",
      "update",
      "routine_1",
      "--results-to",
      "linear:eng-42",
    ]);
    expect(linearDelivery.body.input).toMatchObject({
      routine_id: "routine_1",
      results_to_mode: "linear_issue",
      results_to_target: "ENG-42",
    });

    const backToLocal = await normalize([
      "automation",
      "update",
      "routine_1",
      "--results-to",
      "room",
    ]);
    expect(backToLocal.body.input).toMatchObject({
      routine_id: "routine_1",
      results_to_mode: "room",
      results_to_target: null,
    });

    await expect(
      normalize([
        "automation",
        "create",
        "--name",
        "Bad Mix",
        "--content",
        "Test",
        "--rrule",
        "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
        "--daily",
        "09:00",
      ]),
    ).rejects.toThrow();

    await expect(
      normalize([
        "automation",
        "create",
        "--name",
        "Bad Target",
        "--content",
        "Test",
        "--in",
        "30m",
        "--results-to",
        "linear:not-an-issue",
      ]),
    ).rejects.toThrow();

    const rendered = renderBusinessResult("automation create", {
      routine: {
        id: "routine_1",
        name: "Monthly Review",
        enabled: true,
        schedule: {
          kind: "rrule",
          rrule: "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
          timezone: "America/New_York",
        },
        results_to_mode: "external_channel",
        results_to_target: "ext_chan_ops_1",
        webhook_provisioning: [
          {
            provider: "github",
            target: "acme/linger",
            status: "active",
            hint: "Managed GitHub OAuth webhook registered for acme/linger.",
          },
        ],
        instruction: "Prepare monthly review",
      },
    });
    expect(rendered).toContain(
      "rrule FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0 (America/New_York)",
    );
    expect(rendered).toContain("Results to: external_channel (ext_chan_ops_1)");
    expect(rendered).toContain(
      "Webhook provisioning: github acme/linger -> active",
    );

    // P2-8: Secret-shaped targets and hints are redacted in rendered output.
    const redactedRender = renderBusinessResult("automation show", {
      routine: {
        id: "routine_2",
        name: "Secret Guard",
        enabled: true,
        schedule: {
          kind: "rrule",
          rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
          timezone: "UTC",
        },
        results_to_mode: "external_channel",
        results_to_target: "xoxb-1234567890-secretval",
        webhook_provisioning: [
          {
            provider: "github",
            target: "acme/linger",
            status: "manual_required",
            hint: "Fallback wh_0123456789abcdef /hooks/v1/secret/path",
          },
        ],
        instruction: "Check status",
      },
    });
    expect(redactedRender).not.toContain("xoxb-1234567890-secretval");
    expect(redactedRender).not.toContain("wh_0123456789abcdef");
    expect(redactedRender).not.toContain("/hooks/v1/secret/path");

    // P2-9: CLI --results-to Linear issue key validation matches Go syntax strictly.
    const scopedLinear = await normalize([
      "automation",
      "update",
      "routine_1",
      "--results-to",
      "linear:org_alpha:eng-77",
    ]);
    expect(scopedLinear.body.input).toMatchObject({
      routine_id: "routine_1",
      results_to_mode: "linear_issue",
      results_to_target: "org_alpha:ENG-77",
    });

    const urlLinear = await normalize([
      "automation",
      "update",
      "routine_1",
      "--results-to",
      "linear:https://linear.app/acme/issue/eng-88/fix-bug",
    ]);
    expect(urlLinear.body.input).toMatchObject({
      routine_id: "routine_1",
      results_to_mode: "linear_issue",
      results_to_target: "ENG-88",
    });

    for (const [badTarget, secretFragment] of [
      ["linear:TEAM_BAD-1", "TEAM_BAD-1"],
      ["linear:ABCDEFGHIJKLMNOPQ-1", "ABCDEFGHIJKLMNOPQ-1"],
      ["linear:ENG-0", "ENG-0"],
      ["channel:xoxb-1234567890-secret", "xoxb-1234567890"],
      ["channel:foo/bar", "foo/bar"],
      ["linear:lin_api_secret_token_987654", "lin_api_secret"],
      ["linear:ws1:lin_api_secret_token_987654", "lin_api_secret"],
      ["https://hooks.slack.com/services/T1/B2/SECRETTOKEN", "hooks.slack.com"],
    ] as const) {
      let caught: unknown;
      try {
        await normalize([
          "automation",
          "update",
          "routine_1",
          "--results-to",
          badTarget,
        ]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      const rendered = JSON.stringify(caught);
      expect(rendered).toContain("[redacted]");
      expect(rendered).not.toContain(secretFragment);
    }
  });

  it("accepts 512 emoji in contains through Zod validation and rejects 513 emoji", async () => {
    const emoji512 = "🚀".repeat(512);
    const ok = await normalize([
      "automation",
      "create",
      "--name",
      "Emoji Listener",
      "--content",
      "Check emoji matches",
      "--on",
      `github.comment in=oldwinter/linger contains=${emoji512}`,
    ]);
    expect(ok.body.input).toMatchObject({
      schedule: {
        kind: "event_listener",
        event_rules: [
          {
            source: "github",
            event: "comment",
            contains: emoji512,
          },
        ],
      },
    });

    const emoji513 = "🚀".repeat(513);
    await expect(
      normalize([
        "automation",
        "create",
        "--name",
        "Emoji Too Long",
        "--content",
        "Check emoji limit",
        "--schedule",
        JSON.stringify({
          kind: "event_listener",
          event_rules: [
            {
              source: "github",
              event: "comment",
              contains: emoji513,
            },
          ],
        }),
      ]),
    ).rejects.toThrow();
  });

  it("rejects combining event_listener (--on or --schedule) with --precheck, while allowing --no-precheck on update", async () => {
    await expect(
      normalize([
        "automation",
        "create",
        "--name",
        "Bad Precheck",
        "--content",
        "Triage",
        "--on",
        "github.ci_failed in=oldwinter/linger",
        "--precheck",
        "echo ok",
      ]),
    ).rejects.toThrow(/--precheck/);

    await expect(
      normalize([
        "automation",
        "update",
        "routine_1",
        "--on",
        "github.ci_failed in=oldwinter/linger",
        "--precheck",
        "echo ok",
      ]),
    ).rejects.toThrow(/--precheck/);

    await expect(
      normalize([
        "automation",
        "create",
        "--name",
        "Bad JSON Precheck",
        "--content",
        "Triage",
        "--schedule",
        JSON.stringify({
          kind: "event_listener",
          event_rules: [{ source: "webhook", event: "call" }],
        }),
        "--precheck",
        "echo ok",
      ]),
    ).rejects.toThrow(/--precheck/);

    const cleared = await normalize([
      "automation",
      "update",
      "routine_1",
      "--on",
      "github.ci_failed in=oldwinter/linger",
      "--no-precheck",
    ]);
    expect(cleared.body.input).toMatchObject({
      routine_id: "routine_1",
      precheck_command: null,
      schedule: { kind: "event_listener" },
    });
  });

  it("preserves deprecated bare --on as --enable alias on update while parsing --on <rule> as event rules", async () => {
    const bareAtEnd = await normalize([
      "automation",
      "update",
      "routine_1",
      "--on",
    ]);
    expect(bareAtEnd.body.input).toEqual({
      routine_id: "routine_1",
      enabled: true,
    });
    expect(bareAtEnd.warnings?.[0]).toContain("--enable");

    const bareBeforeFlag = await normalize([
      "routine",
      "update",
      "routine_1",
      "--on",
      "--name",
      "Renamed Routine",
    ]);
    expect(bareBeforeFlag.body.input).toEqual({
      routine_id: "routine_1",
      name: "Renamed Routine",
      enabled: true,
    });
    expect(bareBeforeFlag.warnings?.[0]).toContain("--enable");

    // P2-R2-6: Bare --on written BEFORE the sole positional routine ID must
    // preserve the routine ID as positional instead of swallowing it as a rule.
    const bareBeforeId = await normalize([
      "automation",
      "update",
      "--on",
      "routine_1",
    ]);
    expect(bareBeforeId.body.input).toEqual({
      routine_id: "routine_1",
      enabled: true,
    });
    expect(bareBeforeId.warnings?.[0]).toContain("--enable");

    const bareBeforeIdWithOtherFlag = await normalize([
      "routine",
      "update",
      "--on",
      "routine_1",
      "--name",
      "Renamed Before ID",
      "--expected-revision",
      "5",
    ]);
    expect(bareBeforeIdWithOtherFlag.body.input).toEqual({
      routine_id: "routine_1",
      name: "Renamed Before ID",
      enabled: true,
      expected_revision: 5,
    });
    expect(bareBeforeIdWithOtherFlag.warnings?.[0]).toContain("--enable");

    const flagThenBareBeforeId = await normalize([
      "automation",
      "update",
      "--name",
      "Flag First",
      "--on",
      "routine_1",
    ]);
    expect(flagThenBareBeforeId.body.input).toEqual({
      routine_id: "routine_1",
      name: "Flag First",
      enabled: true,
    });
    expect(flagThenBareBeforeId.warnings?.[0]).toContain("--enable");

    // Rule-shaped --on BEFORE or AFTER the routine ID continues to parse as event_listener rules.
    const ruleBeforeId = await normalize([
      "automation",
      "update",
      "--on",
      "github.pr_opened in=acme/app",
      "routine_1",
    ]);
    expect(ruleBeforeId.body.input).toEqual({
      routine_id: "routine_1",
      schedule: {
        kind: "event_listener",
        event_rules: [
          { source: "github", event: "pr_opened", in: ["acme/app"] },
        ],
      },
    });
    expect(ruleBeforeId.warnings).toBeUndefined();

    const multiRulesBeforeId = await normalize([
      "automation",
      "update",
      "--on",
      "webhook.call",
      "--on",
      "linear.issue_created in=ENG",
      "routine_1",
    ]);
    expect(multiRulesBeforeId.body.input).toEqual({
      routine_id: "routine_1",
      schedule: {
        kind: "event_listener",
        event_rules: [
          { source: "webhook", event: "call" },
          { source: "linear", event: "issue_created", in: ["eng"] },
        ],
      },
    });
    expect(multiRulesBeforeId.warnings).toBeUndefined();

    const ruleAfterId = await normalize([
      "automation",
      "update",
      "routine_1",
      "--on",
      "github.pr_opened in=acme/app",
    ]);
    expect(ruleAfterId.body.input).toEqual(ruleBeforeId.body.input);
    expect(ruleAfterId.warnings).toBeUndefined();

    for (const conflict of [
      ["automation", "update", "routine_1", "--on", "--off"],
      ["automation", "update", "routine_1", "--on", "--enable"],
      ["automation", "update", "routine_1", "--on", "--on", "webhook.call"],
      ["automation", "update", "routine_1", "--on", "--on"],
      ["automation", "update", "--on", "routine_1", "--off"],
      ["automation", "update", "--on", "routine_1", "--enable"],
      ["automation", "update", "--on", "routine_1", "--on", "webhook.call"],
      ["automation", "update", "routine_1", "--on", "notarule"],
      ["automation", "update", "--on", "notarule", "routine_1"],
      ["automation", "update", "--on", "webhook.call"],
    ]) {
      await expect(normalize(conflict), conflict.join(" ")).rejects.toThrow();
    }

    const root = await mkdtemp(path.join(tmpdir(), "teamhub-bare-on-cli-"));
    try {
      const env = writeCliConfig(root, {
        url: "http://teamhub.test",
        token: "tok_test",
        scope: { kind: "room", id: "room_1" },
      });
      const stdout: string[] = [];
      const stderr: string[] = [];
      const calls: { url: string; body: unknown }[] = [];
      const exitCode = await runCli(
        [
          "automation",
          "update",
          "routine_1",
          "--on",
          "--expected-revision",
          "3",
        ],
        {
          cwd: root,
          env,
          stdout: (chunk) => {
            stdout.push(chunk);
          },
          stderr: (chunk) => {
            stderr.push(chunk);
          },
          fetch: async (input, init) => {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url;
            const body: unknown =
              typeof init?.body === "string"
                ? JSON.parse(init.body)
                : undefined;
            calls.push({ url, body });
            return new Response(
              JSON.stringify({
                routine: {
                  id: "routine_1",
                  name: "Standup",
                  enabled: true,
                  revision: 4,
                  instruction: "Run standup",
                  schedule: { kind: "daily", time: "09:00", timezone: "UTC" },
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        },
      );
      expect(exitCode, stderr.join("")).toBe(0);
      expect(stderr.join("")).toContain("--enable");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.body).toMatchObject({
        routine_id: "routine_1",
        enabled: true,
        expected_revision: 3,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects mixing --on with schedule or once_wait flags", async () => {
    const badCombos = [
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--daily",
        "09:00",
        "--timezone",
        "UTC",
      ],
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--weekly",
        "09:00",
        "--weekday",
        "monday",
        "--timezone",
        "UTC",
      ],
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--cron",
        "0 9 * * *",
      ],
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--every-minutes",
        "30",
      ],
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--at",
        "2026-12-20T09:00:00Z",
      ],
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--in",
        "30m",
      ],
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--wait-source",
        "github",
        "--wait-key",
        "a/b#1",
      ],
      [
        "automation",
        "create",
        "--name",
        "Bad",
        "--content",
        "x",
        "--on",
        "webhook.call",
        "--for",
        "2h",
      ],
    ];
    for (const argv of badCombos) {
      await expect(normalize(argv), argv.join(" ")).rejects.toThrow();
    }
  });

  it("renders event_listener rules in show/list and folded_event_count in runs", () => {
    const routine = {
      id: "routine_evt_1",
      name: "CI & PR Listener",
      enabled: true,
      instruction: "Inspect failures.",
      schedule: {
        kind: "event_listener",
        event_rules: [
          { source: "github", event: "ci_failed", in: ["oldwinter/linger"] },
          {
            source: "github",
            event: "pr_opened",
            in: ["oldwinter/linger"],
            from: ["me"],
          },
        ],
      },
    };
    const listed = renderBusinessResult("automation list", {
      routines: [routine],
    });
    expect(listed).toContain(
      "on github.ci_failed in=oldwinter/linger | github.pr_opened in=oldwinter/linger from=me",
    );

    const shown = renderBusinessResult("automation show", { routine });
    expect(shown).toContain("Event rule: github.ci_failed in=oldwinter/linger");
    expect(shown).toContain(
      "Event rule: github.pr_opened in=oldwinter/linger from=me",
    );

    const runsCmd = commandDefinitions.find(
      (c) => c.command.join(" ") === "automation runs",
    )!;
    const renderedRuns = runsCmd.render!({
      runs: [
        {
          id: "rrun_1",
          status: "running",
          trigger_kind: "event_listener",
          started_at: "2026-12-15T00:00:00Z",
          folded_event_count: 3,
          summary: "folded #3 github.comment oldwinter/linger#42",
        },
      ],
      has_more: false,
    });
    expect(renderedRuns).toContain("event_listener (+3 folded)");
  });

  it("keeps --precheck in judge_flags on automation/routine create/update and keeps webhook writes judged", () => {
    const manifest = commandManifest();
    const byKey = new Map(
      manifest.commands.map((c) => [c.command.join(" "), c]),
    );
    for (const key of [
      "automation create",
      "automation update",
      "routine create",
      "routine update",
    ]) {
      expect(byKey.get(key)?.approval).toBe("allow");
      expect(byKey.get(key)?.judge_flags).toContain("--precheck");
    }
    for (const key of [
      "webhook create",
      "webhook update",
      "webhook delete",
      "webhook rotate-secret",
    ]) {
      expect(byKey.get(key)?.approval).toBe("judge");
    }

    const createDef = commandDefinitions.find(
      (c) => c.command.join(" ") === "automation create",
    )!;
    expect(
      resolveCommandApprovalForArgs(createDef, [
        "--name",
        "CI Watcher",
        "--on",
        "github.ci_failed in=oldwinter/linger",
        "--content",
        "Triage",
      ]),
    ).toBe("allow");
    expect(
      resolveCommandApprovalForArgs(createDef, [
        "--name",
        "CI Watcher",
        "--on",
        "github.ci_failed in=oldwinter/linger",
        "--content",
        "Triage",
        "--precheck",
        "git status",
      ]),
    ).toBe("judge");
  });
});
