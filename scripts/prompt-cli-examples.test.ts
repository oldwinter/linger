import { describe, expect, it } from "vitest";
import { renderCompactMetaInstructions } from "../apps/node-services/src/agent/prompt/compact-meta-instructions.ts";
import {
  renderMetaInstructions,
  type MetaInstructionsInput,
} from "../apps/node-services/src/agent/prompt/meta-instructions.ts";
import { renderMinimalMetaInstructions } from "../apps/node-services/src/agent/prompt/minimal-meta-instructions.ts";
import {
  renderStaticPrefixBundle,
  type ShellDialect,
} from "../apps/node-services/src/agent/prompt/index.ts";
import { parseDomainCommand } from "../apps/teamhub-cli/src/domain-commands.ts";

const BOOLEAN_FLAGS = new Set([
  "--help",
  "-h",
  "--json",
  "--schema",
  "--on",
  "--off",
  "--no-mention",
  "--no-model",
  "--no-precheck",
  "--no-work-item",
  "--no-effort",
  "--no-missed-run-grace",
  "--no-focus",
  "--no-contains",
]);

const PROSE_STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "first",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "then",
  "to",
  "using",
  "via",
  "when",
  "which",
  "with",
]);

interface ExtractedPromptCommands {
  readonly commands: readonly string[];
  readonly skippedBareDomains: readonly string[];
  readonly skippedInventories: readonly string[];
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

function isCommandBoundaryChar(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "," ||
    ch === ";" ||
    ch === "(" ||
    ch === ")"
  );
}

/**
 * Dynamically extracts every concrete `teamhub automation|routine|webhook|capabilities ...`
 * command invocation from rendered prompt prose without adding or mutating flags.
 * Optional bracketed groups such as `[--for 2h]` produce both the base invocation
 * (optional omitted) and the expanded invocation (optional unwrapped).
 */
function extractPromptTeamHubCommands(
  promptText: string,
): ExtractedPromptCommands {
  const commands: string[] = [];
  const skippedBareDomains: string[] = [];
  const skippedInventories: string[] = [];

  const headerPattern =
    /\bteamhub\s+(automation|routine|webhook|capabilities|memory)\b/gu;

  for (const match of promptText.matchAll(headerPattern)) {
    const start = match.index;
    const domain = match[1]!;
    let pos = start + match[0].length;
    while (isHorizontalSpace(promptText[pos])) pos += 1;

    // Bare domain mention like "(teamhub automation; routine is a compatibility alias)".
    if (
      isCommandBoundaryChar(promptText[pos]) ||
      (promptText[pos] === "." &&
        (promptText[pos + 1] === undefined || /\s/u.test(promptText[pos + 1]!)))
    ) {
      skippedBareDomains.push(`teamhub ${domain}`);
      continue;
    }

    const baseParts: string[] = ["teamhub", domain];
    const optionalGroups: string[] = [];
    let expectingFlagValue = false;
    let subcommandRead = false;
    let isPipeInventory = false;

    while (pos < promptText.length) {
      while (isHorizontalSpace(promptText[pos])) pos += 1;
      const ch = promptText[pos];
      if (isCommandBoundaryChar(ch)) break;

      // Stop on sentence-ending period.
      if (
        ch === "." &&
        (promptText[pos + 1] === undefined || /\s/u.test(promptText[pos + 1]!))
      ) {
        break;
      }

      // Optional bracketed segment like `[--for 2h]`.
      if (ch === "[" && !expectingFlagValue) {
        const closeIdx = promptText.indexOf("]", pos + 1);
        if (closeIdx === -1) break;
        const inner = promptText.slice(pos + 1, closeIdx).trim();
        if (inner.length > 0) {
          optionalGroups.push(inner);
        }
        pos = closeIdx + 1;
        continue;
      }

      // Quoted argument token ("..." or '...').
      if (ch === '"' || ch === "'") {
        const closeIdx = promptText.indexOf(ch, pos + 1);
        if (closeIdx === -1) break;
        baseParts.push(promptText.slice(pos, closeIdx + 1));
        pos = closeIdx + 1;
        expectingFlagValue = false;
        continue;
      }

      // Read one bare token until whitespace or hard boundary punctuation.
      const tokenStart = pos;
      while (
        pos < promptText.length &&
        !isHorizontalSpace(promptText[pos]) &&
        !isCommandBoundaryChar(promptText[pos])
      ) {
        pos += 1;
      }
      let rawToken = promptText.slice(tokenStart, pos);
      let hitTrailingStop = false;
      while (
        rawToken.length > 0 &&
        (rawToken.endsWith(".") || rawToken.endsWith(":"))
      ) {
        rawToken = rawToken.slice(0, -1);
        hitTrailingStop = true;
      }
      if (!rawToken) break;

      if (!subcommandRead) {
        if (rawToken.includes("|")) {
          skippedInventories.push(`teamhub ${domain} ${rawToken}`);
          isPipeInventory = true;
          break;
        }
        baseParts.push(rawToken);
        subcommandRead = true;
        if (hitTrailingStop) break;
        continue;
      }

      if (expectingFlagValue) {
        baseParts.push(rawToken);
        expectingFlagValue = false;
        if (hitTrailingStop) break;
        continue;
      }

      if (rawToken.startsWith("-")) {
        baseParts.push(rawToken);
        expectingFlagValue = !BOOLEAN_FLAGS.has(rawToken);
        if (hitTrailingStop) break;
        continue;
      }

      const lower = rawToken.toLowerCase();
      if (PROSE_STOP_WORDS.has(lower)) {
        break;
      }

      const looksLikePositional =
        (rawToken.startsWith("<") && rawToken.endsWith(">")) ||
        rawToken.includes("/") ||
        rawToken.includes("#") ||
        (baseParts[2] === "watch-pr" && rawToken === "stop");
      if (!looksLikePositional) {
        break;
      }

      baseParts.push(rawToken);
      if (hitTrailingStop) break;
    }

    if (isPipeInventory || !subcommandRead) continue;

    const baseCmd = baseParts.join(" ");
    commands.push(baseCmd);
    if (optionalGroups.length > 0) {
      commands.push(`${baseCmd} ${optionalGroups.join(" ")}`);
    }
  }

  return { commands, skippedBareDomains, skippedInventories };
}

