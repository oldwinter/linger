import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import {
  assertPositionals,
  oneOf,
  option,
  requiredOption,
  values,
} from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import { inputIssue, invalidFlag, usageError } from "./input-issues.js";

type Json = Record<string, unknown>;
type ConfigUpdateBody =
  components["schemas"]["AgentLookAroundConfigUpdateRequest"];
type SuggestionCreateBody =
  components["schemas"]["AgentLookAroundSuggestionCreateRequest"];
type CadencePreset = components["schemas"]["LookAroundCadencePreset"];
type SuggestionCategory = components["schemas"]["LookAroundSuggestionCategory"];
type SuggestionPriority = components["schemas"]["LookAroundSuggestionPriority"];

const CADENCE_PRESETS = new Set<CadencePreset>([
  "weekdays_4h",
  "daily",
  "custom_hours",
]);
const SUGGESTION_CATEGORIES = new Set<SuggestionCategory>([
  "pr_review",
  "ci_failure",
  "issue_triage",
  "stale_branch",
  "code_health",
  "channel_followup",
  "general",
]);
const SUGGESTION_PRIORITIES = new Set<SuggestionPriority>([
  "low",
  "medium",
  "high",
  "urgent",
]);
const STATUS_FILTERS = new Set([
  "open",
  "promoted",
  "dismissed",
  "snoozed",
  "all",
]);

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function parseIntegerFlag(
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

function renderLookAroundConfig(result: Json): string {
  const enabled = result.enabled === true ? "enabled" : "disabled";
  const preset = line(result.cadence_preset || "weekdays_4h");
  const interval = line(result.interval_hours ?? 4);
  const days = result.weekdays_only === false ? "all days" : "weekdays";
  const window = `${line(result.active_hours_start ?? 8)}:00-${line(result.active_hours_end ?? 20)}:00 ${line(result.timezone || "UTC")}`;
  const policy = line(result.policy_mode || "read_only_sweep");
  const status = line(result.last_status || "idle");
  const failures = line(result.consecutive_failures ?? 0);
  const maxActive = line(result.max_active_suggestions ?? 5);
  const featured = line(result.featured_suggestions_limit ?? 3);
  const repos = Array.isArray(result.scope_repos)
    ? (result.scope_repos as unknown[]).map(line).filter(Boolean)
    : [];
  const channels = Array.isArray(result.scope_channels)
    ? (result.scope_channels as unknown[]).map(line).filter(Boolean)
    : [];

  const rows = [
    `Look Around: ${enabled}  [${policy}]`,
    `Schedule: ${preset} (every ${interval}h, ${days}, ${window})`,
    `Status: ${status}  consecutive_failures=${failures}  queue_cap=${maxActive} (featured=${featured})`,
  ];
  if (result.next_run_at) {
    rows.push(`Next run: ${line(result.next_run_at)}`);
  }
  if (result.last_run_at) {
    rows.push(`Last run: ${line(result.last_run_at)}`);
  }
  if (result.auto_disabled_reason) {
    rows.push(`Auto-disabled: ${line(result.auto_disabled_reason)}`);
  }
  if (result.last_error) {
    rows.push(`Last error: ${line(result.last_error)}`);
  }
  rows.push(`Repos: ${repos.length ? repos.join(", ") : "(none)"}`);
  rows.push(`Channels: ${channels.length ? channels.join(", ") : "(none)"}`);
  return rows.join("\n");
}

const lookAroundGet: CommandDefinition = {
  command: ["agent", "look-around", "get"],
  toolName: "get_look_around_config",
  operationId: false,
  readOnly: true,
  description:
    "Show this Agent's proactive read-only Look Around schedule configuration and health status.",
  usage: ["teamhub agent look-around get"],
  options: {},
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      agent_actor_id: { type: "string" },
      enabled: { type: "boolean" },
      cadence_preset: { type: "string" },
      policy_mode: { type: "string" },
      last_status: { type: "string" },
    },
    required: [
      "agent_actor_id",
      "enabled",
      "cadence_preset",
      "policy_mode",
      "last_status",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    return { input: {} };
  },
  execute: async (_input, context) =>
    await teamHubData(
      context.client.api.GET("/api/agent/v1/look-around/config"),
    ),
  render: renderLookAroundConfig,
};

