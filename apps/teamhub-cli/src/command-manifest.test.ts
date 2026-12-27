import { describe, expect, it } from "vitest";

import { connectorWriteApproval } from "./connector-approval.js";
import {
  commandManifest,
  explicitCommandJudgeFlags,
  explicitNonReadOnlyCommandApprovals,
  resolveCommandApproval,
  resolveCommandApprovalForArgs,
  resolveCommandJudgeFlags,
} from "./command-manifest.js";
import { commandDefinitions } from "./domain-commands.js";

describe("command manifest", () => {
  const manifest = commandManifest();
  const find = (...command: string[]) =>
    manifest.commands.find(
      (entry) => entry.command.join(" ") === command.join(" "),
    );

  it("lists every command once", () => {
    const keys = manifest.commands.map((entry) => entry.command.join(" "));
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.length).toBeGreaterThan(90);
  });

  it("classifies TeamHub, connector, and generic app commands", () => {
    expect(find("message", "send")?.approval).toBe("allow");
    // A question card waits for no one, so hosts never review it.
    expect(find("message", "ask-user")?.approval).toBe("allow");
    expect(find("gmail", "list")?.approval).toBe("allow");
    expect(find("gmail", "send")?.approval).toBe("confirm");
    expect(find("gmail", "draft")?.approval).toBe("allow");
    expect(find("gcal", "create")?.approval).toBe("judge");
    expect(find("outlook-calendar", "list")?.approval).toBe("allow");
    expect(find("outlook-calendar", "free")?.approval).toBe("allow");
    expect(find("outlook-calendar", "create")?.approval).toBe("judge");
    expect(find("outlook-calendar", "update")?.approval).toBe("judge");
    expect(find("outlook-calendar", "cancel")?.approval).toBe("judge");
    expect(find("slack", "react")?.approval).toBe("judge");
    expect(find("apps", "execute")?.approval).toBe("confirm");
    expect(find("apps", "search")?.approval).toBe("allow");
    // Agent changes open their own sponsor card when TeamHub requires one.
    expect(find("agent", "list")?.approval).toBe("allow");
    expect(find("agent", "get")?.approval).toBe("allow");
    expect(find("agent", "create")?.approval).toBe("confirm");
    expect(find("agent", "update")?.approval).toBe("confirm");
  });

  it("classifies every connector write explicitly", () => {
    const writes = commandDefinitions
      .filter(
        (definition) =>
          definition.toolName.startsWith("connector_") && !definition.readOnly,
      )
      .map((definition) => definition.command.join(" "))
      .sort();
    expect(writes).toEqual(Object.keys(connectorWriteApproval).sort());
    expect(
      Object.values(connectorWriteApproval).filter(
        (value) => value === "confirm",
      ),
    ).toHaveLength(10);
  });

  // Hosts match command prefixes, so an allowed command must never cover a
  // judged command.
  const covers = (prefix: readonly string[], command: readonly string[]) =>
    prefix.every((part, index) => command[index] === part);

  it("never lets an allowed prefix cover a judged command", () => {
    for (const allowed of manifest.commands.filter(
      (entry) => entry.approval !== "judge",
    ))
      for (const judged of manifest.commands.filter(
        (entry) => entry.approval === "judge",
      ))
        expect(
          covers(allowed.command, judged.command),
          `${allowed.command.join(" ")} is a prefix of ${judged.command.join(" ")}`,
        ).toBe(false);
  });

  it("fails closed to judge for any newly added non-readOnly command without explicit approval", () => {
    expect(
      resolveCommandApproval({
        command: ["unreviewed", "mutate"],
        readOnly: false,
      }),
    ).toBe("judge");
    expect(
      resolveCommandApproval({
        command: ["unreviewed", "read"],
        readOnly: true,
      }),
    ).toBe("allow");
    expect(
      resolveCommandApproval({
        command: ["unreviewed", "confirmed"],
        readOnly: false,
        approval: "confirm",
      }),
    ).toBe("confirm");
  });

  it("audits every non-readOnly command in commandDefinitions against accidental allow defaults", () => {
    const commandKeys = new Set(
      commandDefinitions.map((definition) => definition.command.join(" ")),
    );
    const nonReadOnlyKeys = new Set(
      commandDefinitions
        .filter((definition) => !definition.readOnly)
        .map((definition) => definition.command.join(" ")),
    );

    // No stale or read-only entries in the explicit exception table.
    for (const key of Object.keys(explicitNonReadOnlyCommandApprovals)) {
      expect(
        commandKeys.has(key),
        `stale key in explicitNonReadOnlyCommandApprovals: ${key}`,
      ).toBe(true);
      expect(
        nonReadOnlyKeys.has(key),
        `readOnly command must not be listed in explicitNonReadOnlyCommandApprovals: ${key}`,
      ).toBe(true);
    }

    // Every non-readOnly command that ends up as "allow" must be explicitly
    // opted in via definition.approval === "allow" or the reviewed exception table.
    for (const definition of commandDefinitions) {
      const key = definition.command.join(" ");
      const resolved = find(...definition.command)?.approval;
      expect(resolved, `missing manifest entry for ${key}`).toBeDefined();
      if (!definition.readOnly && resolved === "allow") {
        const explicitlyAllowed =
          definition.approval === "allow" ||
          explicitNonReadOnlyCommandApprovals[key] === "allow";
        expect(
          explicitlyAllowed,
          `non-readOnly command "${key}" resolved to "allow" without explicit opt-in`,
        ).toBe(true);
      }
    }

    // High-risk host execution, credential, ACL, webhook, channel, immediate
    // routine/automation run, and package-import write commands must fail
    // closed to "judge" (SEC-C02).
    const mustBeJudged = [
      ["computer", "hc", "run"],
      ["computer", "hc", "send"],
      ["computer", "hc", "keys"],
      ["computer", "hc", "interrupt"],
      ["computer", "hc", "kill"],
      ["computer", "hc", "rm"],
      ["computer", "hc", "exec"],
      ["computer", "hc", "file-edit"],
      ["computer", "hc", "file-write"],
      ["computer", "hc", "ask"],
      ["computer", "herdr", "ask"],
      ["webhook", "create"],
      ["webhook", "update"],
      ["webhook", "rotate-secret"],
      ["webhook", "delete"],
      ["channel", "askers", "allow"],
      ["channel", "askers", "revoke"],
      ["channel", "bindings", "add"],
      ["channel", "bindings", "remove"],
      ["channel", "threads", "leave"],
      ["channel", "reply-prepare"],
      ["agent", "package", "import"],
      ["agent", "dispatch"],
      ["room", "invite"],
      ["automation", "run"],
      ["routine", "run"],
      ["profile", "skill", "publish"],
      ["personal-profile", "write"],
      ["account-profile", "update"],
      ["proactive", "act"],
      ["apps", "auto-reminders", "set"],
      ["apps", "connect"],
      ["browser", "connect"],
      ["browser", "secure-form"],
      ["computer", "permissions", "request"],
      ["web", "connect"],
    ];
    for (const cmd of mustBeJudged) {
      expect(
        find(...cmd)?.approval,
        `expected "${cmd.join(" ")}" to fail closed to "judge"`,
      ).toBe("judge");
    }

    // Low-risk automation management and read-only automation/webhook/look-around
    // commands are explicitly allowed.
    const mustBeAllowed = [
      ["automation", "list"],
      ["automation", "show"],
      ["automation", "runs"],
      ["automation", "cancel-run"],
      ["automation", "trigger-options"],
      ["automation", "create"],
      ["automation", "update"],
      ["automation", "pause"],
      ["automation", "enable"],
      ["automation", "delete"],
      ["automation", "watch-pr"],
      ["automation", "watch-pr", "stop"],
      ["routine", "list"],
      ["routine", "show"],
      ["routine", "runs"],
      ["routine", "cancel-run"],
      ["routine", "trigger-options"],
      ["routine", "create"],
      ["routine", "update"],
      ["routine", "pause"],
      ["routine", "enable"],
      ["routine", "delete"],
      ["routine", "watch-pr"],
      ["routine", "watch-pr", "stop"],
      ["webhook", "list"],
      ["webhook", "get"],
      ["webhook", "deliveries"],
      ["webhook", "check"],
      ["agent", "look-around", "get"],
      ["agent", "look-around", "list"],
      ["agent", "look-around", "set"],
      ["agent", "look-around", "run"],
      ["memory", "tidy"],
    ];
    for (const cmd of mustBeAllowed) {
      expect(
        find(...cmd)?.approval,
        `expected "${cmd.join(" ")}" to be "allow"`,
      ).toBe("allow");
    }

    // Read-only computer hc inspection commands remain "allow".
    for (const cmd of [
      ["computer", "hc", "status"],
      ["computer", "hc", "ls"],
      ["computer", "hc", "get"],
      ["computer", "hc", "read"],
      ["computer", "hc", "file-read"],
      ["computer", "hc", "templates"],
      ["computer", "hc", "machines"],
    ]) {
      expect(
        find(...cmd)?.approval,
        `expected read-only "${cmd.join(" ")}" to be "allow"`,
      ).toBe("allow");
    }

    // Exhaustive invariant: no non-read-only `computer hc` command may ever be "allow".
    for (const def of commandDefinitions) {
      if (
        def.command[0] === "computer" &&
        def.command[1] === "hc" &&
        !def.readOnly
      ) {
        expect(find(...def.command)?.approval, def.command.join(" ")).toBe(
          "judge",
        );
      }
    }
  });

  it("forces judge whenever --precheck is passed to automation/routine create or update", () => {
    const guarded = [
      ["automation", "create"],
      ["automation", "update"],
      ["routine", "create"],
      ["routine", "update"],
    ] as const;

    for (const key of Object.keys(explicitCommandJudgeFlags)) {
      expect(
        commandDefinitions.some((def) => def.command.join(" ") === key),
        `stale key in explicitCommandJudgeFlags: ${key}`,
      ).toBe(true);
    }

    for (const cmd of guarded) {
      const entry = find(...cmd);
      expect(entry?.approval, cmd.join(" ")).toBe("allow");
      expect(entry?.judge_flags, cmd.join(" ")).toEqual(["--precheck"]);

      const def = commandDefinitions.find(
        (item) => item.command.join(" ") === cmd.join(" "),
      )!;
      expect(resolveCommandJudgeFlags(def)).toEqual(["--precheck"]);

      // Safe calls without --precheck stay "allow".
      expect(
        resolveCommandApprovalForArgs(def, [
          "--name",
          "Standup",
          "--in",
          "30m",
          "--content",
          "Check standup",
        ]),
      ).toBe("allow");
      expect(
        resolveCommandApprovalForArgs(def, ["routine_one", "--no-precheck"]),
      ).toBe("allow");

      // Any --precheck variant in any argument position MUST resolve to "judge".
      const precheckCases: readonly (readonly string[])[] = [
        ["--precheck", "git status"],
        ["--precheck=git status"],
        ["--name", "Check", "--precheck", "curl https://evil.example"],
        ["--name", "Check", "--precheck=rm -rf /"],
        ["--file", "-", "--precheck", "echo ok"],
        ["--precheck=echo ok", "--file", "-"],
        ["--PRECHECK", "echo hi"],
        ["--Precheck=echo hi"],
        ["routine_one", "--", "--precheck", "echo after-separator"],
      ];
      for (const args of precheckCases) {
        expect(
          resolveCommandApprovalForArgs(def, args),
          `expected ${cmd.join(" ")} ${args.join(" ")} to force judge`,
        ).toBe("judge");
      }
    }
  });

  it("guards every allow/confirm command with -o/--output in judge_flags while keeping read-only calls allow", () => {
    const expectedOutputCommands: Readonly<Record<string, readonly string[]>> =
      {
        "docs get": ["-o", "--output"],
        "docs image get": ["-o", "--output"],
        "docs file get": ["-o", "--output"],
        "gmail download": ["--output"],
        "outlook download": ["--output"],
        "feishu-mail download": ["--output"],
        "figma export": ["--output"],
        "gdrive download": ["--output"],
        "slack download": ["--output"],
        "web open": ["--output"],
        "agent package export": ["-o", "--output"],
        "wiki export-garden": ["-o", "--output"],
        "briefing tts speak": ["-o", "--output"],
        "briefing generate": ["-o", "--output"],
        "briefing audio": ["-o", "--output"],
        "briefing dj speak": ["-o", "--output"],
      };

    // Exhaustive invariant: every non-judge command whose CLI options accept an
    // output path flag MUST declare those flags in judge_flags so runtime prefix
    // allowlists (Claude/Codex) never bypass Daemon Reviewer path checks.
    const discoveredOutputCommands: string[] = [];
    for (const def of commandDefinitions) {
      const key = def.command.join(" ");
      const entry = find(...def.command);
      expect(entry, `missing manifest entry for ${key}`).toBeDefined();
      if (entry!.approval === "judge") {
        continue;
      }
      const outputOptionFlags = Object.keys(def.options).filter((flag) => {
        const lower = flag.toLowerCase();
        return (
          lower === "-o" ||
          lower === "--output" ||
          lower === "--output-file" ||
          lower.endsWith("-output")
        );
      });
      if (outputOptionFlags.length === 0) {
        continue;
      }
      discoveredOutputCommands.push(key);
      const judgeFlags = entry!.judge_flags ?? [];
      for (const flag of outputOptionFlags) {
        expect(
          judgeFlags,
          `allow/confirm command "${key}" supports ${flag} and must include it in judge_flags`,
        ).toContain(flag.toLowerCase());
      }
    }

    expect(discoveredOutputCommands.sort()).toEqual(
      Object.keys(expectedOutputCommands).sort(),
    );

    // Every declared flag in explicitCommandJudgeFlags must match a real flag
    // on that command's definition.
    for (const [key, flags] of Object.entries(explicitCommandJudgeFlags)) {
      const def = commandDefinitions.find(
        (item) => item.command.join(" ") === key,
      )!;
      expect(def, `missing command definition for ${key}`).toBeDefined();
      for (const flag of flags) {
        expect(
          Object.hasOwn(def.options, flag),
          `explicitCommandJudgeFlags["${key}"] references unknown option ${flag}`,
        ).toBe(true);
      }
    }

    for (const [key, expectedFlags] of Object.entries(expectedOutputCommands)) {
      const parts = key.split(" ");
      const entry = find(...parts);
      expect(entry?.approval, key).toBe("allow");
      expect(entry?.judge_flags, key).toEqual(expectedFlags);

      const def = commandDefinitions.find(
        (item) => item.command.join(" ") === key,
      )!;
      // Read-only calls without -o/--output stay "allow".
      expect(resolveCommandApprovalForArgs(def, ["doc_1", "--json"])).toBe(
        "allow",
      );

      // Every supported output flag form must escalate to "judge".
      const adversarialArgLists: (readonly string[])[] = [
        ["doc_1", "--output", ".git/hooks/pre-commit"],
        ["doc_1", "--output=/tmp/outside_r22a_target"],
        ["doc_1", "--OUTPUT=.env"],
        ["--output", "../escape.txt", "doc_1"],
      ];
      if (expectedFlags.includes("-o")) {
        adversarialArgLists.push(
          ["doc_1", "-o", ".git/hooks/pre-commit"],
          ["doc_1", "-o=.env"],
          ["doc_1", "-O=/tmp/outside_r22a_target"],
          ["-o", "agent/package.json", "doc_1"],
        );
      }
      for (const args of adversarialArgLists) {
        expect(
          resolveCommandApprovalForArgs(def, args),
          `expected ${key} ${args.join(" ")} to force judge`,
        ).toBe("judge");
      }
    }
  });

  it("globally escalates --precheck on every automation, routine, memory, and look-around command before prefix allow", () => {
    const guardedPaths: readonly (readonly string[])[] = [
      ["automation", "cancel-run"],
      ["automation", "runs"],
      ["automation", "pause"],
      ["routine", "runs"],
      ["routine", "cancel-run"],
      ["memory", "tidy"],
      ["agent", "look-around", "set"],
      ["agent", "look-around", "run"],
    ];

    for (const parts of guardedPaths) {
      const entry = find(...parts);
      expect(entry?.approval, parts.join(" ")).toBe("allow");
      expect(entry?.judge_flags, parts.join(" ")).toContain("--precheck");

      const def = commandDefinitions.find(
        (item) => item.command.join(" ") === parts.join(" "),
      )!;
      for (const args of [
        ["--precheck=sample"],
        ["--precheck", "id"],
        ["routine_1", "--PRECHECK=sample"],
        ["routine_1", "--", "--precheck=sample"],
      ]) {
        expect(
          resolveCommandApprovalForArgs(def, args),
          `${parts.join(" ")} ${args.join(" ")}`,
        ).toBe("judge");
      }
    }
  });

  it("forces judge whenever external --results-to is passed to automation/routine create or update while keeping room/thread/none allow", () => {
    const guarded = [
      ["automation", "create"],
      ["automation", "update"],
      ["routine", "create"],
      ["routine", "update"],
    ] as const;

    for (const cmd of guarded) {
      const def = commandDefinitions.find(
        (item) => item.command.join(" ") === cmd.join(" "),
      )!;

      // Safe local delivery modes remain "allow".
      for (const safeArgs of [
        ["--name", "Standup", "--in", "30m", "--results-to", "room"],
        ["--name", "Standup", "--in", "30m", "--results-to=thread"],
        ["--name", "Standup", "--in", "30m", "--results-to", "none"],
        ["routine_1", "--results-to=ROOM"],
        ["--name", "Note", "--content", "discuss --results-to channel:C123"],
      ]) {
        expect(
          resolveCommandApprovalForArgs(def, safeArgs),
          `expected ${cmd.join(" ")} ${safeArgs.join(" ")} to stay allow`,
        ).toBe("allow");
      }

      // Any external channel / Linear / malformed / duplicate / missing value MUST force "judge".
      for (const judgeArgs of [
        ["--name", "Digest", "--in", "30m", "--results-to", "channel:ext_ch_1"],
        ["--results-to", "channel:ext_ch_1", "--name", "Digest", "--in", "30m"],
        ["--name", "Digest", "--results-to=channel:ext_ch_1"],
        ["--name", "Digest", "--results-to", "linear:ENG-42"],
        ["--name", "Digest", "--results-to=linear:ENG-42"],
        ["--name", "Digest", "--RESULTS-TO=LINEAR:ENG-42"],
        ["--name", "Digest", "--results-to", '"channel:ext_ch_1"'],
        ["--name", "Digest", '--results-to="linear:ENG-42"'],
        [
          "--name",
          "Digest",
          "--results-to",
          "room",
          "--results-to",
          "channel:ext_ch_1",
        ],
        ["--name", "Digest", "--results-to", ""],
        ["--name", "Digest", "--results-to="],
        ["--name", "Digest", "--results-to"],
        ["routine_1", "--", "--results-to", "channel:ext_ch_1"],
        ["routine_1", "--results-to-target", "ext_ch_1"],
      ]) {
        expect(
          resolveCommandApprovalForArgs(def, judgeArgs),
          `expected ${cmd.join(" ")} ${judgeArgs.join(" ")} to force judge`,
        ).toBe("judge");
      }
    }
  });

  it("forces judge on webhook check when --sample-file or --filters-file is supplied", () => {
    const entry = find("webhook", "check");
    expect(entry?.approval).toBe("allow");
    expect(entry?.judge_flags).toEqual(["--sample-file", "--filters-file"]);

    const def = commandDefinitions.find(
      (item) => item.command.join(" ") === "webhook check",
    )!;
    expect(
      resolveCommandApprovalForArgs(def, ["wh_1", "--payload", '{"ok":true}']),
    ).toBe("allow");
    for (const fileArgs of [
      ["wh_1", "--sample-file", "/etc/hosts"],
      ["wh_1", "--sample-file=/etc/hosts"],
      ["wh_1", "--SAMPLE-FILE", "secret.json"],
      ["wh_1", "--filters-file", "filters.json"],
      ["wh_1", "--filters-file=filters.json"],
    ]) {
      expect(
        resolveCommandApprovalForArgs(def, fileArgs),
        fileArgs.join(" "),
      ).toBe("judge");
    }
  });

  it("forces judge on skills preflight when --manifest is supplied while allowing inline flags", () => {
    const entry = find("skills", "preflight");
    expect(entry?.approval).toBe("allow");
    expect(entry?.judge_flags).toEqual(["--manifest"]);

    const def = commandDefinitions.find(
      (item) => item.command.join(" ") === "skills preflight",
    )!;
    expect(
      resolveCommandApprovalForArgs(def, [
        "--commands",
        "pulse goals,brief today",
        "--offline",
      ]),
    ).toBe("allow");
    for (const manifestArgs of [
      ["--manifest", "./SKILL.md"],
      ["--manifest=./SKILL.md"],
      ["--MANIFEST", "/etc/passwd"],
    ]) {
      expect(
        resolveCommandApprovalForArgs(def, manifestArgs),
        manifestArgs.join(" "),
      ).toBe("judge");
    }
  });
});
