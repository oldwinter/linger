import type {
  CommandArguments,
  CommandDefinition,
  CommandInputReader,
  CommandOption,
} from "./command-definition.js";
import {
  assertPositionals,
  jsonSource,
  option,
  parseJsonValue,
  values,
} from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { teamHubData } from "./http-client.js";
import {
  conflictingFlags,
  echo,
  flagOutOfRange,
  invalidFlag,
  missingFlag,
} from "./input-issues.js";

type Json = Record<string, unknown>;

const webhookAdapters = [
  "standard",
  "github",
  "sentry",
  "linear",
  "pagerduty",
  "stripe",
] as const;

const webhookUnavailableInTask =
  "A Task cannot create or manage inbound webhooks. Say what you need in your final reply; the Meta can manage webhooks.";

const line = (value: unknown) =>
  displayText(value ?? "—")
    .replace(/\s+/gu, " ")
    .trim();

const flag = (description: string, repeatable = false): CommandOption => ({
  description,
  ...(repeatable ? { repeatable: true } : {}),
});

const optional = (field: string, value: unknown): Json =>
  value === undefined ? {} : { [field]: value };

function parseIntegerFlag(
  value: string | undefined,
  label: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    !/^(?:0|[1-9]\d*)$/u.test(value) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < min ||
    Number(value) > max
  ) {
    throw flagOutOfRange(label, min, max, value);
  }
  return Number(value);
}

function parseHookId(raw: string | undefined): string {
  const id = (raw ?? "").trim();
  if (!/^wh_[a-f0-9]{16,32}$/u.test(id)) {
    throw invalidFlag(
      "<hook-id>",
      "invalid_format",
      `expected a webhook ID such as wh_0123456789abcdef0123456789abcdef; got ${echo(raw)}.`,
    );
  }
  return id;
}

function parseAdapter(
  raw: string | undefined,
): (typeof webhookAdapters)[number] {
  if (raw === undefined) throw missingFlag(["--adapter"]);
  const normalized = raw.trim().toLowerCase();
  if (!(webhookAdapters as readonly string[]).includes(normalized)) {
    throw invalidFlag(
      "--adapter",
      "invalid_value",
      `expected one of ${webhookAdapters.join(", ")}; got ${echo(raw)}.`,
    );
  }
  return normalized as (typeof webhookAdapters)[number];
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(trimmed)) return Number(trimmed);
  return trimmed;
}

/**
 * Parses a shorthand --where predicate:
 * - path:exists / path:!exists (or "path exists" / "path not_exists")
 * - path:in:a,b,c (or "path in a,b,c")
 * - path!=value (or "path neq value")
 * - path~substring (or "path contains substring")
 * - path=value (or "path eq value")
 * Supports headers.<lowercase-header> paths (for example "headers.x-github-event eq release").
 */
export function parseWhereRule(raw: string): Json {
  const expr = raw.trim();
  if (!expr) {
    throw invalidFlag(
      "--where",
      "invalid_format",
      "predicate must not be blank.",
    );
  }
  const spacedUnary = /^([A-Za-z0-9_.-]+)\s+(exists|not_exists)$/iu.exec(expr);
  if (spacedUnary) {
    return {
      path: spacedUnary[1]!.trim(),
      op: spacedUnary[2]!.toLowerCase(),
    };
  }
  const spacedBinary =
    /^([A-Za-z0-9_.-]+)\s+(eq|neq|contains|in)\s+([\s\S]+)$/iu.exec(expr);
  if (spacedBinary) {
    const path = spacedBinary[1]!.trim();
    const op = spacedBinary[2]!.toLowerCase();
    const rhs = spacedBinary[3]!.trim();
    if (op === "in") {
      const vals = rhs
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .map(parseScalar);
      if (!vals.length) {
        throw invalidFlag(
          "--where",
          "invalid_format",
          `expected path in val1,val2; got ${echo(raw)}.`,
        );
      }
      return { path, op: "in", values: vals };
    }
    if (op === "contains") {
      return { path, op: "contains", value: rhs };
    }
    return { path, op, value: parseScalar(rhs) };
  }
  if (expr.endsWith(":exists")) {
    const path = expr.slice(0, -":exists".length).trim();
    if (!path)
      throw invalidFlag("--where", "invalid_format", "path is required.");
    return { path, op: "exists" };
  }
  if (expr.endsWith(":!exists")) {
    const path = expr.slice(0, -":!exists".length).trim();
    if (!path)
      throw invalidFlag("--where", "invalid_format", "path is required.");
    return { path, op: "not_exists" };
  }
  const inIdx = expr.indexOf(":in:");
  if (inIdx > 0) {
    const path = expr.slice(0, inIdx).trim();
    const listRaw = expr.slice(inIdx + ":in:".length).trim();
    const vals = listRaw
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map(parseScalar);
    if (!path || !vals.length) {
      throw invalidFlag(
        "--where",
        "invalid_format",
        `expected path:in:val1,val2; got ${echo(raw)}.`,
      );
    }
    return { path, op: "in", values: vals };
  }
  const neqIdx = expr.indexOf("!=");
  if (neqIdx > 0) {
    const path = expr.slice(0, neqIdx).trim();
    const value = expr.slice(neqIdx + 2);
    return { path, op: "neq", value: parseScalar(value) };
  }
  const containsIdx = expr.indexOf("~");
  if (containsIdx > 0) {
    const path = expr.slice(0, containsIdx).trim();
    const value = expr.slice(containsIdx + 1);
    return { path, op: "contains", value };
  }
  const eqIdx = expr.indexOf("=");
  if (eqIdx > 0) {
    const path = expr.slice(0, eqIdx).trim();
    const value = expr.slice(eqIdx + 1);
    return { path, op: "eq", value: parseScalar(value) };
  }
  throw invalidFlag(
    "--where",
    "invalid_format",
    `expected path=value, path!=value, path~substr, path:in:a,b, path:exists, or path:!exists; got ${echo(raw)}.`,
  );
}

