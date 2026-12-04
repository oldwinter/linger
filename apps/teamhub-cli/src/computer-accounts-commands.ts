import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition, CommandOption } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  echo,
  flagOutOfRange,
  invalidFlag,
  missingFlag,
} from "./input-issues.js";

type Schemas = components["schemas"];
type SubscriptionRuntime = Schemas["SubscriptionAccountRuntime"];
type SubscriptionAccount = Schemas["SubscriptionAccount"];
type SubscriptionAccountPoolSummary = Schemas["SubscriptionAccountPoolSummary"];

const subscriptionRuntimes: readonly SubscriptionRuntime[] = [
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
];

const accountMutationUnavailableInTask =
  "A Task cannot modify subscription account pool settings. Put what the Meta needs in your final reply; the Meta can manage subscription accounts.";

const maxLabelRunes = 120;
const maxHomeDirBytes = 1024;
const maxConfigRefBytes = 256;
const minPriority = 1;
const maxPriority = 1000;

const line = (value: unknown): string =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

const flag = (description: string, boolean = false): CommandOption => ({
  description,
  ...(boolean ? { boolean: true } : {}),
});

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseRuntime(
  raw: string | undefined,
  required: true,
): SubscriptionRuntime;
function parseRuntime(
  raw: string | undefined,
  required: false,
): SubscriptionRuntime | undefined;
function parseRuntime(
  raw: string | undefined,
  required: boolean,
): SubscriptionRuntime | undefined {
  if (raw === undefined) {
    if (required) throw missingFlag(["--runtime"]);
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!(subscriptionRuntimes as readonly string[]).includes(normalized)) {
    throw invalidFlag(
      "--runtime",
      "invalid_value",
      `expected one of ${subscriptionRuntimes.join(", ")}; got ${echo(raw)}.`,
    );
  }
  return normalized as SubscriptionRuntime;
}

function parseAccountId(raw: string | undefined): string {
  const id = (raw ?? "").trim();
  if (!id || id.length > 64 || /\s/u.test(id)) {
    throw invalidFlag(
      "<account-id>",
      "invalid_format",
      `expected a subscription account ID; got ${echo(raw)}.`,
    );
  }
  return id;
}

function parseLabel(raw: string | undefined, required: true): string;
function parseLabel(
  raw: string | undefined,
  required: false,
): string | undefined;
function parseLabel(
  raw: string | undefined,
  required: boolean,
): string | undefined {
  if (raw === undefined) {
    if (required) throw missingFlag(["--label"]);
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag("--label", "invalid_value", "label must not be blank.");
  }
  if (/[\r\n\0]/u.test(trimmed)) {
    throw invalidFlag(
      "--label",
      "invalid_value",
      "label must be a single line.",
    );
  }
  if ([...trimmed].length > maxLabelRunes) {
    throw invalidFlag(
      "--label",
      "out_of_range",
      `label must be at most ${maxLabelRunes} characters.`,
    );
  }
  return trimmed;
}

function parseOptionalBoundedText(
  raw: string | undefined,
  flagName: string,
  maxBytes: number,
): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (/[\r\n\0]/u.test(trimmed)) {
    throw invalidFlag(
      flagName,
      "invalid_value",
      `${flagName} must be one line.`,
    );
  }
  if (Buffer.byteLength(trimmed, "utf8") > maxBytes) {
    throw invalidFlag(
      flagName,
      "out_of_range",
      `${flagName} must be at most ${maxBytes} bytes.`,
    );
  }
  return trimmed;
}

function parsePriority(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (
    !/^[1-9]\d*$/u.test(raw) ||
    !Number.isSafeInteger(Number(raw)) ||
    Number(raw) < minPriority ||
    Number(raw) > maxPriority
  ) {
    throw flagOutOfRange("--priority", minPriority, maxPriority, raw);
  }
  return Number(raw);
}