const lookAroundSet: CommandDefinition = {
  command: ["agent", "look-around", "set"],
  toolName: "update_look_around_config",
  operationId: false,
  readOnly: false,
  description:
    "Update this Agent's proactive Look Around schedule, cadence, or watched repositories and channels.",
  usage: [
    "teamhub agent look-around set [--on|--off] [--preset <weekdays_4h|daily|custom_hours>] [--interval-hours <n>] [--timezone <tz>] [--repo <owner/repo>] [--channel <name>]",
  ],
  options: {
    "--on": {
      description: "Enable scheduled Look Around sweeps.",
      boolean: true,
    },
    "--off": {
      description: "Disable scheduled Look Around sweeps.",
      boolean: true,
    },
    "--preset": {
      description: "Cadence preset: weekdays_4h, daily, or custom_hours.",
    },
    "--interval-hours": {
      description: "Hours between sweeps (1-168).",
    },
    "--weekdays-only": {
      description: "Restrict scheduled sweeps to Monday-Friday.",
      boolean: true,
    },
    "--all-days": {
      description: "Allow scheduled sweeps on weekends too.",
      boolean: true,
    },
    "--start-hour": {
      description: "Active window start hour (0-23).",
    },
    "--end-hour": {
      description: "Active window end hour (1-24).",
    },
    "--timezone": {
      description: "IANA timezone name (for example UTC or Asia/Shanghai).",
    },
    "--max-duration": {
      description: "Per-sweep time limit in seconds (60-1800).",
    },
    "--max-active": {
      description: "Maximum active open suggestions in the queue (1-20).",
    },
    "--featured-limit": {
      description: "Maximum featured suggestions highlighted in UI (1-10).",
    },
    "--repo": {
      description: "Repository to inspect during sweeps (repeatable).",
      repeatable: true,
    },
    "--channel": {
      description: "Channel to inspect during sweeps (repeatable).",
      repeatable: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      enabled: { type: "boolean" },
      cadence_preset: {
        type: "string",
        enum: ["weekdays_4h", "daily", "custom_hours"],
      },
      interval_hours: { type: "integer", minimum: 1, maximum: 168 },
      weekdays_only: { type: "boolean" },
      active_hours_start: { type: "integer", minimum: 0, maximum: 23 },
      active_hours_end: { type: "integer", minimum: 1, maximum: 24 },
      timezone: { type: "string" },
      max_duration_sec: { type: "integer", minimum: 60, maximum: 1800 },
      max_active_suggestions: { type: "integer", minimum: 1, maximum: 20 },
      featured_suggestions_limit: { type: "integer", minimum: 1, maximum: 10 },
      scope_repos: { type: "array", items: { type: "string" } },
      scope_channels: { type: "array", items: { type: "string" } },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      agent_actor_id: { type: "string" },
      enabled: { type: "boolean" },
      cadence_preset: { type: "string" },
      policy_mode: { type: "string" },
      last_status: { type: "string" },
    },
    required: [
      "agent_actor_id",
      "enabled",
      "cadence_preset",
      "policy_mode",
      "last_status",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const body: ConfigUpdateBody = {};
    const toggle = oneOf(args, ["--on", "--off"], false);
    if (toggle === "--on") body.enabled = true;
    if (toggle === "--off") body.enabled = false;

    const days = oneOf(args, ["--weekdays-only", "--all-days"], false);
    if (days === "--weekdays-only") body.weekdays_only = true;
    if (days === "--all-days") body.weekdays_only = false;

    const preset = option(args, "--preset");
    if (preset !== undefined) {
      if (!CADENCE_PRESETS.has(preset as CadencePreset)) {
        throw invalidFlag(
          "--preset",
          "invalid_value",
          "must be weekdays_4h, daily, or custom_hours.",
        );
      }
      body.cadence_preset = preset as CadencePreset;
    }

    const intervalHours = option(args, "--interval-hours");
    if (intervalHours !== undefined) {
      body.interval_hours = parseIntegerFlag(
        intervalHours,
        "--interval-hours",
        1,
        168,
      );
    }

    const startHour = option(args, "--start-hour");
    if (startHour !== undefined) {
      body.active_hours_start = parseIntegerFlag(
        startHour,
        "--start-hour",
        0,
        23,
      );
    }

    const endHour = option(args, "--end-hour");
    if (endHour !== undefined) {
      body.active_hours_end = parseIntegerFlag(endHour, "--end-hour", 1, 24);
    }

    const timezone = option(args, "--timezone");
    if (timezone !== undefined) {
      if (!timezone.trim()) {
        throw invalidFlag("--timezone", "invalid_value", "must not be empty.");
      }
      body.timezone = timezone.trim();
    }

    const maxDuration = option(args, "--max-duration");
    if (maxDuration !== undefined) {
      body.max_duration_sec = parseIntegerFlag(
        maxDuration,
        "--max-duration",
        60,
        1800,
      );
    }

    const maxActive = option(args, "--max-active");
    if (maxActive !== undefined) {
      body.max_active_suggestions = parseIntegerFlag(
        maxActive,
        "--max-active",
        1,
        20,
      );
    }

    const featuredLimit = option(args, "--featured-limit");
    if (featuredLimit !== undefined) {
      body.featured_suggestions_limit = parseIntegerFlag(
        featuredLimit,
        "--featured-limit",
        1,
        10,
      );
    }

    const repos = values(args, "--repo");
    if (repos.length > 0) {
      body.scope_repos = [...repos];
    }

    const channels = values(args, "--channel");
    if (channels.length > 0) {
      body.scope_channels = [...channels];
    }

    if (Object.keys(body).length === 0) {
      throw usageError("Pass at least one setting to update.", [
        inputIssue("options", "missing", "provide at least one update flag."),
      ]);
    }
    return { input: { ...body } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.PATCH("/api/agent/v1/look-around/config", {
        body: input,
      }),
    ),
  render: renderLookAroundConfig,
};

const lookAroundList: CommandDefinition = {
  command: ["agent", "look-around", "list"],
  toolName: "list_look_around_suggestions",
  operationId: false,
  readOnly: true,
  description: "List suggestions currently in this Agent's Look Around queue.",
  usage: [
    "teamhub agent look-around list [--status <open|snoozed|promoted|dismissed|all>]",
  ],
  options: {
    "--status": {
      description:
        "Filter suggestions by status: open, snoozed, promoted, dismissed, or all.",
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      status: {
        type: "string",
        enum: ["open", "promoted", "dismissed", "snoozed", "all"],
      },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      items: { type: "array", items: { type: "object" } },
      active_count: { type: "integer" },
      max_active_suggestions: { type: "integer" },
      featured_suggestions_limit: { type: "integer" },
    },
    required: [
      "items",
      "active_count",
      "max_active_suggestions",
      "featured_suggestions_limit",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const status = option(args, "--status");
    if (status !== undefined && !STATUS_FILTERS.has(status)) {
      throw invalidFlag(
        "--status",
        "invalid_value",
        "must be open, snoozed, promoted, dismissed, or all.",
      );
    }
    return { input: status ? { status } : {} };
  },
  execute: async (input, context) => {
    const status = input.status as
      | "open"
      | "promoted"
      | "dismissed"
      | "snoozed"
      | "all"
      | undefined;
    return await teamHubData(
      context.client.api.GET("/api/agent/v1/look-around/suggestions", {
        params: status ? { query: { status } } : {},
      }),
    );
  },
  render: (result) => {
    const active = line(result.active_count ?? 0);
    const maxActive = line(result.max_active_suggestions ?? 5);
    const featured = line(result.featured_suggestions_limit ?? 3);
    const header = `Suggestions Queue: ${active}/${maxActive} active (featured limit: ${featured})`;
    const items = Array.isArray(result.items) ? (result.items as Json[]) : [];
    if (items.length === 0) {
      return `${header}\nNo suggestions found.`;
    }
    const rows = items.map((item) => {
      const id = line(item.id);
      const status = line(item.status);
      const priority = line(item.priority);
      const category = line(item.category);
      const title = line(item.title);
      const source = item.source_url ? `  ${line(item.source_url)}` : "";
      return `${id}  [${status}/${priority}/${category}]  ${title}${source}`;
    });
    return [header, ...rows].join("\n");
  },
};

const agentSuggest: CommandDefinition = {
  command: ["agent", "suggest"],
  toolName: "create_look_around_suggestion",
  operationId: false,
  readOnly: false,
  description:
    "Record an actionable suggestion into this Agent's Suggestions Queue during a read-only Look Around sweep.",
  usage: [
    "teamhub agent suggest --title <title> --summary <summary> [--rationale <text>] [--category <cat>] [--priority <low|medium|high|urgent>] [--dedupe-key <key>] [--source-url <url>]",
  ],
  options: {
    "--title": {
      description: "Concise action-oriented title (1-200 characters).",
    },
    "--summary": {
      description: "Short summary of what was observed and why it matters.",
    },
    "--rationale": {
      description: "Supporting evidence or next-step rationale.",
    },
    "--category": {
      description:
        "Category: pr_review, ci_failure, issue_triage, stale_branch, code_health, channel_followup, or general.",
    },
    "--priority": {
      description: "Priority: low, medium, high, or urgent.",
    },
    "--dedupe-key": {
      description:
        "Stable deduplication key so repeated sweeps refresh instead of duplicating.",
    },
    "--source-url": {
      description:
        "Optional https/http reference URL without embedded credentials or tokens.",
    },
  },
  inputSchema: {
    type: "object",
    required: ["title", "summary"],
    properties: {
      title: { type: "string", minLength: 1, maxLength: 200 },
      summary: { type: "string", minLength: 1, maxLength: 2000 },
      rationale: { type: "string", maxLength: 4000 },
      category: {
        type: "string",
        enum: [
          "pr_review",
          "ci_failure",
          "issue_triage",
          "stale_branch",
          "code_health",
          "channel_followup",
          "general",
        ],
      },
      priority: { type: "string", enum: ["low", "medium", "high", "urgent"] },
      dedupe_key: { type: "string", minLength: 1, maxLength: 200 },
      source_url: { type: "string", maxLength: 2048 },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    required: ["outcome", "active_count", "max_active_suggestions"],
    properties: {
      outcome: {
        type: "string",
        enum: ["created", "updated", "skipped_dismissed", "capped"],
      },
      suggestion: { type: "object" },
      reason: { type: "string" },
      active_count: { type: "integer" },
      max_active_suggestions: { type: "integer" },
    },
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const title = requiredOption(args, "--title").trim();
    const summary = requiredOption(args, "--summary").trim();
    if (!title) {
      throw invalidFlag("--title", "invalid_value", "must not be empty.");
    }
    if (!summary) {
      throw invalidFlag("--summary", "invalid_value", "must not be empty.");
    }

    const body: SuggestionCreateBody = { title, summary };
    const rationale = option(args, "--rationale");
    if (rationale !== undefined && rationale.trim()) {
      body.rationale = rationale.trim();
    }
    const category = option(args, "--category");
    if (category !== undefined) {
      if (!SUGGESTION_CATEGORIES.has(category as SuggestionCategory)) {
        throw invalidFlag(
          "--category",
          "invalid_value",
          "must be pr_review, ci_failure, issue_triage, stale_branch, code_health, channel_followup, or general.",
        );
      }
      body.category = category as SuggestionCategory;
    }
    const priority = option(args, "--priority");
    if (priority !== undefined) {
      if (!SUGGESTION_PRIORITIES.has(priority as SuggestionPriority)) {
        throw invalidFlag(
          "--priority",
          "invalid_value",
          "must be low, medium, high, or urgent.",
        );
      }
      body.priority = priority as SuggestionPriority;
    }
    const dedupeKey = option(args, "--dedupe-key");
    if (dedupeKey !== undefined && dedupeKey.trim()) {
      body.dedupe_key = dedupeKey.trim();
    }
    const sourceUrl = option(args, "--source-url");
    if (sourceUrl !== undefined && sourceUrl.trim()) {
      body.source_url = sourceUrl.trim();
    }
    return { input: { ...body } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/look-around/suggestions", {
        body: input as SuggestionCreateBody,
      }),
    ),
  render: (result) => {
    const outcome = line(result.outcome);
    const active = line(result.active_count ?? 0);
    const maxActive = line(result.max_active_suggestions ?? 5);
    const suggestion =
      result.suggestion && typeof result.suggestion === "object"
        ? (result.suggestion as Json)
        : undefined;
    if (suggestion) {
      return `Suggestion ${outcome}: ${line(suggestion.id)}  [${line(suggestion.priority)}/${line(suggestion.category)}]  ${line(suggestion.title)} (${active}/${maxActive} active)`;
    }
    const reason = result.reason ? ` — ${line(result.reason)}` : "";
    return `Suggestion ${outcome}${reason} (${active}/${maxActive} active)`;
  },
};

export const lookAroundCommandDefinitions: readonly CommandDefinition[] = [
  lookAroundGet,
  lookAroundSet,
  lookAroundList,
  agentSuggest,
];