async function parseFilters(
  args: CommandArguments,
  reader: CommandInputReader,
): Promise<Json | undefined> {
  const jsonProvided = ["--filters", "--filters-file"].some(
    (name) => option(args, name) !== undefined,
  );
  const whereFlags = values(args, "--where");
  const pickFlags = values(args, "--pick");
  const subjectFrom = option(args, "--subject-from");
  const containsRaw = option(args, "--contains");
  const noContains = option(args, "--no-contains") !== undefined;
  if (containsRaw !== undefined && noContains) {
    throw conflictingFlags(["--contains", "--no-contains"]);
  }
  let contains: string | undefined;
  if (containsRaw !== undefined) {
    const trimmed = containsRaw.trim();
    if (!trimmed || [...trimmed].length > 512) {
      throw invalidFlag(
        "--contains",
        "out_of_range",
        "must be 1 to 512 characters.",
      );
    }
    if (trimmed.includes("\0")) {
      throw invalidFlag(
        "--contains",
        "invalid_value",
        "must not contain NUL bytes.",
      );
    }
    contains = trimmed;
  }
  const shorthandProvided =
    whereFlags.length > 0 ||
    pickFlags.length > 0 ||
    subjectFrom !== undefined ||
    contains !== undefined;

  if (jsonProvided && (shorthandProvided || noContains)) {
    throw conflictingFlags([
      option(args, "--filters") !== undefined ? "--filters" : "--filters-file",
      ...(whereFlags.length ? ["--where"] : []),
      ...(pickFlags.length ? ["--pick"] : []),
      ...(subjectFrom !== undefined ? ["--subject-from"] : []),
      ...(contains !== undefined ? ["--contains"] : []),
      ...(noContains ? ["--no-contains"] : []),
    ]);
  }
  if (jsonProvided) {
    const parsed = await jsonSource(
      args,
      reader,
      "--filters",
      "--filters-file",
    );
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw invalidFlag("--filters", "invalid_type", "expected a JSON object.");
    }
    return parsed as Json;
  }
  if (!shorthandProvided) return undefined;
  return {
    ...(whereFlags.length ? { where: whereFlags.map(parseWhereRule) } : {}),
    ...(pickFlags.length
      ? { pick: pickFlags.map((item) => item.trim()).filter(Boolean) }
      : {}),
    ...(subjectFrom !== undefined ? { subject_from: subjectFrom.trim() } : {}),
    ...(contains !== undefined ? { contains } : {}),
  };
}

const webhookFiltersSchema = {
  type: "object",
  properties: {
    where: {
      type: "array",
      maxItems: 32,
      items: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, maxLength: 256 },
          op: { enum: ["eq", "neq", "in", "contains", "exists", "not_exists"] },
          value: {},
          values: { type: "array", minItems: 1, maxItems: 64 },
        },
        required: ["path", "op"],
        additionalProperties: false,
      },
    },
    pick: {
      type: "array",
      maxItems: 64,
      items: { type: "string", minLength: 1, maxLength: 256 },
    },
    subject_from: { type: "string", minLength: 1, maxLength: 256 },
    contains: { type: "string", minLength: 1, maxLength: 512 },
  },
  additionalProperties: false,
};

const webhookEndpointSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    tenant_id: { type: "string" },
    owner_actor_id: { type: "string" },
    name: { type: "string" },
    ingest_path: { type: "string" },
    target_room_id: { type: "string" },
    target_agent_id: { type: "string" },
    adapter: { enum: [...webhookAdapters] },
    secret_epoch: { type: "integer" },
    filters: webhookFiltersSchema,
    rate_limit_per_hour: { type: "integer" },
    enabled: { type: "boolean" },
    created_by_actor_id: { type: "string" },
    created_at: { type: "string" },
    updated_at: { type: "string" },
  },
  required: [
    "id",
    "name",
    "ingest_path",
    "adapter",
    "secret_epoch",
    "rate_limit_per_hour",
    "enabled",
  ],
};

export const WEBHOOK_SECRET_UI_ONLY_HINT =
  "hidden — copy from the Webhook card in LingerX UI";

const WEBHOOK_REDACTED_URL_KEYS = [
  "callback_url",
  "ingest_url",
  "webhook_url",
  "url",
] as const;

function redactWebhookEndpoint(endpoint: Json): Json {
  const redacted: Json = {
    ...endpoint,
    ingest_path: WEBHOOK_SECRET_UI_ONLY_HINT,
  };
  for (const key of WEBHOOK_REDACTED_URL_KEYS) {
    if (key in redacted) {
      redacted[key] = WEBHOOK_SECRET_UI_ONLY_HINT;
    }
  }
  return redacted;
}

function redactWebhookWithSecret(result: Json): Json {
  const rawEndpoint = result.endpoint;
  const endpoint =
    rawEndpoint &&
    typeof rawEndpoint === "object" &&
    !Array.isArray(rawEndpoint)
      ? redactWebhookEndpoint(rawEndpoint as Json)
      : rawEndpoint;
  return {
    ...result,
    endpoint,
    secret: WEBHOOK_SECRET_UI_ONLY_HINT,
  };
}

