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
  "--auto-color",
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

/**
 * Multi-token subcommand parents where the token immediately following the
 * parent selects the leaf action (e.g. `teamhub agent look-around set`,
 * `teamhub agent avatar list`, `teamhub automation watch-pr stop`).
 */
const NESTED_SUBCOMMAND_PARENTS: Readonly<Record<string, readonly string[]>> = {
  "agent look-around": ["get", "list", "set", "run", "suggest"],
  "agent avatar": ["list", "set", "reset"],
  "automation watch-pr": ["stop"],
  "routine watch-pr": ["stop"],
};

/**
 * Deliberate shorthand prose mentions in prompt overview text that name a
 * command without its required flags or use `--help` discovery syntax. Every
 * other extracted command MUST pass real `parseDomainCommand` parsing.
 */
const ALLOWED_PROSE_COMMAND_SHORTHANDS = new Set([
  "teamhub agent create",
  "teamhub agent update",
  "teamhub agent dispatch",
  "teamhub agent dispatch --agent-id <actor-id>",
  "teamhub agent dispatch --help",
  "teamhub agent create --help",
  "teamhub agent look-around --help",
]);

const ALLOWED_PIPE_INVENTORIES = new Set([
  "teamhub webhook create|list|deliveries|check",
  "teamhub agent look-around get|set|run",
  "teamhub agent look-around set|run",
]);

