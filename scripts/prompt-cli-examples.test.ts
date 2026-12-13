import { describe, expect, it } from "vitest";
import { renderStaticPrefixBundle } from "../apps/node-services/src/agent/prompt/index.ts";
import { parseDomainCommand } from "../apps/teamhub-cli/src/domain-commands.ts";

/**
 * Splits a shell command line into argv tokens (supporting single and double
 * quotes) and replaces documentation placeholders like `<name>` or `owner/repo#n`
 * with realistic values without adding any missing required flags or arguments.
 */
function tokenizePromptCommand(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);

  const materialize = (token: string): string => {
    if (token === "owner/repo#n") return "oldwinter/linger#42";
    return token
      .replace(/<name>/gu, "Check PR")
      .replace(/<text>/gu, "Check status")
      .replace(/<query>/gu, "automation")
      .replace(/<RFC3339>/gu, "2027-01-01T00:00:00Z")
      .replace(/<5-field>/gu, "*/10 * * * *")
      .replace(/<key>/gu, "oldwinter/linger#42")
      .replace(/<k>/gu, "oldwinter/linger#42")
      .replace(/<id>/gu, "routine_1")
      .replace(/<actor-id>/gu, "actor_specialist")
      .replace(/<hook-id>/gu, "wh_0123456789abcdef0123456789abcdef");
  };

  return tokens.map(materialize);
}

async function assertValidTeamHubCommand(commandLine: string): Promise<void> {
  const tokens = tokenizePromptCommand(commandLine);
  expect(tokens[0], commandLine).toBe("teamhub");
  const parsed = await parseDomainCommand(tokens.slice(1), {
    cwd: "/work",
    localPath: (source) => source,
    readInput: async () => "{}",
  });
  expect(parsed.descriptor.command.length, commandLine).toBeGreaterThan(0);
}

describe("agent prompt CLI command examples", () => {
  it("keeps automation create and capabilities search examples directly parseable by real teamhub-cli across tiers and shell dialects", async () => {
    const posix = renderStaticPrefixBundle({
      connectedApps: true,
      permissionReview: true,
      shellDialect: "posix",
    });
    const windows = renderStaticPrefixBundle({
      connectedApps: true,
      permissionReview: true,
      shellDialect: "windows",
    });

    // No tier may advertise internal-only quota_reset.
    for (const bundle of [posix, windows]) {
      for (const tier of ["full", "compact", "minimal"] as const) {
        expect(bundle.prefixes.meta[tier], tier).not.toContain("quota_reset");
      }
    }

    // Extract the exact one-off automation create command from full meta prompt
    // and prove it parses directly via real teamhub-cli without injecting flags.
    const fullCreateMatch = posix.prefixes.meta.full.match(
      /teamhub automation create --name "[^"]+" --content "[^"]+" --in \S+/u,
    );
    expect(fullCreateMatch).not.toBeNull();
    await assertValidTeamHubCommand(fullCreateMatch![0]!);

    // Extract exact capabilities search examples from minimal prompt (POSIX & Windows)
    // and prove both parse directly without injecting a missing query argument.
    const posixSearchMatch = posix.prefixes.meta.minimal.match(
      /teamhub capabilities search "[^"]+"/u,
    );
    expect(posixSearchMatch).not.toBeNull();
    await assertValidTeamHubCommand(posixSearchMatch![0]!);

    const winSearchMatch = windows.prefixes.meta.minimal.match(
      /teamhub capabilities search '[^']+'/u,
    );
    expect(winSearchMatch).not.toBeNull();
    await assertValidTeamHubCommand(winSearchMatch![0]!);

    // Extract watch-pr and trigger-options examples directly from full and compact prompts.
    for (const tier of ["full", "compact"] as const) {
      const prefix = posix.prefixes.meta[tier];
      expect(prefix).toContain("teamhub automation trigger-options");
      await assertValidTeamHubCommand("teamhub automation trigger-options");

      const watchPrMatch = prefix.match(
        /teamhub automation watch-pr owner\/repo#n/u,
      );
      expect(watchPrMatch, tier).not.toBeNull();
      await assertValidTeamHubCommand(`${watchPrMatch![0]} --for 2h`);
    }

    // Verify every advertised automation/webhook/look-around invocation parses cleanly.
    const advertisedCommands = [
      'teamhub automation create --name "<name>" --content "<text>" --at <RFC3339>',
      'teamhub automation create --name "<name>" --content "<text>" --cron "<5-field>"',
      'teamhub automation create --name "<name>" --content "<text>" --wait-source github --wait-key <key> --for 7d',
      'teamhub automation create --name "<name>" --content "<text>" --wait-source linear --wait-key eng-123',
      'teamhub automation create --name "<name>" --content "<text>" --wait-source webhook --wait-key hook:subj',
      "teamhub automation watch-pr stop owner/repo#n",
      "teamhub automation list",
      "teamhub automation show <id>",
      'teamhub automation update <id> --name "<name>"',
      "teamhub webhook list",
      "teamhub webhook deliveries <hook-id>",
      "teamhub webhook check <hook-id>",
      "teamhub agent look-around get",
      "teamhub agent look-around set --interval-hours 4",
      "teamhub agent look-around run",
    ];
    for (const cmd of advertisedCommands) {
      await assertValidTeamHubCommand(cmd);
    }

    // Negative proof: incomplete commands missing required flags/positionals MUST fail real CLI parsing.
    await expect(
      assertValidTeamHubCommand("teamhub automation create --in 30m"),
    ).rejects.toThrow();
    await expect(
      assertValidTeamHubCommand("teamhub capabilities search"),
    ).rejects.toThrow();
  });
});