function renderEndpoint(endpoint: Json, includeSecretHint = false): string {
  const lines = [
    `Webhook: ${line(endpoint.name)} (${line(endpoint.id)})`,
    `Adapter: ${line(endpoint.adapter)}`,
    `Callback URL: ${WEBHOOK_SECRET_UI_ONLY_HINT}`,
    `Enabled: ${String(endpoint.enabled)}`,
    `Rate limit: ${String(endpoint.rate_limit_per_hour)}/hour`,
    `Secret epoch: ${String(endpoint.secret_epoch)}`,
  ];
  if (endpoint.target_room_id)
    lines.push(`Target Room: ${line(endpoint.target_room_id)}`);
  if (endpoint.target_agent_id)
    lines.push(`Target Agent: ${line(endpoint.target_agent_id)}`);
  const filters = endpoint.filters as Json | undefined;
  if (
    filters &&
    ((Array.isArray(filters.where) && filters.where.length > 0) ||
      (Array.isArray(filters.pick) && filters.pick.length > 0) ||
      Boolean(filters.subject_from) ||
      Boolean(filters.contains))
  ) {
    lines.push(`Filters: ${JSON.stringify(filters)}`);
  }
  if (includeSecretHint) {
    lines.push(`Signing secret: ${WEBHOOK_SECRET_UI_ONLY_HINT}`);
  }
  return lines.join("\n");
}

const filterOptions = {
  "--where": flag(
    'Filter predicate: path=value, path!=value, path~substr, path:in:a,b, path:exists, path:!exists, or "headers.x-github-event eq release". Repeatable.',
    true,
  ),
  "--pick": flag(
    "Dot-separated JSON path to keep in the delivery summary and fenced payload. Repeatable.",
    true,
  ),
  "--subject-from": flag(
    "Dot-separated JSON path used to derive a stable folding subject key.",
  ),
  "--contains": flag(
    "Optional case-insensitive full-text substring matched against the serialized webhook body (1-512 chars).",
  ),
  "--filters": {
    ...flag(
      "Declarative filter JSON object ({where, pick, subject_from, contains}).",
    ),
    json: "filters",
  },
  "--filters-file": flag("Read filter JSON from a file or - for stdin."),
};

const webhookCreate: CommandDefinition = {
  command: ["webhook", "create"],
  toolName: "create_webhook",
  operationId: false,
  readOnly: false,
  unavailableInTask: webhookUnavailableInTask,
  description:
    "Create an inbound webhook endpoint (callback URL and signing secret stay hidden from CLI output; copy them from the Webhook card in Linger UI).",
  usage: [
    "teamhub webhook create --name <name> --adapter <standard|github|sentry|linear|pagerduty|stripe> [flags]",
  ],
  options: {
    "--name": flag("Human-readable endpoint name (1-120 characters)."),
    "--adapter": flag(
      "Signature and payload adapter: standard, github, sentry, linear, pagerduty, or stripe.",
    ),
    "--target-room": flag("Optional Room ID to wake on matching deliveries."),
    "--target-agent": flag(
      "Optional Agent Actor ID in the target Room to mention on wake.",
    ),
    "--rate-limit": flag(
      "Hourly delivery quota for this endpoint (1-10000, default 200).",
    ),
    "--disabled": {
      description: "Create the endpoint in a disabled state.",
      boolean: true,
    },
    ...filterOptions,
  },
  examples: [
    'teamhub webhook create --name "GitHub PRs" --adapter github --target-room room_one --where action:in:opened,submitted,completed',
    'teamhub webhook create --name "Linear Issues" --adapter linear --pick type --pick action --pick data.identifier',
  ],
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", minLength: 1, maxLength: 120 },
      adapter: { enum: [...webhookAdapters] },
      target_room_id: { type: "string", minLength: 1, maxLength: 64 },
      target_agent_id: { type: "string", minLength: 1, maxLength: 64 },
      rate_limit_per_hour: { type: "integer", minimum: 1, maximum: 10000 },
      enabled: { type: "boolean" },
      filters: webhookFiltersSchema,
    },
    required: ["name", "adapter"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      endpoint: webhookEndpointSchema,
      secret: { type: "string" },
    },
    required: ["endpoint", "secret"],
  },
  normalize: async (args, reader) => {
    assertPositionals(args, 0);
    const name = option(args, "--name")?.trim();
    if (!name || [...name].length > 120) {
      throw name === undefined
        ? missingFlag(["--name"])
        : invalidFlag("--name", "out_of_range", "must be 1-120 characters.");
    }
    const adapter = parseAdapter(option(args, "--adapter"));
    const targetRoom = option(args, "--target-room")?.trim();
    const targetAgent = option(args, "--target-agent")?.trim();
    const rateLimit = parseIntegerFlag(
      option(args, "--rate-limit"),
      "--rate-limit",
      1,
      10000,
    );
    const disabled = option(args, "--disabled") !== undefined;
    const filters = await parseFilters(args, reader);
    return {
      input: {
        name,
        adapter,
        ...optional("target_room_id", targetRoom || undefined),
        ...optional("target_agent_id", targetAgent || undefined),
        ...optional("rate_limit_per_hour", rateLimit),
        ...(disabled ? { enabled: false } : {}),
        ...optional("filters", filters),
      },
    };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks", {
        body: input as never,
      }),
    ),
  project: (result) => redactWebhookWithSecret(result),
  render: (result) => renderEndpoint(result.endpoint as Json, true),
};