interface ExtractedPromptCommands {
  readonly commands: readonly string[];
  readonly skippedBareDomains: readonly string[];
  readonly skippedInventories: readonly string[];
  readonly skippedShorthands: readonly string[];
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

function findBalancedBracketClose(text: string, openIdx: number): number {
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelPipeAlternatives(inner: string): string[] {
  const branches: string[] = [];
  let depth = 0;
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (
      ch === "|" &&
      depth === 0 &&
      i > 0 &&
      i + 1 < inner.length &&
      isHorizontalSpace(inner[i - 1]) &&
      isHorizontalSpace(inner[i + 1])
    ) {
      const part = inner.slice(start, i).trim();
      if (part.length > 0) branches.push(part);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) branches.push(tail);
  return branches;
}

/**
 * Expands a bracketed optional/mutually-exclusive group such as
 * `[--file <image-path> [--auto-color] | --figure <name>]` into EVERY concrete
 * non-empty branch so no alternative flag or nested option is silently dropped.
 */
function expandBracketGroup(inner: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (val: string) => {
    const normalized = val.replace(/\s+/gu, " ").trim();
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  };

  for (const branch of splitTopLevelPipeAlternatives(inner)) {
    const openIdx = branch.indexOf("[");
    if (openIdx === -1) {
      add(branch);
      continue;
    }
    const closeIdx = findBalancedBracketClose(branch, openIdx);
    if (closeIdx === -1) {
      add(branch);
      continue;
    }
    const prefix = branch.slice(0, openIdx);
    const nestedInner = branch.slice(openIdx + 1, closeIdx);
    const suffix = branch.slice(closeIdx + 1);
    // Variant with the nested optional group omitted:
    for (const variant of expandBracketGroup(`${prefix} ${suffix}`)) {
      add(variant);
    }
    // Variants with each branch of the nested optional group included:
    for (const nestedBranch of expandBracketGroup(nestedInner)) {
      for (const variant of expandBracketGroup(
        `${prefix} ${nestedBranch} ${suffix}`,
      )) {
        add(variant);
      }
    }
  }
  return out;
}

function expandFlagValueAlternatives(parts: readonly string[]): string[] {
  let variants: string[][] = [[]];
  for (let i = 0; i < parts.length; i += 1) {
    const token = parts[i]!;
    const prev = i > 0 ? parts[i - 1] : undefined;
    const isQuoted =
      (token.startsWith('"') && token.endsWith('"')) ||
      (token.startsWith("'") && token.endsWith("'"));
    if (
      prev &&
      prev.startsWith("-") &&
      !isQuoted &&
      token.includes("|") &&
      !token.includes(" ")
    ) {
      const alts = token
        .split("|")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (alts.length > 1) {
        const next: string[][] = [];
        for (const acc of variants) {
          for (const alt of alts) {
            next.push([...acc, alt]);
          }
        }
        variants = next;
        continue;
      }
    }
    for (const acc of variants) {
      acc.push(token);
    }
  }
  return variants.map((v) => v.join(" "));
}
function cartesianExpandOptionalGroups(
  groups: readonly (readonly string[])[],
): string[] {
  let combinations: string[][] = [[]];
  for (const branches of groups) {
    const next: string[][] = [];
    for (const acc of combinations) {
      for (const branch of branches) {
        next.push([...acc, branch]);
      }
    }
    combinations = next;
  }
  return combinations
    .map((parts) => parts.join(" ").trim())
    .filter((s) => s.length > 0);
}

/**
 * Dynamically extracts every concrete
 * `teamhub automation|routine|webhook|agent|memory|capabilities ...`
 * command invocation from rendered prompt prose without adding or mutating flags.
 * Optional and mutually exclusive bracketed groups such as
 * `[--for 2h | --by <RFC3339>]` or `[--file <image-path> [--auto-color] | --figure <name>]`
 * are fully expanded across EVERY branch so no alternative is ever skipped.
 */
function extractPromptTeamHubCommands(
  promptText: string,
): ExtractedPromptCommands {
  const commands: string[] = [];
  const skippedBareDomains: string[] = [];
  const skippedInventories: string[] = [];
  const skippedShorthands: string[] = [];

  const headerPattern =
    /\bteamhub\s+(automation|routine|webhook|agent|memory|capabilities)\b/gu;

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
    const optionalGroups: string[][] = [];
    let expectingFlagValue = false;
    let subcommandRead = false;
    let isPipeInventory = false;

    while (pos < promptText.length) {
      while (isHorizontalSpace(promptText[pos])) pos += 1;
      const ch = promptText[pos];
      if (isCommandBoundaryChar(ch)) break;

      // Stop on sentence-ending period or slash-separated prose list (`create / update / avatar`).
      if (
        (ch === "." || ch === "/") &&
        (promptText[pos + 1] === undefined || /\s/u.test(promptText[pos + 1]!))
      ) {
        break;
      }

      // Optional/mutually-exclusive bracketed segment (supports nested `[...]`).
      if (ch === "[" && !expectingFlagValue) {
        const closeIdx = findBalancedBracketClose(promptText, pos);
        if (closeIdx === -1) break;
        const inner = promptText.slice(pos + 1, closeIdx).trim();
        if (inner.length > 0) {
          const branches = expandBracketGroup(inner);
          if (branches.length > 0) {
            optionalGroups.push(branches);
          }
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

      // Check for a nested subcommand level such as `agent look-around set|run`
      // or `agent avatar list`.
      if (!expectingFlagValue && baseParts.length === 3) {
        const parentKey = `${baseParts[1]} ${baseParts[2]}`;
        const children = NESTED_SUBCOMMAND_PARENTS[parentKey];
        if (children) {
          if (rawToken.includes("|")) {
            skippedInventories.push(`teamhub ${parentKey} ${rawToken}`);
            isPipeInventory = true;
            break;
          }
          if (children.includes(rawToken)) {
            baseParts.push(rawToken);
            if (hitTrailingStop) break;
            continue;
          }
        }
      }

      if (expectingFlagValue) {
        baseParts.push(rawToken);
        expectingFlagValue = false;
        if (hitTrailingStop) break;
        continue;
      }

      if (rawToken.startsWith("-")) {
        baseParts.push(rawToken);
        const isBoolean =
          BOOLEAN_FLAGS.has(rawToken) &&
          !(
            rawToken === "--on" &&
            (domain === "automation" || domain === "routine")
          );
        expectingFlagValue = !isBoolean;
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
        rawToken.includes("#");
      if (!looksLikePositional) {
        break;
      }

      baseParts.push(rawToken);
      if (hitTrailingStop) break;
    }

    if (isPipeInventory || !subcommandRead) continue;

    const baseVariants = expandFlagValueAlternatives(baseParts);
    const primaryBase = baseVariants[0]!;
    if (
      optionalGroups.length === 0 &&
      ALLOWED_PROSE_COMMAND_SHORTHANDS.has(primaryBase)
    ) {
      skippedShorthands.push(primaryBase);
      continue;
    }

    // Some commands require at least one optional flag to be meaningful when
    // rendered as `teamhub agent avatar set [...]` or `teamhub agent look-around set [...]`.
    const requiresOptionGroup =
      primaryBase === "teamhub agent avatar set" ||
      primaryBase === "teamhub agent look-around set";
    const emitted = new Set<string>();
    const emit = (cmd: string) => {
      if (!emitted.has(cmd)) {
        emitted.add(cmd);
        commands.push(cmd);
      }
    };
    for (const baseCmd of baseVariants) {
      if (!requiresOptionGroup) {
        emit(baseCmd);
      }
      if (optionalGroups.length > 0) {
        // Test every individual branch of every optional group, except lone target-only
        // modifiers on commands that require an action flag (`agent avatar set --agent-id`).
        if (!requiresOptionGroup) {
          for (const branches of optionalGroups) {
            for (const branch of branches) {
              emit(`${baseCmd} ${branch}`);
            }
          }
        }
        // Test the full Cartesian expansion across all bracketed optional/alternative groups
        // so incompatible cross-group combinations (such as --figure + --auto-color) are caught.
        for (const combo of cartesianExpandOptionalGroups(optionalGroups)) {
          emit(`${baseCmd} ${combo}`);
        }
      }
    }
  }

  return {
    commands,
    skippedBareDomains,
    skippedInventories,
    skippedShorthands,
  };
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

  const waitSourceIdx = tokens.indexOf("--wait-source");
  const waitSource =
    waitSourceIdx >= 0 ? tokens[waitSourceIdx + 1]?.toLowerCase() : undefined;
  const keySample =
    waitSource === "linear"
      ? "eng-42"
      : waitSource === "webhook"
        ? "hook:deploy-42"
        : "oldwinter/linger#42";

  const materialize = (token: string): string => {
    if (token === "owner/repo#n") return "oldwinter/linger#42";
    return token
      .replace(/<name>/gu, "Check PR")
      .replace(/<text>/gu, "Check status")
      .replace(/<brief>/gu, "Handle follow-up")
      .replace(/<query>/gu, "automation")
      .replace(/<RFC3339>/gu, "2027-01-01T00:00:00Z")
      .replace(/<5-field>/gu, "*/10 * * * *")
      .replace(/<key>/gu, keySample)
      .replace(/<k>/gu, keySample)
      .replace(/<id>/gu, "routine_1")
      .replace(/<run-id>/gu, "rrun_1")
      .replace(/<actor-id>/gu, "actor_specialist")
      .replace(/<hook-id>/gu, "wh_0123456789abcdef0123456789abcdef")
      .replace(/<image-path>/gu, "./avatar.png")
      .replace(/<#RRGGBB>/gu, "#2255aa");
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
  it("dynamically extracts and validates every automation/routine/webhook/agent/memory/capabilities command from all rendered meta prompts across tiers, roles, rooms, and POSIX/Windows dialects", async () => {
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

        for (const bare of extracted.skippedBareDomains) {
          expect(bare, `bundle:${shellDialect}:${tier}`).toBe(
            "teamhub automation",
          );
        }
        for (const inv of extracted.skippedInventories) {
          expect(
            ALLOWED_PIPE_INVENTORIES.has(inv),
            `bundle:${shellDialect}:${tier} unexpected pipe inventory: ${inv}`,
          ).toBe(true);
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
              expect(
                ALLOWED_PIPE_INVENTORIES.has(inv),
                `${label} unexpected pipe inventory: ${inv}`,
              ).toBe(true);
            }

            for (const cmd of extracted.commands) {
              await assertValidTeamHubCommand(cmd, label);
              seen.add(cmd);
            }
          }
        }
      }
    }

    // Assert non-zero validated command counts per expected domain in every tier
    // so an entire domain can never silently drop out of prompt coverage.
    const countByDomain = (cmds: readonly string[]): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const cmd of cmds) {
        const domain = cmd.split(/\s+/u)[1];
        if (domain) counts.set(domain, (counts.get(domain) ?? 0) + 1);
      }
      return counts;
    };

    // Confirm every renderer actually extracted and parsed the real prompt examples
    // covering ALL new P1 flags, commands, and mutually exclusive branches
    // (zero hardcoded bypass lists).
    const fullCommands = [...(validatedByTier.get("meta-instructions") ?? [])];
    const fullDomains = countByDomain(fullCommands);
    for (const domain of ["automation", "webhook", "agent", "memory"]) {
      expect(
        fullDomains.get(domain) ?? 0,
        `expected non-zero extracted commands for domain ${domain} in meta-instructions`,
      ).toBeGreaterThan(0);
    }
    for (const requiredToken of [
      "teamhub automation trigger-options",
      "teamhub automation create",
      "--in 30m",
      "--at <RFC3339>",
      "--work-item",
      "--effort",
      "--missed-run-grace",
      "--runs-in",
      "--results-to",
      "--mention-actor-id self",
      "--wait-run",
      "--wait-conclusion",
      "--wait-source github",
      "--wait-source linear",
      "--wait-source webhook",
      "--for 2h",
      "--for 4h",
      "--for 7d",
      "--by <RFC3339>",
      "--no-work-item",
      "--no-effort",
      "--no-missed-run-grace",
      "teamhub automation watch-pr owner/repo#n",
      "teamhub automation watch-pr stop owner/repo#n",
      "teamhub automation runs <id>",
      "teamhub automation cancel-run <id> --run <run-id>",
      "teamhub webhook create",
      "teamhub webhook check <hook-id>",
      "--where",
      "--contains",
      "--sample-headers",
      "teamhub agent list",
      "teamhub agent avatar set --agent-id <actor-id> --file <image-path>",
      "teamhub agent avatar set --agent-id <actor-id> --file <image-path> --auto-color",
      "teamhub agent avatar set --agent-id <actor-id> --figure <name>",
      "teamhub agent look-around get",
      "teamhub agent look-around run",
      "teamhub agent look-around set --focus",
      "teamhub agent look-around set --no-focus",
      "teamhub memory tidy",
    ]) {
      expect(
        fullCommands.some((c) => c.includes(requiredToken)),
        `expected dynamically extracted meta-instructions commands to include ${requiredToken}; extracted:\n${fullCommands.join("\n")}`,
      ).toBe(true);
    }

    const compactCommands = [
      ...(validatedByTier.get("compact-meta-instructions") ?? []),
    ];
    const compactDomains = countByDomain(compactCommands);
    for (const domain of ["automation", "agent", "memory"]) {
      expect(
        compactDomains.get(domain) ?? 0,
        `expected non-zero extracted commands for domain ${domain} in compact-meta-instructions`,
      ).toBeGreaterThan(0);
    }
    expect(
      compactCommands.some((c) =>
        c.startsWith("teamhub automation create --target-agent-id <actor-id>"),
      ),
    ).toBe(true);
    expect(
      compactCommands.some((c) => c === "teamhub automation trigger-options"),
    ).toBe(true);
    expect(compactCommands.some((c) => c === "teamhub memory tidy")).toBe(true);
    expect(compactCommands.some((c) => c === "teamhub agent list")).toBe(true);

    const minimalCommands = [
      ...(validatedByTier.get("minimal-meta-instructions") ?? []),
    ];
    const minimalDomains = countByDomain(minimalCommands);
    for (const domain of ["capabilities", "automation"]) {
      expect(
        minimalDomains.get(domain) ?? 0,
        `expected non-zero extracted commands for domain ${domain} in minimal-meta-instructions`,
      ).toBeGreaterThan(0);
    }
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

    // Negative proofs: broken flags, incompatible mutually exclusive branches,
    // and incomplete commands MUST be expanded by the dynamic extractor AND
    // rejected by real teamhub-cli parsing.
    const brokenPromptSnippets = [
      "(use teamhub automation update <id> to reschedule or edit).",
      "Mobilize via teamhub automation create --target-agent-id <actor-id>, or teamhub room create.",
      "One-off: teamhub automation create --in 30m.",
      "Use teamhub capabilities search and teamhub --help.",
      "Broken avatar combo: teamhub agent avatar set [--agent-id <actor-id>] [--file <image-path> | --figure <name>] [--color <#RRGGBB>] [--auto-color].",
      `Broken webhook check combo: teamhub webhook check <hook-id> [--payload '{"action":"published"}'] [--sample-headers '{"X-GitHub-Event":"release"}'].`,
      "Typo in second branch: teamhub automation watch-pr owner/repo#n [--for 2h | --bogus-flag 2h].",
      "Typo in clear flag: teamhub automation update <id> --no-bogus-field.",
    ];
    for (const snippet of brokenPromptSnippets) {
      const { commands } = extractPromptTeamHubCommands(snippet);
      expect(commands.length, snippet).toBeGreaterThan(0);
      let rejected = false;
      for (const cmd of commands) {
        try {
          await assertValidTeamHubCommand(cmd, `negative:${snippet}`);
        } catch {
          rejected = true;
          break;
        }
      }
      expect(
        rejected,
        `expected at least one expanded branch of broken snippet to fail CLI parsing: ${snippet}\nextracted:\n${commands.join("\n")}`,
      ).toBe(true);
    }
  });
});
