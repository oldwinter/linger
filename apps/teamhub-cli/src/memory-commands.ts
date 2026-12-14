import type { components as AgentApiComponents } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag } from "./input-issues.js";

type MemoryForgetScope = AgentApiComponents["schemas"]["MemoryForgetScope"];
type ForgetMemoryRequest = AgentApiComponents["schemas"]["ForgetMemoryRequest"];
type TidyMemoryRequest =
  AgentApiComponents["schemas"]["AgentTidyMemoryRequest"];

const MEMORY_FORGET_SCOPES = new Set<MemoryForgetScope>([
  "all",
  "user",
  "agent",
  "knowledge",
]);

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const forgetMemoryOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "fact",
    "scope",
    "user_memory",
    "agent_memory",
    "knowledge",
    "total_affected",
  ],
  properties: {
    fact: { type: "string" },
    scope: { enum: ["all", "user", "agent", "knowledge"] },
    user_memory: {
      type: "object",
      additionalProperties: false,
      required: ["updated", "removed_count", "removed_entries"],
      properties: {
        updated: { type: "boolean" },
        version: { type: "integer", minimum: 1 },
        removed_count: { type: "integer", minimum: 0 },
        removed_entries: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["section", "text"],
            properties: {
              section: { type: "string" },
              text: { type: "string" },
            },
          },
        },
      },
    },
    agent_memory: {
      type: "object",
      additionalProperties: false,
      required: [
        "agents_updated",
        "removed_count",
        "retired_recorded",
        "agents",
      ],
      properties: {
        agents_updated: { type: "integer", minimum: 0 },
        removed_count: { type: "integer", minimum: 0 },
        retired_recorded: { type: "integer", minimum: 0 },
        agents: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["agent_actor_id", "revision", "removed_lines"],
            properties: {
              agent_actor_id: { type: "string" },
              revision: { type: "integer", minimum: 1 },
              removed_lines: {
                type: "array",
                items: { type: "string" },
              },
            },
          },
        },
      },
    },
    knowledge: {
      type: "object",
      additionalProperties: false,
      required: [
        "session_facts_removed",
        "tracking_items_removed",
        "wiki_pages_excluded",
      ],
      properties: {
        session_facts_removed: { type: "integer", minimum: 0 },
        tracking_items_removed: { type: "integer", minimum: 0 },
        wiki_pages_excluded: {
          type: "array",
          items: { type: "string" },
        },
      },
    },
    total_affected: { type: "integer", minimum: 0 },
  },
} as const;

