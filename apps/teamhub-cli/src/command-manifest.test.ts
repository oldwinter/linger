import { describe, expect, it } from "vitest";

import { connectorWriteApproval } from "./connector-approval.js";
import {
  commandManifest,
  explicitNonReadOnlyCommandApprovals,
  resolveCommandApproval,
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

    // High-risk host execution, credential, ACL, webhook, channel, routine, and
    // package-import write commands must fail closed to "judge" (SEC-C02).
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
      ["computer", "accounts", "add"],
      ["computer", "accounts", "update"],
      ["computer", "accounts", "remove"],
      ["computer", "accounts", "reset-cooldown"],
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
      ["agent", "look-around", "set"],
      ["agent", "look-around", "run"],
      ["agent", "dispatch"],
      ["room", "invite"],
      ["routine", "create"],
      ["routine", "run"],
      ["routine", "delete"],
      ["profile", "skill", "publish"],
      ["personal-profile", "write"],
      ["account-profile", "update"],
      ["proactive", "act"],
      ["apps", "auto-reminders", "set"],
    ];
    for (const cmd of mustBeJudged) {
      expect(
        find(...cmd)?.approval,
        `expected "${cmd.join(" ")}" to fail closed to "judge"`,
      ).toBe("judge");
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
      ["computer", "accounts", "list"],
      ["computer", "accounts", "usage"],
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
});