const usageSchema = {
  type: "object",
  properties: {
    input_tokens: { type: "integer" },
    output_tokens: { type: "integer" },
    cache_read_tokens: { type: "integer" },
    requests: { type: "integer" },
    window_reset_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
  required: ["input_tokens", "output_tokens", "cache_read_tokens", "requests"],
};

const accountSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    computer_id: { type: "string" },
    runtime: { enum: subscriptionRuntimes },
    label: { type: "string" },
    home_dir: { type: "string" },
    config_ref: { type: "string" },
    priority: { type: "integer" },
    enabled: { type: "boolean" },
    status: { enum: ["ready", "rate_limited", "auth_expired", "disabled"] },
    cooldown_until: { type: "string", format: "date-time" },
    last_error: { type: "string" },
    usage: usageSchema,
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" },
  },
  required: [
    "id",
    "computer_id",
    "runtime",
    "label",
    "priority",
    "enabled",
    "status",
    "usage",
    "created_at",
    "updated_at",
  ],
};

const summarySchema = {
  type: "object",
  properties: {
    total_profiles: { type: "integer" },
    ready_profiles: { type: "integer" },
    rate_limited_profiles: { type: "integer" },
    auth_expired_profiles: { type: "integer" },
    disabled_profiles: { type: "integer" },
    earliest_reset_at: { type: "string", format: "date-time" },
    total_input_tokens: { type: "integer" },
    total_output_tokens: { type: "integer" },
    total_cache_read_tokens: { type: "integer" },
    total_requests: { type: "integer" },
  },
  required: [
    "total_profiles",
    "ready_profiles",
    "rate_limited_profiles",
    "auth_expired_profiles",
    "disabled_profiles",
    "total_input_tokens",
    "total_output_tokens",
    "total_cache_read_tokens",
    "total_requests",
  ],
};

function formatAccountLine(raw: unknown): string {
  const acct = asRecord(raw) as Partial<SubscriptionAccount>;
  const usage = asRecord(acct.usage);
  const parts = [
    `[${line(acct.runtime)}]`,
    `#${String(acct.priority ?? "?")}`,
    line(acct.label),
    `(${line(acct.id)})`,
    `status=${line(acct.status)}`,
  ];
  if (acct.cooldown_until) {
    parts.push(`resets=${line(acct.cooldown_until)}`);
  }
  if (acct.home_dir) {
    parts.push(`home=${line(acct.home_dir)}`);
  }
  const reqs = Number(usage.requests ?? 0);
  const inTok = Number(usage.input_tokens ?? 0);
  const outTok = Number(usage.output_tokens ?? 0);
  parts.push(`requests=${reqs}`, `tokens=${inTok}in/${outTok}out`);
  return `  ${parts.join("  ")}`;
}

function formatSummaryLine(raw: unknown): string {
  const summary = asRecord(raw) as Partial<SubscriptionAccountPoolSummary>;
  const base = `Pool summary: ${summary.total_profiles ?? 0} total (${summary.ready_profiles ?? 0} ready, ${summary.rate_limited_profiles ?? 0} rate-limited, ${summary.auth_expired_profiles ?? 0} auth-expired, ${summary.disabled_profiles ?? 0} disabled)`;
  const reset = summary.earliest_reset_at
    ? ` | earliest reset ${line(summary.earliest_reset_at)}`
    : "";
  return `${base}${reset}`;
}