export const memoryCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["memory", "forget"],
    toolName: "forget_memory",
    description:
      "Atomically forget a fact across L1 user memory, L2 agent working memory (with 14-day anti-resurrection guard), and L3/L4 personal knowledge.",
    readOnly: false,
    tier: "B",
    schema: true,
    operationId: false,
    unavailableInTask:
      "memory forget is unavailable inside a Task context; ask the coordinator Room Meta instead.",
    discoveryTags: [
      "memory",
      "forget",
      "erase",
      "delete",
      "retire",
      "anti-resurrection",
      "wiki",
      "knowledge",
    ],
    discoveryAliases: [
      "forget memory",
      "erase fact",
      "delete memory",
      "remove memory",
    ],
    usage: [
      "--fact <text> [--agent-id <id>] [--scope all|user|agent|knowledge] [--reason <text>] [flags]",
    ],
    arguments: [],
    options: {
      "--fact": {
        description:
          "Fact text or phrase to forget across the selected memory layers (1-500 chars).",
      },
      "--scope": {
        description:
          "Memory layers to target: all (default), user (L1), agent (L2), or knowledge (L3/L4).",
      },
      "--agent-id": {
        description:
          "Optional Sponsor-owned Agent actor ID or management ID for L2 working memory.",
      },
      "--reason": {
        description:
          "Optional audit reason recorded in memory revision history (1-240 chars).",
      },
    },
    examples: [
      "teamhub memory forget --fact 'old staging password policy'",
      "teamhub memory forget --fact 'lives in Austin' --scope user --json",
      "teamhub memory forget --fact 'deprecated branch' --scope agent --agent-id actor_agent_1",
    ],
    notes: [
      "Removes matching lines via explicit forget so anti-silent-delete reconciliation will not restore them, and records 14-day anti-resurrection fingerprints.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["fact"],
      properties: {
        fact: { type: "string", minLength: 1, maxLength: 500 },
        scope: { enum: ["all", "user", "agent", "knowledge"] },
        agent_id: { type: "string", minLength: 1, maxLength: 128 },
        reason: { type: "string", minLength: 1, maxLength: 240 },
      },
    },
    outputSchema: forgetMemoryOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawFact = requiredOption(args, "--fact");
      const fact = rawFact.trim();
      if (!fact || [...fact].length > 500) {
        throw invalidFlag(
          "--fact",
          "invalid_value",
          "must be 1 to 500 characters.",
        );
      }
      const rawScope = option(args, "--scope");
      let scope: MemoryForgetScope | undefined;
      if (rawScope !== undefined) {
        const normalizedScope = rawScope.trim().toLowerCase();
        if (!MEMORY_FORGET_SCOPES.has(normalizedScope as MemoryForgetScope)) {
          throw invalidFlag(
            "--scope",
            "invalid_value",
            'must be one of "all", "user", "agent", or "knowledge".',
          );
        }
        scope = normalizedScope as MemoryForgetScope;
      }
      const rawAgentId = option(args, "--agent-id");
      let agentId: string | undefined;
      if (rawAgentId !== undefined) {
        const trimmed = rawAgentId.trim();
        if (!trimmed || trimmed.length > 128) {
          throw invalidFlag(
            "--agent-id",
            "invalid_value",
            "must be 1 to 128 characters.",
          );
        }
        agentId = trimmed;
      }
      const rawReason = option(args, "--reason");
      let reason: string | undefined;
      if (rawReason !== undefined) {
        const trimmed = rawReason.trim();
        if (!trimmed || [...trimmed].length > 240) {
          throw invalidFlag(
            "--reason",
            "invalid_value",
            "must be 1 to 240 characters.",
          );
        }
        reason = trimmed;
      }
      return {
        input: {
          fact,
          ...(scope ? { scope } : {}),
          ...(agentId ? { agent_id: agentId } : {}),
          ...(reason ? { reason } : {}),
        },
      };
    },
    async execute(input, { client }) {
      const body: ForgetMemoryRequest = {
        fact: String(input.fact),
        ...(typeof input.scope === "string"
          ? { scope: input.scope as MemoryForgetScope }
          : {}),
        ...(typeof input.agent_id === "string"
          ? { agent_id: input.agent_id }
          : {}),
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
      };
      return await teamHubData(
        client.api.POST("/api/agent/v1/memory/forget", { body }),
      );
    },
    render(result) {
      const userMem = (result.user_memory ?? {}) as Record<string, unknown>;
      const agentMem = (result.agent_memory ?? {}) as Record<string, unknown>;
      const knowledge = (result.knowledge ?? {}) as Record<string, unknown>;
      const wikiPages = Array.isArray(knowledge.wiki_pages_excluded)
        ? (knowledge.wiki_pages_excluded as string[])
        : [];
      const versionSuffix =
        typeof userMem.version === "number" ? ` (v${userMem.version})` : "";
      const wikiSuffix =
        wikiPages.length > 0 ? ` [${wikiPages.join(", ")}]` : "";
      return [
        `Forgot "${line(result.fact)}" (scope=${line(result.scope)}, total_affected=${line(result.total_affected)})`,
        `  L1 user memory: ${line(userMem.removed_count)} removed${versionSuffix}`,
        `  L2 agent memory: ${line(agentMem.removed_count)} lines removed across ${line(agentMem.agents_updated)} agent(s), ${line(agentMem.retired_recorded)} 14d guard(s) recorded`,
        `  L3/L4 knowledge: ${line(knowledge.session_facts_removed)} session fact(s), ${line(knowledge.tracking_items_removed)} tracking item(s), ${wikiPages.length} wiki page(s) excluded${wikiSuffix}`,
      ].join("\n");
    },
  },
  {
    command: ["memory", "tidy"],
    toolName: "tidy_memory",
    description:
      "Trigger an immediate working-memory Ops-Diff consolidation pass for yourself or a same-Sponsor specialist Agent.",
    readOnly: false,
    tier: "B",
    schema: true,
    operationId: false,
    unavailableInTask:
      "memory tidy is unavailable inside a Task context; ask the coordinator Room Meta instead.",
    discoveryTags: [
      "memory",
      "tidy",
      "consolidate",
      "cleanup",
      "compact",
      "dedupe",
      "working-memory",
    ],
    discoveryAliases: [
      "tidy memory",
      "consolidate memory",
      "clean up memory",
      "compact agent memory",
    ],
    usage: ["[--target-agent-id <actor-id>] [flags]"],
    arguments: [],
    options: {
      "--target-agent-id": {
        description:
          "Optional active General Agent Actor ID owned by your Sponsor; omit to tidy your own working memory.",
      },
    },
    examples: [
      "teamhub memory tidy",
      "teamhub memory tidy --target-agent-id actor_specialist_1 --json",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["agent_actor_id", "status", "message"],
      properties: {
        agent_actor_id: { type: "string" },
        status: {
          enum: ["started", "already_running", "rate_limited", "noop"],
        },
        message: { type: "string" },
        retry_after_seconds: { type: "integer", minimum: 0 },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const rawTarget = option(args, "--target-agent-id");
      let targetAgentId: string | undefined;
      if (rawTarget !== undefined) {
        const trimmed = rawTarget.trim();
        if (!trimmed || trimmed.length > 64) {
          throw invalidFlag(
            "--target-agent-id",
            "invalid_value",
            "must be 1 to 64 characters.",
          );
        }
        targetAgentId = trimmed;
      }
      return {
        input: targetAgentId ? { target_agent_id: targetAgentId } : {},
      };
    },
    async execute(input, { client }) {
      const body: TidyMemoryRequest = {
        ...(typeof input.target_agent_id === "string"
          ? { target_agent_id: input.target_agent_id }
          : {}),
      };
      return await teamHubData(
        client.api.POST("/api/agent/v1/memory/tidy", { body }),
      );
    },
    render(result) {
      const retry =
        typeof result.retry_after_seconds === "number" &&
        result.retry_after_seconds > 0
          ? ` (retry in ${result.retry_after_seconds}s)`
          : "";
      return `Memory tidy [${line(result.status)}] for ${line(result.agent_actor_id)}: ${line(result.message)}${retry}`;
    },
  },
];