const webhookList: CommandDefinition = {
  command: ["webhook", "list"],
  toolName: "list_webhooks",
  operationId: false,
  readOnly: true,
  unavailableInTask: webhookUnavailableInTask,
  description: "List inbound webhook endpoints owned by your Human.",
  usage: ["teamhub webhook list [--limit 1-100]"],
  options: {
    "--limit": flag("Maximum webhook endpoints to return (1-100, default 50)."),
  },
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      items: { type: "array", items: webhookEndpointSchema },
    },
    required: ["items"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const limit = parseIntegerFlag(option(args, "--limit"), "--limit", 1, 100);
    return { input: { ...optional("limit", limit) } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/query", {
        body: input as never,
      }),
    ),
  project: (result) => ({
    ...result,
    items: Array.isArray(result.items)
      ? result.items.map((item) => redactWebhookEndpoint(item as Json))
      : [],
  }),
  render: (result) => {
    const items = (result.items as Json[] | undefined) ?? [];
    if (!items.length) return "No webhook endpoints.";
    return [
      `${items.length} webhook${items.length === 1 ? "" : "s"}`,
      `Callback URL: ${WEBHOOK_SECRET_UI_ONLY_HINT}`,
      "",
      "ID  ADAPTER  ENABLED  RATE/HR  NAME",
      ...items.map((item) =>
        [
          line(item.id),
          line(item.adapter),
          String(item.enabled),
          String(item.rate_limit_per_hour),
          line(item.name),
        ].join("  "),
      ),
    ].join("\n");
  },
};

const webhookGet: CommandDefinition = {
  command: ["webhook", "get"],
  toolName: "get_webhook",
  operationId: false,
  readOnly: true,
  unavailableInTask: webhookUnavailableInTask,
  description:
    "Show metadata and filter rules for one inbound webhook endpoint.",
  usage: ["teamhub webhook get <hook-id>"],
  arguments: ["<hook-id>  Webhook endpoint ID (wh_...)."],
  options: {},
  inputSchema: {
    type: "object",
    properties: {
      webhook_id: { type: "string", pattern: "^wh_[a-f0-9]{16,32}$" },
    },
    required: ["webhook_id"],
    additionalProperties: false,
  },
  outputSchema: webhookEndpointSchema,
  normalize: async (args) => {
    assertPositionals(args, 1);
    return { input: { webhook_id: parseHookId(args.positionals[0]) } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/get", {
        body: input as never,
      }),
    ),
  project: (result) => redactWebhookEndpoint(result),
  render: (result) => renderEndpoint(result),
};

const webhookUpdate: CommandDefinition = {
  command: ["webhook", "update"],
  toolName: "update_webhook",
  operationId: false,
  readOnly: false,
  unavailableInTask: webhookUnavailableInTask,
  description:
    "Update name, target Room/Agent, filters, rate limit, or enabled state of a webhook endpoint.",
  usage: ["teamhub webhook update <hook-id> [flags]"],
  arguments: ["<hook-id>  Webhook endpoint ID (wh_...)."],
  options: {
    "--name": flag("New endpoint name (1-120 characters)."),
    "--target-room": flag("Set target Room ID."),
    "--clear-target-room": {
      description: "Clear the target Room binding.",
      boolean: true,
    },
    "--target-agent": flag("Set target Agent Actor ID."),
    "--clear-target-agent": {
      description: "Clear the target Agent binding.",
      boolean: true,
    },
    "--rate-limit": flag("Hourly delivery quota (1-10000)."),
    "--on": { description: "Enable the webhook endpoint.", boolean: true },
    "--off": { description: "Disable the webhook endpoint.", boolean: true },
    ...filterOptions,
    "--no-contains": {
      description: "Clear the full-text contains filter.",
      boolean: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      webhook_id: { type: "string", pattern: "^wh_[a-f0-9]{16,32}$" },
      name: { type: "string", minLength: 1, maxLength: 120 },
      target_room_id: { type: ["string", "null"] },
      target_agent_id: { type: ["string", "null"] },
      rate_limit_per_hour: { type: "integer", minimum: 1, maximum: 10000 },
      enabled: { type: "boolean" },
      filters: webhookFiltersSchema,
    },
    required: ["webhook_id"],
    additionalProperties: false,
  },
  outputSchema: webhookEndpointSchema,
  normalize: async (args, reader) => {
    assertPositionals(args, 1);
    const webhookId = parseHookId(args.positionals[0]);
    const name = option(args, "--name")?.trim();
    if (
      option(args, "--name") !== undefined &&
      (!name || [...name].length > 120)
    ) {
      throw invalidFlag("--name", "out_of_range", "must be 1-120 characters.");
    }
    const targetRoom = option(args, "--target-room")?.trim();
    const clearRoom = option(args, "--clear-target-room") !== undefined;
    if (targetRoom !== undefined && clearRoom) {
      throw conflictingFlags(["--target-room", "--clear-target-room"]);
    }
    const targetAgent = option(args, "--target-agent")?.trim();
    const clearAgent = option(args, "--clear-target-agent") !== undefined;
    if (targetAgent !== undefined && clearAgent) {
      throw conflictingFlags(["--target-agent", "--clear-target-agent"]);
    }
    const on = option(args, "--on") !== undefined;
    const off = option(args, "--off") !== undefined;
    if (on && off) throw conflictingFlags(["--on", "--off"]);
    const rateLimit = parseIntegerFlag(
      option(args, "--rate-limit"),
      "--rate-limit",
      1,
      10000,
    );
    const clearContains = option(args, "--no-contains") !== undefined;
    const jsonFilterProvided =
      option(args, "--filters") !== undefined ||
      option(args, "--filters-file") !== undefined;
    const filters = await parseFilters(args, reader);
    const input: Json = {
      webhook_id: webhookId,
      ...optional("name", name),
      ...(clearRoom
        ? { target_room_id: null }
        : optional("target_room_id", targetRoom)),
      ...(clearAgent
        ? { target_agent_id: null }
        : optional("target_agent_id", targetAgent)),
      ...optional("rate_limit_per_hour", rateLimit),
      ...(on !== off ? { enabled: on } : {}),
      ...(jsonFilterProvided && filters !== undefined ? { filters } : {}),
      ...(!jsonFilterProvided && (filters !== undefined || clearContains)
        ? {
            __filter_patch: {
              ...(filters ?? {}),
              ...(clearContains ? { __clear_contains: true } : {}),
            },
          }
        : {}),
    };
    if (Object.keys(input).length === 1) {
      throw new CliError(
        "usage",
        "Provide at least one field to update (--name, --target-room, --target-agent, --rate-limit, --on, --off, --no-contains, or filter flags).",
      );
    }
    return { input };
  },
  prepare: async (input, context) => {
    if (
      !input.__filter_patch ||
      typeof input.__filter_patch !== "object" ||
      Array.isArray(input.__filter_patch)
    ) {
      return input;
    }
    const { __filter_patch: rawPatch, ...rest } = input;
    const patch = rawPatch as Json;
    const existing = await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/get", {
        body: { webhook_id: String(rest.webhook_id) } as never,
      }),
    );
    const mergedFilters: Json =
      existing.filters && typeof existing.filters === "object"
        ? { ...(existing.filters as Json) }
        : {};
    if (Object.hasOwn(patch, "where")) mergedFilters.where = patch.where;
    if (Object.hasOwn(patch, "pick")) mergedFilters.pick = patch.pick;
    if (Object.hasOwn(patch, "subject_from")) {
      mergedFilters.subject_from = patch.subject_from;
    }
    if (Object.hasOwn(patch, "contains")) {
      mergedFilters.contains = patch.contains;
    }
    if (patch.__clear_contains === true) {
      delete mergedFilters.contains;
    }
    return { ...rest, filters: mergedFilters };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/updates", {
        body: input as never,
      }),
    ),
  project: (result) => redactWebhookEndpoint(result),
  render: (result) => renderEndpoint(result),
};

