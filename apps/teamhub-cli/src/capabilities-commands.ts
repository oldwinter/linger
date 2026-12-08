import type { CommandDefinition, CommandTier } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { inputIssue, invalidInput } from "./input-issues.js";

const capabilitiesSearchInputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["query"],
  properties: {
    query: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Intent, keyword, domain, or command phrase.",
    },
    domain: {
      type: "string",
      minLength: 1,
      maxLength: 64,
      description: "Optional top-level command group filter.",
    },
    tier: {
      enum: ["A", "B", "C"],
      description: "Optional security tier filter.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 30,
      description: "Maximum number of matching commands to return (default 5).",
    },
  },
} as const;

const capabilitiesSearchOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["query", "total_matches", "matches"],
  properties: {
    query: { type: "string" },
    domain: { type: "string" },
    tier: { enum: ["A", "B", "C"] },
    total_matches: { type: "integer", minimum: 0 },
    matches: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "command",
          "domain",
          "description",
          "tier",
          "read_only",
          "approval",
          "usage",
          "schema_command",
          "score",
        ],
        properties: {
          command: { type: "string" },
          domain: { type: "string" },
          description: { type: "string" },
          tier: { enum: ["A", "B", "C"] },
          read_only: { type: "boolean" },
          approval: { enum: ["allow", "confirm", "judge"] },
          usage: { type: "string" },
          recommended_invocation: { type: "string" },
          schema_command: { type: "string" },
          score: { type: "number", minimum: 0 },
          matched_terms: {
            type: "array",
            items: { type: "string" },
          },
        },
      },
    },
  },
} as const;

export const capabilitiesCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["capabilities", "search"],
    toolName: "search_capabilities",
    description:
      "Search available CLI commands offline by English or Chinese intent without credentials.",
    readOnly: true,
    tier: "A",
    offline: true,
    schema: true,
    operationId: false,
    discoveryTags: [
      "capabilities",
      "discover",
      "find",
      "search",
      "commands",
      "offline",
      "catalog",
    ],
    discoveryAliases: [
      "discover commands",
      "find capability",
      "search cli commands",
    ],
    usage: ["<query> [flags]"],
    arguments: [
      "<query>  Intent, keyword, domain, or command phrase (English or Chinese).",
    ],
    options: {
      "--domain": {
        description:
          "Limit matches to one top-level command group (for example docs or image-gen).",
      },
      "--tier": {
        description: "Limit matches to security tier A, B, or C.",
      },
      "--limit": {
        description: "Maximum matches to return, 1-30 (default 5).",
      },
    },
    examples: [
      'teamhub capabilities search "local image" --json',
      'teamhub capabilities search "docs" --tier A --limit 5 --json',
    ],
    notes: [
      "Runs completely offline before loading TeamHub configuration or credentials.",
      "Inspect any returned command's exact contract with its schema_command.",
    ],
    inputSchema: capabilitiesSearchInputSchema,
    outputSchema: capabilitiesSearchOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const rawQuery = args.positionals[0]!.trim();
      if (!rawQuery || rawQuery.length > 200) {
        throw invalidInput("Provide a search query of 1 to 200 characters.", [
          inputIssue(
            "query",
            "invalid_value",
            "must be 1 to 200 non-whitespace characters.",
          ),
        ]);
      }
      const domain = option(args, "--domain")?.trim();
      if (domain !== undefined && (!domain || domain.length > 64)) {
        throw invalidInput("Provide a valid --domain name.", [
          inputIssue(
            "--domain",
            "invalid_value",
            "must be 1 to 64 non-whitespace characters.",
          ),
        ]);
      }
      const rawTier = option(args, "--tier")?.trim().toUpperCase();
      if (rawTier !== undefined && !["A", "B", "C"].includes(rawTier)) {
        throw invalidInput("Use A, B, or C for --tier.", [
          inputIssue(
            "--tier",
            "invalid_value",
            `must be one of A, B, C; got ${JSON.stringify(rawTier)}.`,
          ),
        ]);
      }
      const rawLimit = option(args, "--limit");
      let limit: number | undefined;
      if (rawLimit !== undefined) {
        if (!/^\d+$/u.test(rawLimit)) {
          throw invalidInput("Provide a valid --limit.", [
            inputIssue(
              "--limit",
              "out_of_range",
              `must be an integer from 1 to 30; got ${rawLimit}.`,
            ),
          ]);
        }
        limit = Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30) {
          throw invalidInput("Provide a valid --limit.", [
            inputIssue(
              "--limit",
              "out_of_range",
              `must be an integer from 1 to 30; got ${rawLimit}.`,
            ),
          ]);
        }
      }
      return {
        input: {
          query: rawQuery,
          ...(domain !== undefined ? { domain } : {}),
          ...(rawTier !== undefined ? { tier: rawTier } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    },
    async offlineExecute(input) {
      // Dynamic import isolates the compiled synonym index into a lazy split
      // chunk (`teamhub-chunks/capabilities-index-*.js`) so ordinary commands
      // pay zero startup or memory cost.
      const [
        { searchCapabilities },
        { commandDefinitions },
        { resolveCommandApproval },
      ] = await Promise.all([
        import("./capabilities-index.js"),
        import("./domain-commands.js"),
        import("./command-manifest.js"),
      ]);
      const result = searchCapabilities(
        String(input.query),
        commandDefinitions,
        {
          ...(typeof input.domain === "string" ? { domain: input.domain } : {}),
          ...(typeof input.tier === "string"
            ? { tier: input.tier as CommandTier }
            : {}),
          ...(typeof input.limit === "number" ? { limit: input.limit } : {}),
          resolveApproval: resolveCommandApproval,
        },
      );
      return result as unknown as Record<string, unknown>;
    },
    render(result) {
      const matches = (result.matches ?? []) as Record<string, unknown>[];
      if (!matches.length) {
        return `No matching CLI capabilities for "${displayText(result.query)}".`;
      }
      const lines = [
        `Found ${displayText(result.total_matches)} capability match(es) for "${displayText(result.query)}" (showing ${matches.length}):`,
      ];
      for (const match of matches) {
        lines.push(
          `  ${displayText(match.command)}  [Tier ${displayText(match.tier)} | ${displayText(match.approval)}] — ${displayText(match.description)}`,
        );
        if (typeof match.recommended_invocation === "string") {
          lines.push(`    Try: ${displayText(match.recommended_invocation)}`);
        }
        lines.push(`    Schema: ${displayText(match.schema_command)}`);
      }
      return lines.join("\n");
    },
  },
];