const listAccounts: CommandDefinition = {
  command: ["computer", "accounts", "list"],
  toolName: "list_subscription_accounts",
  operationId: false,
  readOnly: true,
  description:
    "List configured subscription account profiles and failover health for this Agent's Local Computer.",
  usage: ["teamhub computer accounts list [--runtime RUNTIME]"],
  options: {
    "--runtime": flag(
      `Optional runtime filter (${subscriptionRuntimes.join(", ")}).`,
    ),
  },
  inputSchema: {
    type: "object",
    properties: {
      runtime: { enum: subscriptionRuntimes },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      computer_id: { type: "string" },
      viewer_is_owner: { type: "boolean" },
      accounts: { type: "array", items: accountSchema },
      summary: summarySchema,
    },
    required: ["computer_id", "viewer_is_owner", "accounts", "summary"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const runtime = parseRuntime(option(args, "--runtime"), false);
    return { input: runtime ? { runtime } : {} };
  },
  execute: async (input, context) => {
    const runtime = input.runtime as SubscriptionRuntime | undefined;
    return {
      ...(await teamHubData(
        context.client.api.POST("/api/agent/v1/computer/accounts/list", {
          body: runtime ? { runtime } : {},
        }),
      )),
    };
  },
  render: (result) => {
    const accounts = Array.isArray(result.accounts) ? result.accounts : [];
    const lines = [
      `Computer ${line(result.computer_id)} — ${formatSummaryLine(result.summary)}`,
    ];
    if (!accounts.length) {
      lines.push("  No subscription account profiles configured.");
    } else {
      lines.push(...accounts.map(formatAccountLine));
    }
    return lines.join("\n");
  },
};

const addAccount: CommandDefinition = {
  command: ["computer", "accounts", "add"],
  toolName: "add_subscription_account",
  operationId: false,
  readOnly: false,
  unavailableInTask: accountMutationUnavailableInTask,
  description:
    "Add a named subscription account profile to this Agent's Local Computer failover pool.",
  usage: [
    "teamhub computer accounts add --runtime RUNTIME --label LABEL [--home-dir PATH] [--config-ref REF] [--priority N] [--disabled]",
  ],
  options: {
    "--runtime": flag(
      `Subscription runtime (${subscriptionRuntimes.join(", ")}).`,
    ),
    "--label": flag("Unique display label for this account profile."),
    "--home-dir": flag(
      "Optional isolated config/home directory for this account (e.g. ~/.claude-work).",
    ),
    "--config-ref": flag("Optional profile/config reference tag."),
    "--priority": flag(
      `Failover priority (${minPriority}-${maxPriority}; lower number is tried first).`,
    ),
    "--disabled": flag("Create the profile in disabled state.", true),
  },
  inputSchema: {
    type: "object",
    required: ["runtime", "label"],
    properties: {
      runtime: { enum: subscriptionRuntimes },
      label: { type: "string", minLength: 1, maxLength: maxLabelRunes },
      home_dir: { type: "string", maxLength: maxHomeDirBytes },
      config_ref: { type: "string", maxLength: maxConfigRefBytes },
      priority: {
        type: "integer",
        minimum: minPriority,
        maximum: maxPriority,
      },
      enabled: { type: "boolean" },
    },
    additionalProperties: false,
  },
  outputSchema: accountSchema,
  normalize: async (args) => {
    assertPositionals(args, 0);
    const runtime = parseRuntime(option(args, "--runtime"), true);
    const label = parseLabel(option(args, "--label"), true);
    const homeDir = parseOptionalBoundedText(
      option(args, "--home-dir"),
      "--home-dir",
      maxHomeDirBytes,
    );
    const configRef = parseOptionalBoundedText(
      option(args, "--config-ref"),
      "--config-ref",
      maxConfigRefBytes,
    );
    const priority = parsePriority(option(args, "--priority"));
    const disabled = option(args, "--disabled") !== undefined;
    return {
      input: {
        runtime,
        label,
        ...(homeDir !== undefined ? { home_dir: homeDir } : {}),
        ...(configRef !== undefined ? { config_ref: configRef } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(disabled ? { enabled: false } : {}),
      },
    };
  },
  execute: async (input, context) => ({
    ...(await teamHubData(
      context.client.api.POST("/api/agent/v1/computer/accounts/add", {
        body: {
          runtime: input.runtime as SubscriptionRuntime,
          label: input.label as string,
          ...(typeof input.home_dir === "string"
            ? { home_dir: input.home_dir }
            : {}),
          ...(typeof input.config_ref === "string"
            ? { config_ref: input.config_ref }
            : {}),
          ...(typeof input.priority === "number"
            ? { priority: input.priority }
            : {}),
          ...(typeof input.enabled === "boolean"
            ? { enabled: input.enabled }
            : {}),
        },
      }),
    )),
  }),
  render: (result) =>
    `Added subscription account:\n${formatAccountLine(result)}`,
};

const updateAccount: CommandDefinition = {
  command: ["computer", "accounts", "update"],
  toolName: "update_subscription_account",
  operationId: false,
  readOnly: false,
  unavailableInTask: accountMutationUnavailableInTask,
  description:
    "Update a subscription account profile's priority, label, home directory, or enabled state.",
  usage: [
    "teamhub computer accounts update <account-id> [--label LABEL] [--home-dir PATH] [--config-ref REF] [--priority N] [--enable|--disable]",
  ],
  arguments: ["<account-id>  Subscription account profile ID."],
  options: {
    "--label": flag("New display label."),
    "--home-dir": flag("Updated isolated home/config directory."),
    "--config-ref": flag("Updated config reference tag."),
    "--priority": flag(
      `New failover priority (${minPriority}-${maxPriority}; lower number is tried first).`,
    ),
    "--enable": flag("Enable this profile for failover selection.", true),
    "--disable": flag("Disable this profile from failover selection.", true),
  },
  inputSchema: {
    type: "object",
    required: ["account_id"],
    properties: {
      account_id: { type: "string", minLength: 1, maxLength: 64 },
      label: { type: "string", minLength: 1, maxLength: maxLabelRunes },
      home_dir: { type: "string", maxLength: maxHomeDirBytes },
      config_ref: { type: "string", maxLength: maxConfigRefBytes },
      priority: {
        type: "integer",
        minimum: minPriority,
        maximum: maxPriority,
      },
      enabled: { type: "boolean" },
    },
    additionalProperties: false,
  },
  outputSchema: accountSchema,
  normalize: async (args) => {
    assertPositionals(args, 1);
    const accountId = parseAccountId(args.positionals[0]);
    const label = parseLabel(option(args, "--label"), false);
    const homeDir = parseOptionalBoundedText(
      option(args, "--home-dir"),
      "--home-dir",
      maxHomeDirBytes,
    );
    const configRef = parseOptionalBoundedText(
      option(args, "--config-ref"),
      "--config-ref",
      maxConfigRefBytes,
    );
    const priority = parsePriority(option(args, "--priority"));
    const enableFlag = option(args, "--enable") !== undefined;
    const disableFlag = option(args, "--disable") !== undefined;
    if (enableFlag && disableFlag) {
      throw conflictingFlags(["--enable", "--disable"]);
    }
    const enabled = enableFlag ? true : disableFlag ? false : undefined;
    if (
      label === undefined &&
      homeDir === undefined &&
      configRef === undefined &&
      priority === undefined &&
      enabled === undefined
    ) {
      throw missingFlag([
        "--label",
        "--home-dir",
        "--config-ref",
        "--priority",
        "--enable",
        "--disable",
      ]);
    }
    return {
      input: {
        account_id: accountId,
        ...(label !== undefined ? { label } : {}),
        ...(homeDir !== undefined ? { home_dir: homeDir } : {}),
        ...(configRef !== undefined ? { config_ref: configRef } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      },
    };
  },
  execute: async (input, context) => ({
    ...(await teamHubData(
      context.client.api.POST("/api/agent/v1/computer/accounts/update", {
        body: {
          account_id: input.account_id as string,
          ...(typeof input.label === "string" ? { label: input.label } : {}),
          ...(typeof input.home_dir === "string"
            ? { home_dir: input.home_dir }
            : {}),
          ...(typeof input.config_ref === "string"
            ? { config_ref: input.config_ref }
            : {}),
          ...(typeof input.priority === "number"
            ? { priority: input.priority }
            : {}),
          ...(typeof input.enabled === "boolean"
            ? { enabled: input.enabled }
            : {}),
        },
      }),
    )),
  }),
  render: (result) =>
    `Updated subscription account:\n${formatAccountLine(result)}`,
};

const removeAccount: CommandDefinition = {
  command: ["computer", "accounts", "remove"],
  toolName: "remove_subscription_account",
  operationId: false,
  readOnly: false,
  unavailableInTask: accountMutationUnavailableInTask,
  description:
    "Remove a subscription account profile from this Agent's Local Computer pool.",
  usage: ["teamhub computer accounts remove <account-id>"],
  arguments: ["<account-id>  Subscription account profile ID to remove."],
  options: {},
  inputSchema: {
    type: "object",
    required: ["account_id"],
    properties: {
      account_id: { type: "string", minLength: 1, maxLength: 64 },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    required: ["account_id", "removed"],
    properties: {
      account_id: { type: "string" },
      removed: { type: "boolean" },
    },
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    return { input: { account_id: parseAccountId(args.positionals[0]) } };
  },
  execute: async (input, context) => ({
    ...(await teamHubData(
      context.client.api.POST("/api/agent/v1/computer/accounts/remove", {
        body: { account_id: input.account_id as string },
      }),
    )),
  }),
  render: (result) =>
    `Removed subscription account ${line(result.account_id)}.`,
};

const resetAccountCooldown: CommandDefinition = {
  command: ["computer", "accounts", "reset-cooldown"],
  toolName: "reset_subscription_account_cooldown",
  operationId: false,
  readOnly: false,
  unavailableInTask: accountMutationUnavailableInTask,
  description:
    "Clear rate-limit or auth-expired cooldown state on a subscription account profile and wake quota-waiting tasks.",
  usage: ["teamhub computer accounts reset-cooldown <account-id>"],
  arguments: ["<account-id>  Subscription account profile ID."],
  options: {},
  inputSchema: {
    type: "object",
    required: ["account_id"],
    properties: {
      account_id: { type: "string", minLength: 1, maxLength: 64 },
    },
    additionalProperties: false,
  },
  outputSchema: accountSchema,
  normalize: async (args) => {
    assertPositionals(args, 1);
    return { input: { account_id: parseAccountId(args.positionals[0]) } };
  },
  execute: async (input, context) => ({
    ...(await teamHubData(
      context.client.api.POST(
        "/api/agent/v1/computer/accounts/reset-cooldown",
        {
          body: { account_id: input.account_id as string },
        },
      ),
    )),
  }),
  render: (result) =>
    `Cooldown cleared for subscription account:\n${formatAccountLine(result)}`,
};

const accountsUsage: CommandDefinition = {
  command: ["computer", "accounts", "usage"],
  toolName: "read_subscription_accounts_usage",
  operationId: false,
  readOnly: true,
  description:
    "Inspect cumulative token, request, and quota reset telemetry for this Agent's Local Computer subscription accounts.",
  usage: ["teamhub computer accounts usage [--runtime RUNTIME]"],
  options: {
    "--runtime": flag(
      `Optional runtime filter (${subscriptionRuntimes.join(", ")}).`,
    ),
  },
  inputSchema: {
    type: "object",
    properties: {
      runtime: { enum: subscriptionRuntimes },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      computer_id: { type: "string" },
      accounts: { type: "array", items: accountSchema },
      summary: summarySchema,
    },
    required: ["computer_id", "accounts", "summary"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const runtime = parseRuntime(option(args, "--runtime"), false);
    return { input: runtime ? { runtime } : {} };
  },
  execute: async (input, context) => {
    const runtime = input.runtime as SubscriptionRuntime | undefined;
    return {
      ...(await teamHubData(
        context.client.api.POST("/api/agent/v1/computer/accounts/usage", {
          body: runtime ? { runtime } : {},
        }),
      )),
    };
  },
  render: (result) => {
    const summary = asRecord(
      result.summary,
    ) as Partial<SubscriptionAccountPoolSummary>;
    const accounts = Array.isArray(result.accounts) ? result.accounts : [];
    const lines = [
      `Computer ${line(result.computer_id)} usage telemetry:`,
      `  ${formatSummaryLine(summary)}`,
      `  Totals: ${summary.total_requests ?? 0} requests, ${summary.total_input_tokens ?? 0} input tokens, ${summary.total_output_tokens ?? 0} output tokens, ${summary.total_cache_read_tokens ?? 0} cache-read tokens`,
    ];
    if (accounts.length) {
      lines.push(...accounts.map(formatAccountLine));
    }
    return lines.join("\n");
  },
};

export const computerAccountsCommandDefinitions: readonly CommandDefinition[] =
  [
    listAccounts,
    addAccount,
    updateAccount,
    removeAccount,
    resetAccountCooldown,
    accountsUsage,
  ];