const webhookRotateSecret: CommandDefinition = {
  command: ["webhook", "rotate-secret"],
  toolName: "rotate_webhook_secret",
  operationId: false,
  readOnly: false,
  unavailableInTask: webhookUnavailableInTask,
  description:
    "Rotate the signing secret of an inbound webhook endpoint (new secret stays hidden from CLI output; copy it from the Webhook card in Linger UI).",
  usage: ["teamhub webhook rotate-secret <hook-id>"],
  arguments: ["<hook-id>  Webhook endpoint ID (wh_...)."],
  options: {},
  inputSchema: {
    type: "object",
    properties: {
      webhook_id: { type: "string", pattern: "^wh_[a-f0-9]{16,32}$" },
    },
    required: ["webhook_id"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      endpoint: webhookEndpointSchema,
      secret: { type: "string" },
    },
    required: ["endpoint", "secret"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    return { input: { webhook_id: parseHookId(args.positionals[0]) } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/rotate-secret", {
        body: input as never,
      }),
    ),
  project: (result) => redactWebhookWithSecret(result),
  render: (result) => renderEndpoint(result.endpoint as Json, true),
};

const webhookDeliveries: CommandDefinition = {
  command: ["webhook", "deliveries"],
  toolName: "list_webhook_deliveries",
  operationId: false,
  readOnly: true,
  unavailableInTask: webhookUnavailableInTask,
  description:
    "List recent deliveries (up to 7 days retention) for one inbound webhook endpoint.",
  usage: ["teamhub webhook deliveries <hook-id> [--limit 1-100]"],
  arguments: ["<hook-id>  Webhook endpoint ID (wh_...)."],
  options: {
    "--limit": flag("Maximum delivery logs to return (1-100, default 50)."),
  },
  inputSchema: {
    type: "object",
    properties: {
      webhook_id: { type: "string", pattern: "^wh_[a-f0-9]{16,32}$" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    required: ["webhook_id"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      items: { type: "array", items: { type: "object" } },
    },
    required: ["items"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    const webhookId = parseHookId(args.positionals[0]);
    const limit = parseIntegerFlag(option(args, "--limit"), "--limit", 1, 100);
    return { input: { webhook_id: webhookId, ...optional("limit", limit) } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/deliveries", {
        body: input as never,
      }),
    ),
  render: (result) => {
    const items = (result.items as Json[] | undefined) ?? [];
    if (!items.length) return "No webhook deliveries.";
    return [
      `${items.length} deliver${items.length === 1 ? "y" : "ies"}`,
      "",
      "ID  STATUS  HTTP  EVENT  SUBJECT  RECEIVED AT",
      ...items.map((item) =>
        [
          line(item.id),
          line(item.status),
          String(item.http_status),
          line(item.event_type),
          line(item.subject_key),
          line(item.received_at),
        ].join("  "),
      ),
    ].join("\n");
  },
};

const webhookDelete: CommandDefinition = {
  command: ["webhook", "delete"],
  toolName: "delete_webhook",
  operationId: false,
  readOnly: false,
  unavailableInTask: webhookUnavailableInTask,
  description:
    "Delete an inbound webhook endpoint and its retained delivery logs.",
  usage: ["teamhub webhook delete <hook-id>"],
  arguments: ["<hook-id>  Webhook endpoint ID (wh_...)."],
  options: {},
  inputSchema: {
    type: "object",
    properties: {
      webhook_id: { type: "string", pattern: "^wh_[a-f0-9]{16,32}$" },
    },
    required: ["webhook_id"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      deleted: { const: true },
      webhook_id: { type: "string" },
    },
    required: ["deleted", "webhook_id"],
  },
  normalize: async (args) => {
    assertPositionals(args, 1);
    return { input: { webhook_id: parseHookId(args.positionals[0]) } };
  },
  execute: async (input, context) =>
    await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/deletion", {
        body: input as never,
      }),
    ),
  render: (result) => `Deleted webhook ${line(result.webhook_id)}`,
};