/**
 * Splits a shell command line into argv tokens (supporting single and double
 * quotes) and performs simple `<placeholder>` substitution only — never adding
 * missing flags or required arguments.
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
      .replace(/<run-id>/gu, "rrun_1")
      .replace(/<actor-id>/gu, "actor_specialist")
      .replace(/<hook-id>/gu, "wh_0123456789abcdef0123456789abcdef");
  };

  return tokens.map(materialize);
}

async function assertValidTeamHubCommand(
  commandLine: string,
  sourceLabel: string,
): Promise<void> {
  const tokens = tokenizePromptCommand(commandLine);
  expect(tokens[0], `${sourceLabel}: ${commandLine}`).toBe("teamhub");
  const parsed = await parseDomainCommand(tokens.slice(1), {
    cwd: "/work",
    localPath: (source) => source,
    readInput: async () => "{}",
  });
  expect(
    parsed.descriptor.command.length,
    `${sourceLabel}: ${commandLine}`,
  ).toBeGreaterThan(0);
}

describe("agent prompt CLI command examples", () => {
  it("dynamically extracts and validates every automation/routine/webhook/capabilities command from all rendered meta prompts across tiers, roles, rooms, and POSIX/Windows dialects", async () => {
    const dialects: readonly ShellDialect[] = [
      "posix",
      "windows",
      "windows-pi",
    ];
    const renderers = [
      { name: "meta-instructions", render: renderMetaInstructions },
      {
        name: "compact-meta-instructions",
        render: renderCompactMetaInstructions,
      },
      {
        name: "minimal-meta-instructions",
        render: renderMinimalMetaInstructions,
      },
    ] as const;

    const validatedByTier = new Map<string, Set<string>>();

    for (const shellDialect of dialects) {
      // 1. Validate static prefix bundle across all 3 tiers.
      const bundle = renderStaticPrefixBundle({
        connectedApps: true,
        permissionReview: true,
        shellDialect,
      });
      for (const tier of ["full", "compact", "minimal"] as const) {
        const prefix = bundle.prefixes.meta[tier];
        expect(prefix, `bundle:${shellDialect}:${tier}`).not.toContain(
          "quota_reset",
        );

        const extracted = extractPromptTeamHubCommands(prefix);
        expect(
          extracted.commands.length,
          `bundle:${shellDialect}:${tier} must contain at least one extracted command`,
        ).toBeGreaterThan(0);

        // Only expected bare domain mentions or pipe inventories may be skipped.
        for (const bare of extracted.skippedBareDomains) {
          expect(bare, `bundle:${shellDialect}:${tier}`).toBe(
            "teamhub automation",
          );
        }
        for (const inv of extracted.skippedInventories) {
          expect(inv, `bundle:${shellDialect}:${tier}`).toBe(
            "teamhub webhook create|list|deliveries|check",
          );
        }

        for (const cmd of extracted.commands) {
          await assertValidTeamHubCommand(
            cmd,
            `bundle:${shellDialect}:${tier}`,
          );
        }
      }

      // 2. Validate full rendered prompts (static + dynamic) across every renderer,
      // agentType, roomKind, and shellDialect combination.
      for (const { name, render } of renderers) {
        const seen = validatedByTier.get(name) ?? new Set<string>();
        validatedByTier.set(name, seen);

        for (const agentType of ["anotherme", "general"] as const) {
          for (const roomKind of ["direct", "collaboration"] as const) {
            const input: MetaInstructionsInput = {
              agentName: agentType === "anotherme" ? "AnotherMe" : "Reviewer",
              agentActorId: "actor_agent_1",
              agentType,
              representedHuman: {
                actorId: "actor_human_1",
                displayName: "Alex",
              },
              roomId: "room_1",
              roomKind,
              connectedApps: true,
              connectedAppKeys: ["gmail", "github"],
              connectableAppKeys: ["gmail", "github", "linear"],
              shellDialect,
            };
            const split = render(input);
            const fullPrompt = `${split.static}\n\n${split.dynamic}`;
            const label = `${name}:${shellDialect}:${agentType}:${roomKind}`;

            expect(fullPrompt, label).not.toContain("quota_reset");

            const extracted = extractPromptTeamHubCommands(fullPrompt);
            expect(
              extracted.commands.length,
              `${label} must extract real CLI examples`,
            ).toBeGreaterThan(0);

            for (const bare of extracted.skippedBareDomains) {
              expect(bare, label).toBe("teamhub automation");
            }
            for (const inv of extracted.skippedInventories) {
              expect(inv, label).toBe(
                "teamhub webhook create|list|deliveries|check",
              );
            }

            for (const cmd of extracted.commands) {
              await assertValidTeamHubCommand(cmd, label);
              seen.add(cmd);
            }
          }
        }
      }
    }

    // Confirm every renderer actually exercised the expected real examples (no silent empty match).
    const fullCommands = [...(validatedByTier.get("meta-instructions") ?? [])];
    expect(
      fullCommands.some((c) => c.startsWith("teamhub automation update <id>")),
    ).toBe(true);
    expect(
      fullCommands.some((c) =>
        c.startsWith("teamhub automation create --target-agent-id <actor-id>"),
      ),
    ).toBe(true);
    expect(
      fullCommands.some((c) => c === "teamhub automation trigger-options"),
    ).toBe(true);
    expect(
      fullCommands.some(
        (c) => c === "teamhub automation watch-pr owner/repo#n --for 2h",
      ),
    ).toBe(true);
    expect(fullCommands.some((c) => c === "teamhub automation runs <id>")).toBe(
      true,
    );
    expect(
      fullCommands.some(
        (c) => c === "teamhub automation cancel-run <id> --run <run-id>",
      ),
    ).toBe(true);
    expect(fullCommands.some((c) => c === "teamhub memory tidy")).toBe(true);

    const compactCommands = [
      ...(validatedByTier.get("compact-meta-instructions") ?? []),
    ];
    expect(
      compactCommands.some((c) =>
        c.startsWith("teamhub automation create --target-agent-id <actor-id>"),
      ),
    ).toBe(true);
    expect(
      compactCommands.some((c) => c === "teamhub automation trigger-options"),
    ).toBe(true);
    expect(compactCommands.some((c) => c === "teamhub memory tidy")).toBe(true);

    // Explicitly validate new P1 orchestration, webhook, look-around focus, and memory tidy commands.
    for (const p1Cmd of [
      'teamhub automation create --name "Deploy wait" --content "Check CI" --work-item wi_1 --effort high --missed-run-grace 30 --runs-in fresh_session --results-to none --wait-run https://github.com/oldwinter/linger/actions/runs/123 --wait-conclusion failure --for 4h',
      "teamhub automation update routine_1 --no-work-item --no-effort --no-missed-run-grace --runs-in new_thread --results-to thread",
      "teamhub automation runs routine_1 --limit 10",
      "teamhub automation cancel-run routine_1 --run rrun_1",
      "teamhub automation watch-pr oldwinter/linger#42 --for 2h --work-item wi_1 --effort xhigh",
      'teamhub webhook create --name "Releases" --adapter github --where "headers.x-github-event eq release" --contains v1',
      'teamhub webhook check wh_0123456789abcdef0123456789abcdef --payload \'{"action":"published"}\' --sample-headers \'{"X-GitHub-Event":"release"}\' --where "headers.x-github-event eq release" --contains published',
      'teamhub agent look-around set --focus "Prioritize P0 blockers"',
      "teamhub agent look-around set --no-focus",
      "teamhub memory tidy",
    ]) {
      await assertValidTeamHubCommand(p1Cmd, "p1-cli-example");
    }

    const minimalCommands = [
      ...(validatedByTier.get("minimal-meta-instructions") ?? []),
    ];
    expect(
      minimalCommands.some(
        (c) => c === 'teamhub capabilities search "<query>"',
      ),
    ).toBe(true);
    expect(
      minimalCommands.some(
        (c) => c === "teamhub capabilities search '<query>'",
      ),
    ).toBe(true);
    expect(
      minimalCommands.some((c) =>
        c.startsWith("teamhub automation create --target-agent-id "),
      ),
    ).toBe(true);

    // Negative proofs: the exact incomplete forms previously caught in review MUST be
    // extracted by the dynamic extractor AND rejected by real teamhub-cli parsing.
    const brokenPromptSnippets = [
      "(use teamhub automation update <id> to reschedule or edit).",
      "Mobilize via teamhub automation create --target-agent-id <actor-id>, or teamhub room create.",
      "One-off: teamhub automation create --in 30m.",
      "Use teamhub capabilities search and teamhub --help.",
    ];
    for (const snippet of brokenPromptSnippets) {
      const { commands } = extractPromptTeamHubCommands(snippet);
      expect(commands.length, snippet).toBe(1);
      await expect(
        assertValidTeamHubCommand(commands[0]!, `negative:${snippet}`),
      ).rejects.toThrow();
    }
  });
});
