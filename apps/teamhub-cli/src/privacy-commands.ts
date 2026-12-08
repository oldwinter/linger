import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option, requiredOption } from "./command-input.js";
import { pendingConfirmationOutputSchema } from "./confirmation-contract.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, invalidInput } from "./input-issues.js";

type Json = Record<string, unknown>;
type PolicyMode = components["schemas"]["AgentPrivacyPolicyMode"];
type RoutingTier = components["schemas"]["AgentPrivacyRoutingTier"];
type TaskKind = components["schemas"]["AgentPrivacyTaskKind"];

const POLICY_MODES = new Set<PolicyMode>([
  "strict",
  "standard",
  "permissive",
  "off",
]);
const ROUTING_TIERS = new Set<RoutingTier>([
  "local_only",
  "local_first_escalate",
  "cloud_with_airlock",
  "cloud_direct",
]);
const TASK_KINDS = new Set<TaskKind>([
  "background_memory",
  "wiki_refresh",
  "proactive_shadow",
  "meeting_notes",
  "title_generation",
  "tool_review",
  "interactive_chat",
  "deep_coding",
  "task_delegation",
]);

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const hasFlag = (
  args: { readonly options: Record<string, readonly string[] | undefined> },
  name: string,
) => args.options[name] !== undefined;

function parseBooleanString(raw: string, flag: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw invalidFlag(flag, "invalid_value", 'must be "true" or "false".');
}

function parseBoundedInt(
  raw: string,
  flag: string,
  min: number,
  max: number,
): number {
  if (!/^-?\d+$/u.test(raw.trim())) {
    throw invalidFlag(flag, "invalid_type", "must be an integer.");
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `must be an integer between ${min} and ${max}.`,
    );
  }
  return value;
}

function parseUnitFloat(raw: string, flag: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag(
      flag,
      "invalid_value",
      "must be a number between 0 and 1.",
    );
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw invalidFlag(
      flag,
      "out_of_range",
      "must be a number between 0 and 1.",
    );
  }
  return value;
}

function parseOptionalReason(
  args: Parameters<CommandDefinition["normalize"]>[0],
): string | undefined {
  const raw = option(args, "--reason");
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) {
    throw invalidFlag(
      "--reason",
      "invalid_value",
      "must be 1 to 240 characters.",
    );
  }
  return trimmed;
}

const policyStateSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "mode",
    "block_categories",
    "max_high_risk_before_block",
    "local_classifier_enabled",
  ],
  properties: {
    mode: { enum: ["strict", "standard", "permissive", "off"] },
    block_categories: { type: "array", items: { type: "string" } },
    max_high_risk_before_block: { type: "integer", minimum: 0 },
    local_classifier_enabled: { type: "boolean" },
  },
} as const;

const routingEntrySchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "task_kind",
    "tier",
    "latency_budget_ms",
    "min_confidence",
    "max_consecutive_tool_errors",
    "max_schema_retries",
    "require_privacy_airlock_on_cloud",
  ],
  properties: {
    task_kind: { enum: [...TASK_KINDS] },
    tier: { enum: [...ROUTING_TIERS] },
    latency_budget_ms: { type: "integer", minimum: 0 },
    min_confidence: { type: "number", minimum: 0, maximum: 1 },
    max_consecutive_tool_errors: { type: "integer", minimum: 0 },
    max_schema_retries: { type: "integer", minimum: 0 },
    require_privacy_airlock_on_cloud: { type: "boolean" },
  },
} as const;

const savingsOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "computer_id",
    "month_key",
    "reference_model_id",
    "month_saved_usd",
    "total_saved_tokens",
    "local_offload_ratio_pct",
    "month_cloud_spent_usd",
    "total_local_calls",
    "total_cloud_calls",
    "total_escalated_calls",
    "pricing_models",
  ],
  properties: {
    computer_id: { type: "string" },
    month_key: { type: "string" },
    reference_model_id: { type: "string" },
    month_saved_usd: { type: "number", minimum: 0 },
    total_saved_tokens: { type: "integer", minimum: 0 },
    local_offload_ratio_pct: { type: "number", minimum: 0, maximum: 100 },
    month_cloud_spent_usd: { type: "number", minimum: 0 },
    total_local_calls: { type: "integer", minimum: 0 },
    total_cloud_calls: { type: "integer", minimum: 0 },
    total_escalated_calls: { type: "integer", minimum: 0 },
    pricing_models: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "model_id",
          "display_name",
          "input_usd_per_million",
          "output_usd_per_million",
        ],
        properties: {
          model_id: { type: "string" },
          display_name: { type: "string" },
          input_usd_per_million: { type: "number", minimum: 0 },
          output_usd_per_million: { type: "number", minimum: 0 },
        },
      },
    },
  },
} as const;