const MAX_CHECK_PAYLOAD_BYTES = 64 * 1024;
const REDACTED_PREVIEW_VALUE = "[redacted]";

const SENSITIVE_PREVIEW_SUBSTRINGS = [
  "secret",
  "password",
  "passwd",
  "passphrase",
  "authorization",
  "cookie",
  "signature",
  "apikey",
  "api_key",
  "api-key",
  "ingest_path",
  "ingest_url",
  "callback_url",
  "webhook_url",
  "private_key",
  "private-key",
  "access_key",
  "access-key",
  "credential",
  "x-hub-sig",
] as const;

const SENSITIVE_PREVIEW_WORDS = new Set([
  "secret",
  "secrets",
  "password",
  "passwd",
  "passphrase",
  "pwd",
  "authorization",
  "auth",
  "cookie",
  "cookies",
  "token",
  "tokens",
  "signature",
  "signatures",
  "credential",
  "credentials",
  "bearer",
  "jwt",
]);

function splitPreviewIdentifierWords(segment: string): string[] {
  return segment
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .split(/[^A-Za-z0-9]+/u)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
}

function isSensitivePreviewKey(key: string): boolean {
  for (const rawSegment of key.split(".")) {
    const trimmed = rawSegment.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (SENSITIVE_PREVIEW_SUBSTRINGS.some((sub) => lower.includes(sub))) {
      return true;
    }
    const words = splitPreviewIdentifierWords(trimmed);
    for (let i = 0; i < words.length; i += 1) {
      const word = words[i]!;
      if (SENSITIVE_PREVIEW_WORDS.has(word)) return true;
      const next = words[i + 1];
      if (!next) continue;
      if (
        (word === "api" ||
          word === "private" ||
          word === "access" ||
          word === "signing" ||
          word === "encryption") &&
        next === "key"
      ) {
        return true;
      }
      if (
        (word === "ingest" && (next === "path" || next === "url")) ||
        ((word === "callback" || word === "webhook") && next === "url")
      ) {
        return true;
      }
    }
  }
  return false;
}

function redactPreviewValue(value: unknown): unknown {
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (
      lower.includes("whsec_") ||
      lower.includes("/hooks/v1/") ||
      lower.startsWith("bearer ") ||
      lower.startsWith("bearer-")
    ) {
      return REDACTED_PREVIEW_VALUE;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((elem) => redactPreviewValue(elem));
  }
  if (value && typeof value === "object") {
    const out: Json = {};
    for (const [k, v] of Object.entries(value as Json)) {
      out[k] = isSensitivePreviewKey(k)
        ? REDACTED_PREVIEW_VALUE
        : redactPreviewValue(v);
    }
    return out;
  }
  return value;
}

function redactSubjectKey(
  value: unknown,
  subjectFrom?: string,
): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (subjectFrom && isSensitivePreviewKey(subjectFrom)) {
    return REDACTED_PREVIEW_VALUE;
  }
  return String(redactPreviewValue(value));
}

function projectWebhookCheckRuleFailure(raw: unknown): Json | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entry = raw as Json;
  return {
    rule_index: entry.rule_index,
    path: entry.path,
    op: entry.op,
    reason: entry.reason,
  };
}

function projectWebhookCheckItem(
  raw: unknown,
  subjectFrom?: string,
): Json | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Json;
  const rawFailures = Array.isArray(item.failed_rules) ? item.failed_rules : [];
  const failedRules = rawFailures
    .map(projectWebhookCheckRuleFailure)
    .filter((entry): entry is Json => entry !== null);
  const rawPreview =
    item.picked_preview &&
    typeof item.picked_preview === "object" &&
    !Array.isArray(item.picked_preview)
      ? (redactPreviewValue(item.picked_preview) as Json)
      : {};
  const redactedSubject = redactSubjectKey(item.subject_key, subjectFrom);
  const projected: Json = {
    ...(item.delivery_id !== undefined
      ? { delivery_id: item.delivery_id }
      : {}),
    ...(item.original_status !== undefined
      ? { original_status: item.original_status }
      : {}),
    ...(item.received_at !== undefined
      ? { received_at: item.received_at }
      : {}),
    matched: Boolean(item.matched),
    indeterminate: Boolean(item.indeterminate),
    failed_rules: failedRules,
    ...(redactedSubject !== undefined ? { subject_key: redactedSubject } : {}),
    picked_preview: rawPreview,
    ...(item.note !== undefined ? { note: item.note } : {}),
  };
  return projected;
}

