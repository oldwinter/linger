import { describe, expect, it } from "vitest";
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
      'linear.issue.create in=ENG project="Platform Core" contains=OOM',
      "slack.reaction in=#ops,C999 on=mine",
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
      "slack.reaction on=other",
      "github.comment webhook_id=wh_123",
      "webhook.call from=alice",
      "gmail.new_mail in=inbox",
      'github.comment contains="unclosed',
      "github.comment in=a/b in=c/d",
      "github.comment foo=bar",
      `github.comment contains=${"a".repeat(513)}`,
    ];
    for (const raw of invalid) {
      expect(() => parseEventRuleDsl(raw), raw).toThrow();
    }
    expect(() => parseEventRulesDsl([])).toThrow();
    expect(() =>
      parseEventRulesDsl(Array.from({ length: 9 }, () => "webhook.call")),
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