export const privacyCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["privacy", "status"],
    toolName: "privacy_status",
    description:
      "Read Privacy Airlock status and audit counts without exposing raw protected glossary plaintext.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: [
      "privacy",
      "airlock",
      "status",
      "policy",
      "glossary",
      "audit",
    ],
    discoveryAliases: ["privacy airlock status", "privacy overview"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub privacy status --json"],
    notes: [
      "Never returns raw glossary terms; only reports glossary_count and compact audit totals.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: [
        "computer_id",
        "online",
        "policy",
        "glossary_count",
        "pending_decision_count",
        "session_audit",
      ],
      properties: {
        computer_id: { type: "string" },
        online: { type: "boolean" },
        policy: policyStateSchema,
        glossary_count: { type: "integer", minimum: 0 },
        pending_decision_count: { type: "integer", minimum: 0 },
        session_audit: {
          type: "object",
          additionalProperties: false,
          required: [
            "total_requests",
            "pseudonymized_count",
            "blocked_count",
            "allowed_count",
            "total_masked",
            "total_rehydrated",
          ],
          properties: {
            total_requests: { type: "integer", minimum: 0 },
            pseudonymized_count: { type: "integer", minimum: 0 },
            blocked_count: { type: "integer", minimum: 0 },
            allowed_count: { type: "integer", minimum: 0 },
            total_masked: { type: "integer", minimum: 0 },
            total_rehydrated: { type: "integer", minimum: 0 },
          },
        },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/privacy/status");
      return await teamHubData(response);
    },
    render(result) {
      const policy = (result.policy ?? {}) as Json;
      const audit = (result.session_audit ?? {}) as Json;
      return [
        `Privacy Airlock (${line(result.computer_id)}): mode=${line(policy.mode)}  online=${line(result.online)}  classifier=${line(policy.local_classifier_enabled)}`,
        `Glossary: ${line(result.glossary_count)} protected term(s)  Pending intercepts: ${line(result.pending_decision_count)}`,
        `Audit: requests=${line(audit.total_requests)} masked=${line(audit.total_masked)} blocked=${line(audit.blocked_count)}`,
      ].join("\n");
    },
  },
  {
    command: ["privacy", "savings", "get"],
    toolName: "privacy_savings_get",
    description:
      "Read monthly cloud cost savings and local offload ratio from the Privacy Router.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["privacy", "savings", "cost", "offload", "tokens"],
    discoveryAliases: ["privacy cost savings", "local offload savings"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub privacy savings get --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: savingsOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/privacy/savings");
      return await teamHubData(response);
    },
    render(result) {
      return [
        `Privacy Savings (${line(result.month_key)}, ref=${line(result.reference_model_id)}): $${line(result.month_saved_usd)} saved`,
        `Offload: ${line(result.local_offload_ratio_pct)}%  Tokens saved: ${line(result.total_saved_tokens)}  Calls local/cloud/escalated: ${line(result.total_local_calls)}/${line(result.total_cloud_calls)}/${line(result.total_escalated_calls)}`,
      ].join("\n");
    },
  },
  {
    command: ["privacy", "savings", "set-reference"],
    toolName: "privacy_savings_set_reference",
    description:
      "Set the cloud reference model used to estimate Privacy Router cost savings.",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["privacy", "savings", "reference", "model"],
    usage: ["<model-id> [flags]"],
    arguments: [
      "<model-id>  Cloud reference model identifier (for example claude-sonnet-4-5).",
    ],
    options: {},
    examples: [
      "teamhub privacy savings set-reference claude-sonnet-4-5 --json",
    ],
    notes: ["Requires AnotherMe running for the deployment host owner."],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["model_id"],
      properties: {
        model_id: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    outputSchema: savingsOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const modelId = args.positionals[0]!.trim();
      if (!modelId || modelId.length > 128) {
        throw invalidInput("Provide a valid model ID.", [
          inputIssue("model_id", "invalid_value", "must be 1-128 characters."),
        ]);
      }
      return { input: { model_id: modelId } };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.PUT(
        "/api/agent/v1/privacy/savings/reference-model",
        {
          body: {
            model_id: String(input.model_id),
            ...(operationId ? { operation_id: operationId } : {}),
          },
        },
      );
      return await teamHubData(response);
    },
    render(result) {
      return `Updated savings reference model to ${line(result.reference_model_id)} ($${line(result.month_saved_usd)} saved in ${line(result.month_key)}).`;
    },
  },
  {
    command: ["privacy", "policy", "set"],
    toolName: "privacy_policy_set",
    description:
      "Update Privacy Airlock policy; tightening applies immediately while any downgrade requires Sponsor confirmation (exit 6).",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: [
      "privacy",
      "policy",
      "airlock",
      "strict",
      "standard",
      "permissive",
      "off",
    ],
    usage: [
      "[--mode strict|standard|permissive|off] [--block-categories a,b] [--max-high-risk <n>] [--local-classifier true|false] [--reason <text>]",
    ],
    arguments: [],
    options: {
      "--mode": {
        description: "Policy posture: strict, standard, permissive, or off.",
      },
      "--block-categories": {
        description: "Comma-separated entity categories to block.",
      },
      "--max-high-risk": {
        description:
          "Maximum high-risk entities allowed before blocking (0-1000).",
      },
      "--local-classifier": {
        description: "Enable or disable local classifier: true or false.",
      },
      "--reason": {
        description:
          "Optional short rationale shown on Sponsor confirmation cards if downgraded.",
      },
    },
    examples: [
      "teamhub privacy policy set --mode strict --json",
      'teamhub privacy policy set --mode permissive --reason "Local smoke test" --json',
    ],
    notes: [
      "Server compares against the live policy and dynamically escalates any posture downgrade to a Tier C Sponsor confirmation card (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { enum: ["strict", "standard", "permissive", "off"] },
        block_categories: { type: "array", items: { type: "string" } },
        max_high_risk_before_block: {
          type: "integer",
          minimum: 0,
          maximum: 1000,
        },
        local_classifier_enabled: { type: "boolean" },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["applied", "computer_id", "policy"],
          properties: {
            applied: { type: "boolean" },
            computer_id: { type: "string" },
            policy: policyStateSchema,
          },
        },
        pendingConfirmationOutputSchema,
      ],
    },
    async normalize(args) {
      assertPositionals(args, 0);
      const input: Json = {};
      const rawMode = option(args, "--mode")?.trim();
      if (rawMode !== undefined) {
        if (!POLICY_MODES.has(rawMode as PolicyMode)) {
          throw invalidFlag(
            "--mode",
            "invalid_value",
            "must be strict, standard, permissive, or off.",
          );
        }
        input.mode = rawMode;
      }
      const rawCats = option(args, "--block-categories");
      if (rawCats !== undefined) {
        input.block_categories = rawCats
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);
      }
      const rawMax = option(args, "--max-high-risk");
      if (rawMax !== undefined) {
        input.max_high_risk_before_block = parseBoundedInt(
          rawMax,
          "--max-high-risk",
          0,
          1000,
        );
      }
      const rawClassifier = option(args, "--local-classifier");
      if (rawClassifier !== undefined) {
        input.local_classifier_enabled = parseBooleanString(
          rawClassifier,
          "--local-classifier",
        );
      }
      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      if (
        input.mode === undefined &&
        input.block_categories === undefined &&
        input.max_high_risk_before_block === undefined &&
        input.local_classifier_enabled === undefined
      ) {
        throw invalidInput("Provide at least one policy setting to change.", [
          inputIssue(
            "--mode",
            "missing",
            "specify --mode, --block-categories, --max-high-risk, or --local-classifier.",
          ),
        ]);
      }
      return { input };
    },
    async execute(input, { client, operationId }) {
      const body: components["schemas"]["AgentPrivacyPolicySetRequest"] = {
        ...(input.mode !== undefined ? { mode: input.mode as PolicyMode } : {}),
        ...(Array.isArray(input.block_categories)
          ? { block_categories: input.block_categories as string[] }
          : {}),
        ...(typeof input.max_high_risk_before_block === "number"
          ? { max_high_risk_before_block: input.max_high_risk_before_block }
          : {}),
        ...(typeof input.local_classifier_enabled === "boolean"
          ? { local_classifier_enabled: input.local_classifier_enabled }
          : {}),
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
        ...(operationId ? { operation_id: operationId } : {}),
      };
      const response = client.api.POST("/api/agent/v1/privacy/policy", {
        body,
      });
      return await teamHubData(response);
    },
    render(result) {
      const policy = (result.policy ?? {}) as Json;
      return `Updated privacy policy on ${line(result.computer_id)}: mode=${line(policy.mode)} classifier=${line(policy.local_classifier_enabled)}.`;
    },
  },
  {
    command: ["privacy", "routing", "list"],
    toolName: "privacy_routing_list",
    description: "List per-task hybrid local/cloud privacy routing policies.",
    readOnly: true,
    tier: "A",
    schema: true,
    operationId: false,
    discoveryTags: ["privacy", "routing", "hybrid", "local_only", "airlock"],
    usage: ["[flags]"],
    arguments: [],
    options: {},
    examples: ["teamhub privacy routing list --json"],
    notes: [],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["computer_id", "routes"],
      properties: {
        computer_id: { type: "string" },
        routes: { type: "array", items: routingEntrySchema },
      },
    },
    async normalize(args) {
      assertPositionals(args, 0);
      return { input: {} };
    },
    async execute(_input, { client }) {
      const response = client.api.GET("/api/agent/v1/privacy/routing");
      return await teamHubData(response);
    },
    render(result) {
      const routes = Array.isArray(result.routes)
        ? (result.routes as Json[])
        : [];
      const lines = [`Privacy routing (${line(result.computer_id)}):`];
      for (const route of routes) {
        lines.push(
          `  ${line(route.task_kind)}  tier=${line(route.tier)}  airlock=${line(route.require_privacy_airlock_on_cloud)}`,
        );
      }
      return lines.join("\n");
    },
  },
  {
    command: ["privacy", "routing", "set"],
    toolName: "privacy_routing_set",
    description:
      "Update a task kind's hybrid routing tier; any downgrade or disabling cloud airlock requires Sponsor confirmation (exit 6).",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: [
      "privacy",
      "routing",
      "tier",
      "local_only",
      "cloud_with_airlock",
      "cloud_direct",
    ],
    usage: [
      "<task-kind> [--tier local_only|local_first_escalate|cloud_with_airlock|cloud_direct] [--require-airlock true|false] [--reason <text>]",
    ],
    arguments: [`<task-kind>  One of: ${[...TASK_KINDS].join(", ")}.`],
    options: {
      "--tier": {
        description:
          "Routing tier: local_only, local_first_escalate, cloud_with_airlock, or cloud_direct.",
      },
      "--require-airlock": {
        description:
          "Require Privacy Airlock on cloud escalation: true or false.",
      },
      "--latency-budget-ms": {
        description: "Optional latency budget in milliseconds (1-3600000).",
      },
      "--min-confidence": {
        description: "Optional minimum confidence threshold (0-1).",
      },
      "--reason": {
        description:
          "Optional short rationale shown on Sponsor confirmation cards if downgraded.",
      },
    },
    examples: [
      "teamhub privacy routing set background_memory --tier local_only --json",
    ],
    notes: [
      "Requires deployment host owner. Tightening toward local with airlock applies immediately; downgrades escalate to Tier C (exit 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["task_kind"],
      properties: {
        task_kind: { enum: [...TASK_KINDS] },
        tier: { enum: [...ROUTING_TIERS] },
        require_privacy_airlock_on_cloud: { type: "boolean" },
        latency_budget_ms: { type: "integer", minimum: 1, maximum: 3600000 },
        min_confidence: { type: "number", minimum: 0, maximum: 1 },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["applied", "computer_id", "route"],
          properties: {
            applied: { type: "boolean" },
            computer_id: { type: "string" },
            route: routingEntrySchema,
          },
        },
        pendingConfirmationOutputSchema,
      ],
    },
    async normalize(args) {
      assertPositionals(args, 1);
      const taskKind = args.positionals[0]!.trim();
      if (!TASK_KINDS.has(taskKind as TaskKind)) {
        throw invalidInput("Provide a valid task kind.", [
          inputIssue(
            "task_kind",
            "invalid_value",
            `must be one of ${[...TASK_KINDS].join(", ")}.`,
          ),
        ]);
      }
      const input: Json = { task_kind: taskKind };
      const rawTier = option(args, "--tier")?.trim();
      if (rawTier !== undefined) {
        if (!ROUTING_TIERS.has(rawTier as RoutingTier)) {
          throw invalidFlag(
            "--tier",
            "invalid_value",
            `must be one of ${[...ROUTING_TIERS].join(", ")}.`,
          );
        }
        input.tier = rawTier;
      }
      const rawAirlock = option(args, "--require-airlock");
      if (rawAirlock !== undefined) {
        input.require_privacy_airlock_on_cloud = parseBooleanString(
          rawAirlock,
          "--require-airlock",
        );
      }
      const rawLatency = option(args, "--latency-budget-ms");
      if (rawLatency !== undefined) {
        input.latency_budget_ms = parseBoundedInt(
          rawLatency,
          "--latency-budget-ms",
          1,
          3600000,
        );
      }
      const rawConf = option(args, "--min-confidence");
      if (rawConf !== undefined) {
        input.min_confidence = parseUnitFloat(rawConf, "--min-confidence");
      }
      const reason = parseOptionalReason(args);
      if (reason !== undefined) input.reason = reason;
      if (
        input.tier === undefined &&
        input.require_privacy_airlock_on_cloud === undefined &&
        input.latency_budget_ms === undefined &&
        input.min_confidence === undefined
      ) {
        throw invalidInput("Provide at least one routing field to update.", [
          inputIssue(
            "--tier",
            "missing",
            "specify --tier, --require-airlock, --latency-budget-ms, or --min-confidence.",
          ),
        ]);
      }
      return { input };
    },
    async execute(input, { client, operationId }) {
      const body: components["schemas"]["AgentPrivacyRoutingSetRequest"] = {
        task_kind: input.task_kind as TaskKind,
        ...(input.tier !== undefined
          ? { tier: input.tier as RoutingTier }
          : {}),
        ...(typeof input.require_privacy_airlock_on_cloud === "boolean"
          ? {
              require_privacy_airlock_on_cloud:
                input.require_privacy_airlock_on_cloud,
            }
          : {}),
        ...(typeof input.latency_budget_ms === "number"
          ? { latency_budget_ms: input.latency_budget_ms }
          : {}),
        ...(typeof input.min_confidence === "number"
          ? { min_confidence: input.min_confidence }
          : {}),
        ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
        ...(operationId ? { operation_id: operationId } : {}),
      };
      const response = client.api.POST("/api/agent/v1/privacy/routing/set", {
        body,
      });
      return await teamHubData(response);
    },
    render(result) {
      const route = (result.route ?? {}) as Json;
      return `Updated routing for ${line(route.task_kind)}: tier=${line(route.tier)} airlock=${line(route.require_privacy_airlock_on_cloud)}.`;
    },
  },
  {
    command: ["privacy", "glossary", "add"],
    toolName: "privacy_glossary_add",
    description:
      "Add or update one protected term in the Privacy Airlock glossary (never replaces the full glossary).",
    readOnly: false,
    tier: "B",
    schema: true,
    discoveryTags: ["privacy", "glossary", "term", "redact", "mask"],
    usage: ["<term> --category <category> [--case-sensitive] [--whole-word]"],
    arguments: ["<term>  Protected term to mask before cloud escalation."],
    options: {
      "--category": {
        description: "Entity category token (for example project_code or pii).",
      },
      "--case-sensitive": {
        description: "Match exact letter case.",
        boolean: true,
      },
      "--whole-word": {
        description: "Match whole-word boundaries only.",
        boolean: true,
      },
    },
    examples: [
      'teamhub privacy glossary add "Project-Atlas" --category project_code --json',
    ],
    notes: [
      "Appends or updates a single entry; full-array replace is never exposed to the CLI.",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["term", "category"],
      properties: {
        term: { type: "string", minLength: 1, maxLength: 256 },
        category: { type: "string", minLength: 1, maxLength: 64 },
        case_sensitive: { type: "boolean" },
        whole_word: { type: "boolean" },
      },
    },
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["added", "computer_id", "glossary_count"],
      properties: {
        added: { type: "boolean" },
        computer_id: { type: "string" },
        glossary_count: { type: "integer", minimum: 0 },
      },
    },
    async normalize(args) {
      assertPositionals(args, 1);
      const term = args.positionals[0]!.trim();
      if (!term || term.length > 256) {
        throw invalidInput("Provide a valid glossary term.", [
          inputIssue("term", "invalid_value", "must be 1-256 characters."),
        ]);
      }
      const category = requiredOption(args, "--category").trim();
      if (!category || category.length > 64) {
        throw invalidFlag("--category", "invalid_value", "must be 1-64 chars.");
      }
      return {
        input: {
          term,
          category,
          ...(hasFlag(args, "--case-sensitive")
            ? { case_sensitive: true }
            : {}),
          ...(hasFlag(args, "--whole-word") ? { whole_word: true } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/privacy/glossary/add", {
        body: {
          term: String(input.term),
          category: String(input.category),
          ...(input.case_sensitive === true ? { case_sensitive: true } : {}),
          ...(input.whole_word === true ? { whole_word: true } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
    render(result) {
      return `Protected glossary updated on ${line(result.computer_id)} (${line(result.glossary_count)} total term(s)).`;
    },
  },
  {
    command: ["privacy", "glossary", "remove"],
    toolName: "privacy_glossary_remove",
    description:
      "Request Sponsor confirmation (exit 6) to remove one protected term from the Privacy Airlock glossary.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["privacy", "glossary", "remove", "delete"],
    usage: ["<term> [--reason <text>]"],
    arguments: ["<term>  Protected term to remove."],
    options: {
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      'teamhub privacy glossary remove "Project-Atlas" --reason "Project launched" --json',
    ],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["term"],
      properties: {
        term: { type: "string", minLength: 1, maxLength: 256 },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 1);
      const term = args.positionals[0]!.trim();
      if (!term || term.length > 256) {
        throw invalidInput("Provide a valid glossary term.", [
          inputIssue("term", "invalid_value", "must be 1-256 characters."),
        ]);
      }
      const reason = parseOptionalReason(args);
      return {
        input: {
          term,
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST(
        "/api/agent/v1/privacy/glossary/remove",
        {
          body: {
            term: String(input.term),
            ...(typeof input.reason === "string"
              ? { reason: input.reason }
              : {}),
            ...(operationId ? { operation_id: operationId } : {}),
          },
        },
      );
      return await teamHubData(response);
    },
  },
  {
    command: ["privacy", "glossary", "clear"],
    toolName: "privacy_glossary_clear",
    description:
      "Request Sponsor confirmation (exit 6) to clear all protected Privacy Airlock glossary terms.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["privacy", "glossary", "clear", "wipe"],
    usage: ["[--reason <text>]"],
    arguments: [],
    options: {
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: [
      'teamhub privacy glossary clear --reason "Reset glossary" --json',
    ],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const reason = parseOptionalReason(args);
      return {
        input: {
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/privacy/glossary/clear", {
        body: {
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
  {
    command: ["privacy", "vault", "clear"],
    toolName: "privacy_vault_clear",
    description:
      "Request Sponsor confirmation (exit 6) to purge a session's pseudonym vault.",
    readOnly: false,
    tier: "C",
    approval: "confirm",
    schema: true,
    discoveryTags: ["privacy", "vault", "clear", "purge", "session"],
    usage: ["--session <session-id> [--reason <text>]"],
    arguments: [],
    options: {
      "--session": {
        description:
          "Session identifier whose pseudonym vault should be purged.",
      },
      "--reason": {
        description: "Optional rationale shown on the confirmation card.",
      },
    },
    examples: ["teamhub privacy vault clear --session default --json"],
    notes: [
      "Always requires Sponsor approval via cli_action_confirmation (exit code 6).",
    ],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["session_id"],
      properties: {
        session_id: { type: "string", minLength: 1, maxLength: 128 },
        reason: { type: "string", maxLength: 240 },
      },
    },
    outputSchema: pendingConfirmationOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const sessionId = requiredOption(args, "--session").trim();
      if (!sessionId || sessionId.length > 128) {
        throw invalidFlag("--session", "invalid_value", "must be 1-128 chars.");
      }
      const reason = parseOptionalReason(args);
      return {
        input: {
          session_id: sessionId,
          ...(reason !== undefined ? { reason } : {}),
        },
      };
    },
    async execute(input, { client, operationId }) {
      const response = client.api.POST("/api/agent/v1/privacy/vault/clear", {
        body: {
          session_id: String(input.session_id),
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
          ...(operationId ? { operation_id: operationId } : {}),
        },
      });
      return await teamHubData(response);
    },
  },
];