function redactWebhookCheckResult(result: Json, subjectFrom?: string): Json {
  const rawItems = Array.isArray(result.items) ? result.items : [];
  const items = rawItems
    .map((item) => projectWebhookCheckItem(item, subjectFrom))
    .filter((entry): entry is Json => entry !== null);
  return {
    webhook_id: result.webhook_id,
    webhook_name: result.webhook_name,
    adapter: result.adapter,
    enabled: Boolean(result.enabled),
    mode: result.mode,
    total_count: result.total_count,
    matched_count: result.matched_count,
    unmatched_count: result.unmatched_count,
    indeterminate_count:
      typeof result.indeterminate_count === "number"
        ? result.indeterminate_count
        : items.filter((item) => item.indeterminate === true).length,
    items,
  };
}

const webhookCheck: CommandDefinition = {
  command: ["webhook", "check"],
  toolName: "check_webhook",
  operationId: false,
  tier: "A",
  readOnly: true,
  unavailableInTask: webhookUnavailableInTask,
  discoveryTags: [
    "webhook",
    "check",
    "test",
    "dry-run",
    "filter",
    "replay",
    "deliveries",
    "automation",
  ],
  discoveryAliases: [
    "check webhook",
    "test webhook filters",
    "dry-run webhook",
    "replay webhook deliveries",
  ],
  description:
    "Dry-run a webhook endpoint's filters against recent retained deliveries or a sample JSON payload without dispatching wakes.",
  usage: [
    "teamhub webhook check <hook-id> [--limit 1-100] [filter flags]",
    "teamhub webhook check <hook-id> (--payload <json> | --sample-file <path|->) [filter flags]",
  ],
  arguments: ["<hook-id>  Webhook endpoint ID (wh_...)."],
  options: {
    "--limit": flag(
      "Number of recent deliveries to replay (1-100, default 20; mutually exclusive with --payload/--sample-file).",
    ),
    "--payload": flag(
      "Inline JSON object sample payload to dry-run (at most 64 KiB; mutually exclusive with --sample-file and --limit).",
    ),
    "--sample-file": flag(
      "Read sample JSON object payload from a local file or - for stdin (at most 64 KiB; mutually exclusive with --payload and --limit).",
    ),
    "--sample-headers": flag(
      'Optional JSON object of sample HTTP headers for headers.* rules (e.g. \'{"X-GitHub-Event":"release"}\'; sensitive headers are stripped).',
    ),
    ...filterOptions,
  },
  examples: [
    "teamhub webhook check wh_0123456789abcdef0123456789abcdef --limit 20",
    'teamhub webhook check wh_0123456789abcdef0123456789abcdef --payload \'{"action":"opened","pull_request":{"number":42}}\' --sample-headers \'{"X-GitHub-Event":"pull_request"}\' --where "headers.x-github-event eq pull_request"',
    "teamhub webhook check wh_0123456789abcdef0123456789abcdef --sample-file ./sample.json --where action=opened --pick pull_request.number",
  ],
  inputSchema: {
    type: "object",
    properties: {
      webhook_id: { type: "string", pattern: "^wh_[a-f0-9]{16,32}$" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
      payload: { type: "object", additionalProperties: true },
      sample_headers: {
        type: "object",
        additionalProperties: { type: "string" },
      },
      filters: webhookFiltersSchema,
    },
    required: ["webhook_id"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      webhook_id: { type: "string" },
      webhook_name: { type: "string" },
      adapter: { enum: [...webhookAdapters] },
      enabled: { type: "boolean" },
      mode: { enum: ["deliveries", "sample"] },
      total_count: { type: "integer", minimum: 0 },
      matched_count: { type: "integer", minimum: 0 },
      unmatched_count: { type: "integer", minimum: 0 },
      indeterminate_count: { type: "integer", minimum: 0 },
      items: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            delivery_id: { type: "string" },
            original_status: { type: "string" },
            received_at: { type: "string" },
            matched: { type: "boolean" },
            indeterminate: { type: "boolean" },
            failed_rules: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  rule_index: { type: "integer" },
                  path: { type: "string" },
                  op: { type: "string" },
                  reason: { type: "string" },
                },
                required: ["rule_index", "path", "op", "reason"],
              },
            },
            subject_key: { type: "string" },
            picked_preview: { type: "object", additionalProperties: true },
            note: { type: "string" },
          },
          required: [
            "matched",
            "indeterminate",
            "failed_rules",
            "picked_preview",
          ],
        },
      },
    },
    additionalProperties: false,
    required: [
      "webhook_id",
      "webhook_name",
      "adapter",
      "enabled",
      "mode",
      "total_count",
      "matched_count",
      "unmatched_count",
      "indeterminate_count",
      "items",
    ],
  },
  normalize: async (args, reader) => {
    assertPositionals(args, 1);
    const webhookId = parseHookId(args.positionals[0]);
    const rawLimit = option(args, "--limit");
    const rawPayload = option(args, "--payload");
    const sampleFile = option(args, "--sample-file");
    const rawSampleHeaders = option(args, "--sample-headers");
    if (rawPayload !== undefined && sampleFile !== undefined) {
      throw conflictingFlags(["--payload", "--sample-file"]);
    }
    if (
      rawLimit !== undefined &&
      (rawPayload !== undefined || sampleFile !== undefined)
    ) {
      throw conflictingFlags([
        "--limit",
        rawPayload !== undefined ? "--payload" : "--sample-file",
      ]);
    }
    if (
      rawSampleHeaders !== undefined &&
      rawPayload === undefined &&
      sampleFile === undefined
    ) {
      throw missingFlag(["--payload", "--sample-file"]);
    }
    let sampleHeaders: Record<string, string> | undefined;
    if (rawSampleHeaders !== undefined) {
      const parsedHeaders = parseJsonValue(
        rawSampleHeaders,
        "--sample-headers",
      );
      if (
        parsedHeaders === null ||
        typeof parsedHeaders !== "object" ||
        Array.isArray(parsedHeaders)
      ) {
        throw invalidFlag(
          "--sample-headers",
          "invalid_type",
          "expected a JSON object of header name -> string value.",
        );
      }
      const entries = Object.entries(parsedHeaders as Json);
      if (entries.length > 64) {
        throw invalidFlag(
          "--sample-headers",
          "out_of_range",
          "at most 64 sample headers are allowed.",
        );
      }
      sampleHeaders = {};
      for (const [k, v] of entries) {
        if (typeof v !== "string") {
          throw invalidFlag(
            "--sample-headers",
            "invalid_type",
            `header ${echo(k)} value must be a string.`,
          );
        }
        sampleHeaders[k] = v;
      }
    }
    const limit = parseIntegerFlag(rawLimit, "--limit", 1, 100);
    let payload: Json | undefined;
    if (rawPayload !== undefined || sampleFile !== undefined) {
      const flagName = rawPayload !== undefined ? "--payload" : "--sample-file";
      const text =
        rawPayload !== undefined
          ? rawPayload
          : await reader.text(sampleFile!, "--sample-file");
      const bytes = Buffer.byteLength(text, "utf8");
      if (bytes > MAX_CHECK_PAYLOAD_BYTES) {
        throw invalidFlag(
          flagName,
          "out_of_range",
          `must be at most ${MAX_CHECK_PAYLOAD_BYTES} bytes (64 KiB); got ${bytes} bytes.`,
        );
      }
      const parsed = parseJsonValue(
        text,
        flagName,
        rawPayload !== undefined ? "--sample-file" : undefined,
      );
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        throw invalidFlag(flagName, "invalid_type", "expected a JSON object.");
      }
      const serializedBytes = Buffer.byteLength(JSON.stringify(parsed), "utf8");
      if (serializedBytes > MAX_CHECK_PAYLOAD_BYTES) {
        throw invalidFlag(
          flagName,
          "out_of_range",
          `must be at most ${MAX_CHECK_PAYLOAD_BYTES} bytes (64 KiB) when serialized; got ${serializedBytes} bytes.`,
        );
      }
      payload = parsed as Json;
    }
    const filters = await parseFilters(args, reader);
    return {
      input: {
        webhook_id: webhookId,
        ...optional("limit", limit),
        ...optional("payload", payload),
        ...optional("sample_headers", sampleHeaders),
        ...optional("filters", filters),
      },
    };
  },
  execute: async (input, context) => {
    const result = await teamHubData(
      context.client.api.POST("/api/agent/v1/webhooks/check", {
        body: input as never,
      }),
    );
    const filters = input.filters as Json | undefined;
    const subjectFrom =
      typeof filters?.subject_from === "string"
        ? filters.subject_from
        : undefined;
    return redactWebhookCheckResult(result, subjectFrom);
  },
  project: (result) => redactWebhookCheckResult(result),
  render: (result) => {
    const items = (result.items as Json[] | undefined) ?? [];
    const indeterminateCount = Number(result.indeterminate_count ?? 0);
    const summaryParts = [`${String(result.unmatched_count)} unmatched`];
    if (indeterminateCount > 0) {
      summaryParts.push(`${String(indeterminateCount)} indeterminate`);
    }
    const lines = [
      `Webhook check: ${line(result.webhook_name)} (${line(result.webhook_id)}) [${line(result.adapter)}, enabled=${String(result.enabled)}, mode=${line(result.mode)}]`,
      `Matched ${String(result.matched_count)}/${String(result.total_count)} (${summaryParts.join(", ")})`,
    ];
    if (!items.length) {
      lines.push("No retained deliveries to check.");
      return lines.join("\n");
    }
    lines.push("");
    for (const item of items) {
      const statusTag =
        item.indeterminate === true
          ? "INDETERMINATE"
          : item.matched === true
            ? "MATCH"
            : "NO MATCH";
      const idPart = item.delivery_id ? line(item.delivery_id) : "sample";
      const metaParts = [
        item.original_status ? `was=${line(item.original_status)}` : "",
        item.received_at ? line(item.received_at) : "",
      ].filter(Boolean);
      lines.push(
        `[${statusTag}] ${idPart}${metaParts.length ? ` (${metaParts.join(", ")})` : ""}`,
      );
      if (item.subject_key) {
        lines.push(`  subject_key: ${line(item.subject_key)}`);
      }
      const failedRules = (item.failed_rules as Json[] | undefined) ?? [];
      if (failedRules.length > 0) {
        lines.push("  failed_rules:");
        for (const rule of failedRules) {
          lines.push(
            `    #${String(rule.rule_index)} ${line(rule.path)} ${line(rule.op)}: ${line(rule.reason)}`,
          );
        }
      }
      const preview = item.picked_preview as Json | undefined;
      if (preview && Object.keys(preview).length > 0) {
        lines.push(`  picked_preview: ${JSON.stringify(preview)}`);
      }
      if (item.note) {
        lines.push(`  note: ${line(item.note)}`);
      }
    }
    return lines.join("\n");
  },
};

export const webhookCommandDefinitions: readonly CommandDefinition[] = [
  webhookCreate,
  webhookList,
  webhookGet,
  webhookUpdate,
  webhookRotateSecret,
  webhookDeliveries,
  webhookCheck,
  webhookDelete,
];
