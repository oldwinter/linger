import path from "node:path";
import { runCli, type CliDependencies } from "../cli.js";
import type {
  CommandDefinition,
  CommandOption,
} from "../command-definition.js";
import {
  resolveCommandApproval,
  resolveCommandApprovalForArgs,
  resolveCommandTier,
} from "../command-manifest.js";
import {
  EXIT_CODE_PENDING_CONFIRMATION,
  LEGACY_CONFIRM_STATUSES,
  PENDING_CONFIRMATION_STATUS,
  isValidConfirmationRequestId,
} from "../confirmation-contract.js";
import {
  commandDefinitions,
  commandOptions,
  commandSchema,
} from "../domain-commands.js";
import {
  DRY_RUN_SUPPORTED_COMMANDS,
  EXPECTED_VERSION_PATTERN,
} from "../dry-run-contract.js";
import { parseCliDurationMs } from "../duration.js";
import { GLOBAL_OUTPUT_OPTIONS } from "../output-budget.js";
import { validateObjectArgsAgainstInputSchema } from "./input-schema-guard.js";
import {
  JSONRPC_ERROR,
  McpProtocolError,
  findForbiddenObjectKey,
  isPlainObject,
  sanitizeSingleLineText,
} from "./protocol.js";

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export type McpActionReceiptTransport = "mcp_stdio" | "mcp_http";
export type McpActionReceiptTier = "A" | "B" | "C" | "unknown";
export type McpActionReceiptOutcome =
  | "succeeded"
  | "approval_required"
  | "denied"
  | "failed";

export interface McpActionReceipt {
  readonly receipt_version: "v1";
  readonly transport: McpActionReceiptTransport;
  readonly command: string;
  readonly tier: McpActionReceiptTier;
  readonly read_only_enforced: boolean;
  readonly dry_run: boolean;
  readonly outcome: McpActionReceiptOutcome;
  readonly exit_code: number;
  readonly duration_ms: number;
  readonly recorded_at: string;
}

export interface McpToolCallResult {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly isError?: true;
  readonly action_receipt?: McpActionReceipt;
  readonly _meta?: {
    readonly action_receipt: McpActionReceipt;
  };
}

export interface McpExecutionEnvironment {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch: typeof fetch;
  readonly readOnly: boolean;
  readonly transport?: McpActionReceiptTransport;
  readonly timing?: CliDependencies["timing"];
  readonly lookupHost?: CliDependencies["lookupHost"];
  readonly sleep?: CliDependencies["sleep"];
  readonly signal?: AbortSignal;
}

export const MCP_META_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "discover_capabilities",
    description:
      "Search LingerX CLI capabilities offline by English or Chinese query, domain, and limit.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          maxLength: 200,
          description: "English or Chinese intent, keyword, or command.",
        },
        domain: {
          type: "string",
          maxLength: 64,
          description: "Optional top-level domain filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 25,
          description: "Max hits (1-25, default 10).",
        },
      },
    },
  },
  {
    name: "describe_capability",
    description:
      "Inspect offline schema, tier, flags, and examples of one registered CLI capability.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description:
            "Exact command path, e.g. 'pulse goals' or 'room update'.",
        },
      },
    },
  },
  {
    name: "invoke_capability",
    description:
      "Execute a registered CLI capability in-process under Tier A/B/C governance and output budgets.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["command"],
      properties: {
        command: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Registered command path, e.g. 'pulse goals'.",
        },
        args: {
          description:
            "Structured option/positional object or argv string array.",
          oneOf: [
            { type: "object", additionalProperties: true },
            {
              type: "array",
              items: { type: "string" },
              maxItems: 128,
            },
          ],
        },
        fields: {
          type: "string",
          maxLength: 512,
          description: "Comma-separated JSON field paths.",
        },
        compact: {
          type: "boolean",
          description: "Strip null and empty fields.",
        },
        max_tokens: {
          type: "integer",
          minimum: 64,
          description: "Estimated token budget (>= 64).",
        },
        dry_run: {
          type: "boolean",
          description: "Plan without mutating on supported write commands.",
        },
        expected_version: {
          type: "string",
          maxLength: 256,
          description: "TOCTOU state version token from --dry-run.",
        },
      },
    },
  },
];

const COMMAND_TOKEN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const MAX_ARGS_ITEMS = 128;
const MAX_MCP_EVENTS_TAIL_EVENTS = 50;
const MAX_MCP_EVENTS_TAIL_TIMEOUT_MS = 30_000;
const MAX_FIELDS_LENGTH = 512;

const PENDING_APPROVAL_OUTCOME_STATUSES: ReadonlySet<string> = new Set([
  PENDING_CONFIRMATION_STATUS,
  ...LEGACY_CONFIRM_STATUSES,
  "approval_required",
]);

const NESTED_CONFIRMATION_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  ...PENDING_APPROVAL_OUTCOME_STATUSES,
]);

function hasPendingConfirmationField(obj: Record<string, unknown>): boolean {
  if (
    typeof obj.status === "string" &&
    PENDING_APPROVAL_OUTCOME_STATUSES.has(obj.status)
  ) {
    return true;
  }
  if (obj.action === "confirmation_requested") {
    return true;
  }
  if (
    isPlainObject(obj.confirmation) &&
    typeof obj.confirmation.status === "string" &&
    NESTED_CONFIRMATION_PENDING_STATUSES.has(obj.confirmation.status)
  ) {
    return true;
  }
  return false;
}

function isPendingApprovalStructuredPayload(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (hasPendingConfirmationField(value)) {
    return true;
  }
  if (
    isPlainObject(value.result) &&
    hasPendingConfirmationField(value.result)
  ) {
    return true;
  }
  return false;
}

/**
 * Commands marked `readOnly: true` for remote TeamHub API semantics that still
 * write downloaded/exported files or working-copy state to the local host
 * filesystem (even when `-o`/`--output` is omitted) or read arbitrary local
 * files from disk to upload them. Blocked fail-closed under `--read-only`.
 */
const READ_ONLY_LOCAL_IO_BLOCKED_COMMANDS: ReadonlySet<string> = new Set([
  "docs get",
  "docs image get",
  "docs file get",
  "gmail download",
  "outlook download",
  "feishu-mail download",
  "figma export",
  "gdrive download",
  "slack download",
  "agent package export",
  "wiki export-garden",
  "briefing audio",
  "ocr",
  "meetings memo set",
]);

/**
 * Host-daemon inspection commands (Herdr Core) that can read arbitrary host or
 * remote files, live terminal scrollback, running terminal processes/cwds, or
 * machine inventories. Blocked fail-closed under `--read-only` together with a
 * structural `computer hc` / `herdr_core_` namespace guard so newly added
 * sibling readers cannot slip through.
 */
const READ_ONLY_HOST_INSPECTION_BLOCKED_COMMANDS: ReadonlySet<string> = new Set(
  [
    "computer hc file-read",
    "computer hc read",
    "computer hc get",
    "computer hc ls",
    "computer hc status",
    "computer hc templates",
    "computer hc machines",
  ],
);

/**
 * Commands that can read local daemon bridge config files, launch local host
 * browsers (including signed-in browser sessions), or post interactive chat
 * authorization/key/notice cards on fallback. Blocked fail-closed under
 * `--read-only`.
 */
const READ_ONLY_LOCAL_BRIDGE_BLOCKED_COMMANDS: ReadonlySet<string> = new Set([
  "web open",
  "web search",
]);

// Derive blocked tool names from canonical command lists so compatibility
// aliases sharing a blocked toolName cannot bypass `--read-only`.
const READ_ONLY_LOCAL_IO_BLOCKED_TOOL_NAMES: ReadonlySet<string> = new Set(
  commandDefinitions
    .filter((def) =>
      READ_ONLY_LOCAL_IO_BLOCKED_COMMANDS.has(def.command.join(" ")),
    )
    .map((def) => def.toolName),
);

const READ_ONLY_LOCAL_BRIDGE_BLOCKED_TOOL_NAMES: ReadonlySet<string> = new Set(
  commandDefinitions
    .filter((def) =>
      READ_ONLY_LOCAL_BRIDGE_BLOCKED_COMMANDS.has(def.command.join(" ")),
    )
    .map((def) => def.toolName),
);

export type McpReadOnlyBlockKind =
  | "recursion"
  | "streaming"
  | "docs_get"
  | "local_io"
  | "host_inspection"
  | "local_bridge"
  | "non_read_only";

export function classifyMcpReadOnlyCommandBlock(
  def: CommandDefinition,
): McpReadOnlyBlockKind | undefined {
  const commandName = def.command.join(" ");
  if (def.command[0] === "mcp") {
    return "recursion";
  }
  if (def.streaming && commandName !== "events tail") {
    return "streaming";
  }
  if (commandName === "docs get") {
    return "docs_get";
  }
  if (
    READ_ONLY_LOCAL_IO_BLOCKED_COMMANDS.has(commandName) ||
    READ_ONLY_LOCAL_IO_BLOCKED_TOOL_NAMES.has(def.toolName) ||
    (def.fileRoute !== undefined && def.fileRoute !== "docs/ls")
  ) {
    return "local_io";
  }
  if (
    READ_ONLY_HOST_INSPECTION_BLOCKED_COMMANDS.has(commandName) ||
    (def.command[0] === "computer" && def.command[1] === "hc") ||
    def.toolName.startsWith("herdr_core_")
  ) {
    return "host_inspection";
  }
  if (
    READ_ONLY_LOCAL_BRIDGE_BLOCKED_COMMANDS.has(commandName) ||
    READ_ONLY_LOCAL_BRIDGE_BLOCKED_TOOL_NAMES.has(def.toolName)
  ) {
    return "local_bridge";
  }
  const approval = resolveCommandApproval(def);
  const tier = resolveCommandTier(def, approval);
  if (!def.readOnly || tier !== "A" || approval !== "allow") {
    return "non_read_only";
  }
  return undefined;
}

export function isMcpReadOnlyCommandAllowed(def: CommandDefinition): boolean {
  return classifyMcpReadOnlyCommandBlock(def) === undefined;
}

const RESERVED_META_FLAGS = new Set(["--help", "-h", "--schema"]);
const DISALLOWED_STDIN_VALUES = new Set([
  "-",
  "/dev/stdin",
  "/dev/fd/0",
  "/proc/self/fd/0",
  "/proc/thread-self/fd/0",
]);

function toolSuccess(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

function toolError(payload: Record<string, unknown>): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
  };
}

function toolSuccessWithReceipt(
  payload: unknown,
  receipt: McpActionReceipt,
): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    action_receipt: receipt,
    _meta: { action_receipt: receipt },
  };
}

function toolErrorWithReceipt(
  payload: Record<string, unknown>,
  receipt: McpActionReceipt,
): McpToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
    action_receipt: receipt,
    _meta: { action_receipt: receipt },
  };
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string,
): void {
  const forbidden = findForbiddenObjectKey(obj);
  if (forbidden) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      `${toolName}: forbidden key "${forbidden}".`,
    );
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `${toolName}: unknown parameter "${sanitizeSingleLineText(key, 64)}".`,
      );
    }
  }
}

export function normalizeCommandPath(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\p{Cc}]/u.test(trimmed)) {
    return undefined;
  }
  const parts = trimmed.split(/\s+/u).filter(Boolean);
  if (parts[0] === "teamhub") {
    parts.shift();
  }
  if (parts.length === 0 || parts.length > 6) {
    return undefined;
  }
  for (const token of parts) {
    if (!COMMAND_TOKEN_RE.test(token)) {
      return undefined;
    }
  }
  return parts;
}

export function findExactCommand(
  tokens: readonly string[],
): CommandDefinition | undefined {
  return commandDefinitions.find(
    (def) =>
      def.command.length === tokens.length &&
      def.command.every((part, idx) => part === tokens[idx]),
  );
}

async function handleDiscoverCapabilities(
  args: Record<string, unknown>,
  runtime: McpExecutionEnvironment,
): Promise<McpToolCallResult> {
  assertAllowedKeys(
    args,
    new Set(["query", "domain", "limit"]),
    "discover_capabilities",
  );

  const rawQuery = args.query;
  if (rawQuery !== undefined && typeof rawQuery !== "string") {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "discover_capabilities: query must be a string.",
    );
  }
  const query = rawQuery?.trim() ?? "";
  if (query.length > 200) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "discover_capabilities: query must be at most 200 characters.",
    );
  }

  const rawDomain = args.domain;
  if (rawDomain !== undefined && typeof rawDomain !== "string") {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "discover_capabilities: domain must be a string.",
    );
  }
  const domain = rawDomain?.trim().toLowerCase() || undefined;
  if (domain !== undefined && domain.length > 64) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "discover_capabilities: domain must be at most 64 characters.",
    );
  }

  const rawLimit = args.limit;
  let limit = 10;
  if (rawLimit !== undefined) {
    if (
      typeof rawLimit !== "number" ||
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > 25
    ) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "discover_capabilities: limit must be an integer between 1 and 25.",
      );
    }
    limit = rawLimit;
  }

  const availableDefinitions = runtime.readOnly
    ? commandDefinitions.filter(isMcpReadOnlyCommandAllowed)
    : commandDefinitions;

  if (query.length > 0) {
    // Dynamic import keeps `teamhub-chunks/capabilities-index-*.js` as a lazy split chunk.
    const { searchCapabilities } = await import("../capabilities-index.js");
    const result = searchCapabilities(query, availableDefinitions, {
      ...(domain ? { domain } : {}),
      limit,
      resolveApproval: resolveCommandApproval,
    });
    const hits = result.matches.map((match) => ({
      command: match.command,
      summary: match.description,
      domain: match.domain,
      tier: match.tier,
      supports_dry_run: DRY_RUN_SUPPORTED_COMMANDS.has(match.command),
      ...(match.recommended_invocation
        ? { recommended_invocation: match.recommended_invocation }
        : {}),
    }));
    return toolSuccess({
      query,
      ...(domain ? { domain } : {}),
      total_matches: result.total_matches,
      hits,
    });
  }

  // Query omitted: return bounded offline catalog slice filtered by optional domain.
  const filtered = availableDefinitions
    .filter((def) => {
      const defDomain = (def.command[0] ?? "").toLowerCase();
      if (domain && defDomain !== domain) return false;
      if (!domain && def.compatibilityAlias) return false;
      return true;
    })
    .map((def) => {
      const command = def.command.join(" ");
      const tier = resolveCommandTier(def, resolveCommandApproval(def));
      return {
        command,
        summary: def.description,
        domain: def.command[0] ?? "",
        tier,
        supports_dry_run: DRY_RUN_SUPPORTED_COMMANDS.has(command),
      };
    })
    .sort((a, b) =>
      a.command < b.command ? -1 : a.command > b.command ? 1 : 0,
    );

  return toolSuccess({
    query: "",
    ...(domain ? { domain } : {}),
    total_matches: filtered.length,
    hits: filtered.slice(0, limit),
  });
}

async function handleDescribeCapability(
  args: Record<string, unknown>,
  runtime: McpExecutionEnvironment,
): Promise<McpToolCallResult> {
  assertAllowedKeys(args, new Set(["command"]), "describe_capability");
  const rawCommand = args.command;
  if (typeof rawCommand !== "string" || !rawCommand.trim()) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "describe_capability: command must be a non-empty string.",
    );
  }
  const tokens = normalizeCommandPath(rawCommand);
  const def = tokens ? findExactCommand(tokens) : undefined;
  if (!def) {
    return toolError({
      code: "usage",
      message: `Unknown CLI capability "${sanitizeSingleLineText(rawCommand, 128)}". Use discover_capabilities to find registered commands.`,
      next_action: "fix_arguments",
      retryable: false,
    });
  }

  const commandName = def.command.join(" ");
  const approval = resolveCommandApproval(def);
  const tier = resolveCommandTier(def, approval);
  const schemaDoc = await commandSchema(def);

  return toolSuccess({
    command: commandName,
    summary: def.description,
    domain: def.command[0] ?? "",
    tier,
    read_only: def.readOnly,
    approval,
    ...(runtime.readOnly
      ? { allowed_in_read_only: isMcpReadOnlyCommandAllowed(def) }
      : {}),
    supports_dry_run: DRY_RUN_SUPPORTED_COMMANDS.has(commandName),
    input_schema: schemaDoc.input_schema,
    cli: schemaDoc.cli,
    examples: def.examples ?? [],
    global_output_flags: ["fields", "compact", "max_tokens"],
  });
}

function keyToFlagName(key: string): string {
  if (key.startsWith("--")) return key;
  const kebab = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .replaceAll("_", "-")
    .toLowerCase();
  return `--${kebab}`;
}

function extractPositionalNames(def: CommandDefinition): string[] {
  const names: string[] = [];
  for (const line of def.arguments ?? []) {
    const match = /^\s*(?:\[)?<([a-zA-Z0-9_-]+)>/u.exec(line);
    if (match?.[1]) {
      names.push(match[1].replaceAll("-", "_").toLowerCase());
    }
  }
  return names;
}

function scalarToCliString(value: unknown, label: string): string {
  if (typeof value === "string") {
    if (value.includes("\0")) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `Argument "${label}" must not contain NUL bytes.`,
      );
    }
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  throw new McpProtocolError(
    JSONRPC_ERROR.INVALID_PARAMS,
    `Argument "${label}" must be a string or finite number.`,
  );
}

function convertObjectArgsToArgv(
  def: CommandDefinition,
  rawArgs: Record<string, unknown>,
): string[] {
  const forbidden = findForbiddenObjectKey(rawArgs);
  if (forbidden) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      `invoke_capability: forbidden key "${forbidden}" in args.`,
    );
  }

  const allowedOptions = commandOptions(def) as Record<
    string,
    {
      readonly boolean?: boolean;
      readonly repeatable?: boolean;
      readonly json?: string;
    }
  >;
  const positionalNames = extractPositionalNames(def);
  validateObjectArgsAgainstInputSchema(
    def.inputSchema,
    rawArgs,
    allowedOptions,
    positionalNames,
  );
  const schemaProperties =
    def.inputSchema &&
    isPlainObject(def.inputSchema) &&
    isPlainObject(def.inputSchema.properties)
      ? def.inputSchema.properties
      : undefined;
  const positionalsByIndex = new Map<number, string>();
  const explicitPositionals: string[] = [];
  let explicitPositionalsSeen = false;
  const flagTokens: string[] = [];
  const emittedFlagNames = new Set<string>();

  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    if (/[\p{Cc}\s]/u.test(key) || !key) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `Invalid argument key "${sanitizeSingleLineText(key, 64)}".`,
      );
    }

    if (
      key === "_positionals" ||
      (key === "positionals" && !Object.hasOwn(allowedOptions, "--positionals"))
    ) {
      if (explicitPositionalsSeen) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          "Conflicting positional arguments: do not pass both _positionals and positionals.",
        );
      }
      explicitPositionalsSeen = true;
      if (!Array.isArray(value) || value.length > 16) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `${key} must be an array of at most 16 string values.`,
        );
      }
      for (const item of value) {
        const str = scalarToCliString(item, key);
        if (str.startsWith("-")) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            `Positional argument must not start with "-".`,
          );
        }
        explicitPositionals.push(str);
      }
      continue;
    }

    const flagName = keyToFlagName(key);
    const normalizedKey = key
      .replace(/^--/u, "")
      .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
      .replaceAll("-", "_")
      .toLowerCase();
    if (RESERVED_META_FLAGS.has(flagName) || flagName === "--json") {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `Flag "${flagName}" is managed by the MCP server and cannot be passed in args.`,
      );
    }

    if (Object.hasOwn(allowedOptions, flagName)) {
      if (emittedFlagNames.has(flagName)) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `Duplicate or conflicting argument for flag "${flagName}".`,
        );
      }
      const opt = allowedOptions[flagName]!;
      if (opt.boolean) {
        if (typeof value !== "boolean") {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            `Flag "${flagName}" expects a boolean value.`,
          );
        }
        emittedFlagNames.add(flagName);
        if (value) {
          flagTokens.push(flagName);
        }
        continue;
      }

      const emitValue = (item: unknown) => {
        if (
          opt.json !== undefined &&
          typeof item === "object" &&
          item !== null
        ) {
          flagTokens.push(`${flagName}=${JSON.stringify(item)}`);
          return;
        }
        const str = scalarToCliString(item, key);
        // Use `--flag=value` so flag values can never be re-interpreted as separate flags.
        flagTokens.push(`${flagName}=${str}`);
      };

      const propSchema =
        schemaProperties && isPlainObject(schemaProperties[normalizedKey])
          ? schemaProperties[normalizedKey]
          : undefined;

      if (opt.repeatable && Array.isArray(value)) {
        if (value.length > 64) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            `Flag "${flagName}" exceeds maximum repeatable length (64).`,
          );
        }
        emittedFlagNames.add(flagName);
        for (const item of value) {
          emitValue(item);
        }
      } else if (
        opt.json === undefined &&
        !opt.repeatable &&
        Array.isArray(value) &&
        propSchema?.type === "array"
      ) {
        const maxListLength =
          (normalizedKey === "segment_ids" ||
            normalizedKey === "document_ids") &&
          typeof propSchema.maxItems === "number" &&
          Number.isInteger(propSchema.maxItems) &&
          propSchema.maxItems > 0 &&
          propSchema.maxItems <= 200
            ? propSchema.maxItems
            : 64;
        if (value.length > maxListLength) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            `Flag "${flagName}" exceeds maximum list length (${maxListLength}).`,
          );
        }
        if (value.length === 0) {
          if (
            typeof propSchema.minItems === "number" &&
            propSchema.minItems > 0
          ) {
            throw new McpProtocolError(
              JSONRPC_ERROR.INVALID_PARAMS,
              `Flag "${flagName}" requires at least ${propSchema.minItems} item(s).`,
            );
          }
          emittedFlagNames.add(flagName);
          continue;
        }
        const csvItems: string[] = [];
        for (const item of value) {
          const itemStr = scalarToCliString(item, key).trim();
          if (!itemStr) {
            throw new McpProtocolError(
              JSONRPC_ERROR.INVALID_PARAMS,
              `Argument "${key}" array entries must be non-empty.`,
            );
          }
          if (itemStr.includes(",")) {
            throw new McpProtocolError(
              JSONRPC_ERROR.INVALID_PARAMS,
              `Argument "${key}" array entries must not contain commas.`,
            );
          }
          csvItems.push(itemStr);
        }
        emittedFlagNames.add(flagName);
        flagTokens.push(`${flagName}=${csvItems.join(",")}`);
      } else {
        emittedFlagNames.add(flagName);
        emitValue(value);
      }
      continue;
    }

    if (
      normalizedKey === "expected_state_version" &&
      Object.hasOwn(allowedOptions, "--expected-version")
    ) {
      if (emittedFlagNames.has("--expected-version")) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          'Conflicting arguments: do not pass both "expected_version" and "expected_state_version".',
        );
      }
      const str = scalarToCliString(value, key);
      emittedFlagNames.add("--expected-version");
      flagTokens.push(`--expected-version=${str}`);
      continue;
    }

    if (normalizedKey.endsWith("_ms") && normalizedKey.length > 3) {
      const baseKey = normalizedKey.slice(0, -3);
      const baseFlagName = keyToFlagName(baseKey);
      const baseOpt = Object.hasOwn(allowedOptions, baseFlagName)
        ? allowedOptions[baseFlagName]
        : undefined;
      if (
        baseOpt &&
        !baseOpt.boolean &&
        schemaProperties &&
        isPlainObject(schemaProperties[normalizedKey])
      ) {
        if (emittedFlagNames.has(baseFlagName)) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            `Conflicting arguments: do not pass both "${baseKey}" and "${key}".`,
          );
        }
        if (
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value <= 0
        ) {
          throw new McpProtocolError(
            JSONRPC_ERROR.INVALID_PARAMS,
            `Argument "${key}" must be a positive integer number of milliseconds.`,
          );
        }
        emittedFlagNames.add(baseFlagName);
        flagTokens.push(`${baseFlagName}=${value}ms`);
        continue;
      }
    }

    const posIndex = positionalNames.indexOf(normalizedKey);
    if (posIndex >= 0) {
      if (positionalsByIndex.has(posIndex)) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `Duplicate or conflicting argument for positional parameter "${positionalNames[posIndex]}".`,
        );
      }
      const str = scalarToCliString(value, key);
      if (str.startsWith("-")) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `Positional argument "${key}" must not start with "-".`,
        );
      }
      positionalsByIndex.set(posIndex, str);
      continue;
    }

    // Fallback: if the command accepts exactly 1 positional and `key` is a
    // required property of its inputSchema without a matching `--flag`.
    const schemaProps =
      def.inputSchema &&
      isPlainObject(def.inputSchema) &&
      Array.isArray(def.inputSchema.required)
        ? (def.inputSchema.required as unknown[]).filter(
            (r): r is string => typeof r === "string",
          )
        : [];
    if (
      positionalNames.length === 1 &&
      schemaProps.length === 1 &&
      schemaProps[0] === normalizedKey
    ) {
      if (positionalsByIndex.has(0)) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `Duplicate or conflicting argument for positional parameter "${positionalNames[0]}".`,
        );
      }
      const str = scalarToCliString(value, key);
      if (str.startsWith("-")) {
        throw new McpProtocolError(
          JSONRPC_ERROR.INVALID_PARAMS,
          `Positional argument "${key}" must not start with "-".`,
        );
      }
      positionalsByIndex.set(0, str);
      continue;
    }

    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      `Unknown argument "${sanitizeSingleLineText(key, 64)}" for command "${def.command.join(" ")}".`,
    );
  }

  if (explicitPositionalsSeen && positionalsByIndex.size > 0) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "Conflicting positional arguments: do not combine _positionals/positionals with named positional keys.",
    );
  }

  const orderedPositionals: string[] = [...explicitPositionals];
  for (const idx of [...positionalsByIndex.keys()].sort((a, b) => a - b)) {
    orderedPositionals.push(positionalsByIndex.get(idx)!);
  }

  const argv = [...orderedPositionals, ...flagTokens];
  if (argv.length > MAX_ARGS_ITEMS) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      `Expanded arguments exceed limit of ${MAX_ARGS_ITEMS} tokens.`,
    );
  }
  return argv;
}

function validateArgvArray(rawArgs: readonly unknown[]): string[] {
  if (rawArgs.length > MAX_ARGS_ITEMS) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      `args array exceeds maximum length of ${MAX_ARGS_ITEMS}.`,
    );
  }
  const out: string[] = [];
  for (const item of rawArgs) {
    if (typeof item !== "string") {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "Every element of args array must be a string.",
      );
    }
    if (item.includes("\0")) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "Arguments must not contain NUL bytes.",
      );
    }
    out.push(item);
  }
  return out;
}

interface ScannedCliFlag {
  readonly rawToken: string;
  readonly name: string;
  readonly lowerName: string;
  readonly known: boolean;
  readonly hasInlineValue: boolean;
  readonly value: string | undefined;
  readonly tokenIndex: number;
}

interface ScannedCliArgv {
  readonly terminatorIndex: number;
  readonly flags: readonly ScannedCliFlag[];
  readonly positionals: readonly string[];
  readonly firstSyntaxErrorIndex: number;
}

function lookupCommandOptionDefinition(
  name: string,
  definitions: Readonly<Record<string, CommandOption>>,
  globalDefinitions: Readonly<Record<string, CommandOption>>,
): CommandOption | undefined {
  if (Object.hasOwn(definitions, name)) return definitions[name];
  if (Object.hasOwn(globalDefinitions, name)) return globalDefinitions[name];
  return undefined;
}

function hasRemainingPositionalArg(
  argv: readonly string[],
  startIndex: number,
  definitions: Readonly<Record<string, CommandOption>>,
  globalDefinitions: Readonly<Record<string, CommandOption>>,
): boolean {
  for (let index = startIndex; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") return index + 1 < argv.length;
    if (!token.startsWith("-")) return true;
    const separator = token.indexOf("=");
    if (separator >= 0) continue;
    const definition = lookupCommandOptionDefinition(
      token,
      definitions,
      globalDefinitions,
    );
    if (!definition || definition.boolean) continue;
    const next = argv[index + 1];
    if (next === undefined) continue;
    if (definition.optionalValue) {
      if (
        !next.startsWith("-") &&
        (definition.optionalValueMatches === undefined ||
          definition.optionalValueMatches(next))
      ) {
        index += 1;
      }
      continue;
    }
    index += 1;
  }
  return false;
}

function scanCommandArgv(
  argv: readonly string[],
  def: CommandDefinition,
): ScannedCliArgv {
  const definitions = commandOptions(def) as Readonly<
    Record<string, CommandOption>
  >;
  const globalDefinitions = GLOBAL_OUTPUT_OPTIONS;
  const flags: ScannedCliFlag[] = [];
  const positionals: string[] = [];
  const seenKnownFlags = new Set<string>();
  const seenBareFlags = new Set<string>();
  let terminatorIndex = -1;
  let literal = false;
  let firstSyntaxErrorIndex = -1;

  const markSyntaxError = (index: number): void => {
    if (firstSyntaxErrorIndex === -1) {
      firstSyntaxErrorIndex = index;
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!literal && token === "--") {
      literal = true;
      terminatorIndex = i;
      continue;
    }
    if (literal || !token.startsWith("-")) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    const name = eqIdx < 0 ? token : token.slice(0, eqIdx);
    const lowerName = name.toLowerCase();
    const definition = lookupCommandOptionDefinition(
      name,
      definitions,
      globalDefinitions,
    );

    if (!definition) {
      markSyntaxError(i);
      flags.push({
        rawToken: token,
        name,
        lowerName,
        known: false,
        hasInlineValue: eqIdx >= 0,
        value: eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[i + 1],
        tokenIndex: i,
      });
      continue;
    }

    if (seenKnownFlags.has(name) && !definition.repeatable) {
      markSyntaxError(i);
    }
    seenKnownFlags.add(name);

    if (definition.boolean) {
      if (eqIdx >= 0) {
        markSyntaxError(i);
      }
      flags.push({
        rawToken: token,
        name,
        lowerName,
        known: true,
        hasInlineValue: eqIdx >= 0,
        value: eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined,
        tokenIndex: i,
      });
      continue;
    }

    const rejectsLeadingHyphen =
      definition.rejectLeadingHyphen === true ||
      name === "--fields" ||
      name === "--expected-version";

    if (eqIdx >= 0) {
      const inlineValue = token.slice(eqIdx + 1);
      if (rejectsLeadingHyphen && inlineValue.startsWith("-")) {
        markSyntaxError(i);
      }
      flags.push({
        rawToken: token,
        name,
        lowerName,
        known: true,
        hasInlineValue: true,
        value: inlineValue,
        tokenIndex: i,
      });
      continue;
    }

    if (definition.optionalValue) {
      const next = argv[i + 1];
      const treatAsBare =
        next === undefined ||
        next.startsWith("-") ||
        (definition.optionalValueMatches !== undefined &&
          !definition.optionalValueMatches(next) &&
          positionals.length === 0 &&
          !hasRemainingPositionalArg(
            argv,
            i + 2,
            definitions,
            globalDefinitions,
          ));
      if (treatAsBare) {
        if (seenBareFlags.has(name)) {
          markSyntaxError(i);
        }
        seenBareFlags.add(name);
        flags.push({
          rawToken: token,
          name,
          lowerName,
          known: true,
          hasInlineValue: false,
          value: undefined,
          tokenIndex: i,
        });
        continue;
      }
    }

    const next = argv[i + 1];
    const rejectsSeparateLeadingHyphen =
      rejectsLeadingHyphen ||
      definition.rejectLeadingHyphen === "separate-token";
    const rejectsSeparateKnownFlag =
      definition.rejectLeadingHyphen === "separate-known-flag";
    const nextIsKnownFlag =
      next !== undefined &&
      next.startsWith("-") &&
      next !== "-" &&
      (next === "--" ||
        lookupCommandOptionDefinition(
          next.includes("=") ? next.slice(0, next.indexOf("=")) : next,
          definitions,
          globalDefinitions,
        ) !== undefined);
    if (
      (rejectsSeparateLeadingHyphen &&
        (next === undefined || next.startsWith("-"))) ||
      (rejectsSeparateKnownFlag && (next === undefined || nextIsKnownFlag))
    ) {
      markSyntaxError(i);
      flags.push({
        rawToken: token,
        name,
        lowerName,
        known: true,
        hasInlineValue: false,
        value: next === "-" ? next : undefined,
        tokenIndex: i,
      });
      continue;
    }

    if (next === undefined) {
      markSyntaxError(i);
      flags.push({
        rawToken: token,
        name,
        lowerName,
        known: true,
        hasInlineValue: false,
        value: undefined,
        tokenIndex: i,
      });
      continue;
    }

    flags.push({
      rawToken: token,
      name,
      lowerName,
      known: true,
      hasInlineValue: false,
      value: next,
      tokenIndex: i,
    });
    i += 1;
  }

  return {
    terminatorIndex,
    flags,
    positionals,
    firstSyntaxErrorIndex,
  };
}

function findScannedFlags(
  scanned: ScannedCliArgv,
  flagName: string,
): readonly ScannedCliFlag[] {
  return scanned.flags.filter((flag) => flag.name === flagName);
}

function hasActiveBareFlag(scanned: ScannedCliArgv, flagName: string): boolean {
  return scanned.flags.some(
    (flag) =>
      flag.name === flagName &&
      !flag.hasInlineValue &&
      (scanned.firstSyntaxErrorIndex === -1 ||
        flag.tokenIndex < scanned.firstSyntaxErrorIndex),
  );
}

function isDisallowedStdinPath(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed === "-") return true;
  const normalized = path.posix.normalize(trimmed.replaceAll("\\", "/"));
  return DISALLOWED_STDIN_VALUES.has(normalized);
}

function isStdinFileFlagName(lowerName: string): boolean {
  return (
    lowerName === "--file" ||
    lowerName === "-f" ||
    lowerName.endsWith("-file") ||
    lowerName === "--manifest" ||
    lowerName.endsWith("-manifest")
  );
}

function hasStdinFileReference(scanned: ScannedCliArgv): boolean {
  for (const flag of scanned.flags) {
    if (
      isStdinFileFlagName(flag.lowerName) &&
      flag.value !== undefined &&
      isDisallowedStdinPath(flag.value)
    ) {
      return true;
    }
  }
  return false;
}

function findDisallowedReadOnlyLocalFlag(
  argv: readonly string[],
): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    const eqIdx = token.indexOf("=");
    const rawFlag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const lower = rawFlag.toLowerCase();
    if (
      lower === "-o" ||
      lower === "--output" ||
      lower === "--output-file" ||
      lower.endsWith("-output") ||
      lower === "--file" ||
      lower.endsWith("-file") ||
      lower === "--manifest" ||
      lower.endsWith("-manifest") ||
      lower === "--path" ||
      lower === "--input"
    ) {
      return rawFlag;
    }
    if (lower === "--format") {
      const formatVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[i + 1];
      if (formatVal?.trim().toLowerCase() === "blocks") {
        return "--format blocks";
      }
    }
  }
  return undefined;
}

function validateBoundedEventsTail(
  scanned: ScannedCliArgv,
): string | undefined {
  const maxFlags = findScannedFlags(scanned, "--max-events");
  const timeoutFlags = findScannedFlags(scanned, "--timeout");
  if (maxFlags.length > 1) {
    return "events tail --max-events can be given only once under MCP.";
  }
  if (timeoutFlags.length > 1) {
    return "events tail --timeout can be given only once under MCP.";
  }
  const rawMax = maxFlags[0]?.value;
  const rawTimeout = timeoutFlags[0]?.value;
  if (rawMax === undefined || rawTimeout === undefined) {
    return `events tail via MCP requires explicit --max-events (1..${MAX_MCP_EVENTS_TAIL_EVENTS}) and --timeout (1s..30s) to prevent unbounded hangs.`;
  }
  if (!/^\d+$/u.test(rawMax.trim())) {
    return `events tail --max-events must be an integer between 1 and ${MAX_MCP_EVENTS_TAIL_EVENTS}.`;
  }
  const maxEvents = Number(rawMax.trim());
  if (
    !Number.isSafeInteger(maxEvents) ||
    maxEvents < 1 ||
    maxEvents > MAX_MCP_EVENTS_TAIL_EVENTS
  ) {
    return `events tail --max-events must be between 1 and ${MAX_MCP_EVENTS_TAIL_EVENTS} under MCP.`;
  }
  try {
    parseCliDurationMs(rawTimeout, "--timeout", {
      minMs: 1_000,
      maxMs: MAX_MCP_EVENTS_TAIL_TIMEOUT_MS,
      minLabel: "1s",
      maxLabel: "30s",
    });
  } catch {
    return "events tail --timeout must be a valid duration between 1s and 30s under MCP.";
  }
  return undefined;
}

function parseCapturedStdout(
  rawStdout: string,
  streaming: boolean | undefined,
): unknown {
  const trimmed = rawStdout.trim();
  if (!trimmed) return { ok: true };
  if (streaming) {
    const lines = trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const items: unknown[] = [];
    for (const line of lines) {
      try {
        items.push(JSON.parse(line));
      } catch {
        items.push(sanitizeSingleLineText(line, 512));
      }
    }
    return { events: items };
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return { output: sanitizeSingleLineText(trimmed, 4096) };
  }
}

function buildApprovalRequiredPayload(
  rawStdout: string,
  commandName: string,
  rawProjected?: Record<string, unknown>,
): Record<string, unknown> {
  let parsed: Record<string, unknown> = {};
  if (isPlainObject(rawProjected)) {
    parsed = rawProjected;
  } else {
    try {
      const decoded: unknown = JSON.parse(rawStdout.trim());
      if (isPlainObject(decoded)) {
        parsed = decoded;
      }
    } catch {
      parsed = {};
    }
  }

  const rawRequestId =
    typeof parsed.approval_request_id === "string"
      ? parsed.approval_request_id
      : typeof parsed.request_id === "string"
        ? parsed.request_id
        : undefined;
  const validatedRequestId = isValidConfirmationRequestId(rawRequestId)
    ? rawRequestId
    : null;

  const rawAction =
    typeof parsed.action_code === "string"
      ? parsed.action_code
      : typeof parsed.action === "string"
        ? parsed.action
        : commandName.replaceAll(" ", ".");
  const rawSummary =
    typeof parsed.action_summary === "string"
      ? parsed.action_summary
      : typeof parsed.summary === "string"
        ? parsed.summary
        : "Sponsor approval required before executing this action.";

  const response: Record<string, unknown> = {
    status: "approval_required",
    exit_code: EXIT_CODE_PENDING_CONFIRMATION,
    request_id: validatedRequestId,
    action: sanitizeSingleLineText(rawAction, 128),
    summary: sanitizeSingleLineText(rawSummary, 512),
    next_action: "wait_for_approval",
  };

  if (validatedRequestId !== null) {
    response.suggested_tool = {
      name: "invoke_capability",
      arguments: {
        command: "wait approval",
        args: [validatedRequestId, "--timeout", "10m"],
      },
    };
  }

  return response;
}

function parseCapturedError(
  rawStderr: string,
  exitCode: number,
  commandName: string,
): Record<string, unknown> {
  try {
    const decoded: unknown = JSON.parse(rawStderr.trim());
    if (isPlainObject(decoded) && isPlainObject(decoded.error)) {
      const err = decoded.error;
      return {
        code: typeof err.code === "string" ? err.code : "internal_error",
        message:
          typeof err.message === "string"
            ? sanitizeSingleLineText(err.message, 512)
            : "Command execution failed.",
        next_action:
          typeof err.next_action === "string"
            ? err.next_action
            : "inspect_error",
        ...(typeof err.suggested_command === "string"
          ? {
              suggested_command: sanitizeSingleLineText(
                err.suggested_command,
                512,
              ),
            }
          : {}),
        retryable: typeof err.retryable === "boolean" ? err.retryable : false,
        ...(typeof err.command === "string"
          ? { command: err.command }
          : { command: commandName }),
        ...(isPlainObject(err.details) ? { details: err.details } : {}),
        exit_code: exitCode,
      };
    }
  } catch {
    // Fall through to safe sanitized fallback below.
  }
  return {
    code: "internal_error",
    message: rawStderr.trim()
      ? sanitizeSingleLineText(rawStderr, 512)
      : `Command "${commandName}" exited with code ${exitCode}.`,
    next_action: "inspect_error",
    retryable: false,
    command: commandName,
    exit_code: exitCode,
  };
}

async function handleInvokeCapability(
  args: Record<string, unknown>,
  runtime: McpExecutionEnvironment,
): Promise<McpToolCallResult> {
  const startedAtMs = Date.now();
  const transport: McpActionReceiptTransport =
    runtime.transport === "mcp_http" ? "mcp_http" : "mcp_stdio";
  const readOnlyEnforced = runtime.readOnly === true;
  let dryRun = false;
  let resolvedCommand = "unknown";
  let resolvedTier: McpActionReceiptTier = "unknown";

  const makeReceipt = (
    outcome: McpActionReceiptOutcome,
    exitCode: number,
  ): McpActionReceipt => ({
    receipt_version: "v1",
    transport,
    command: resolvedCommand,
    tier: resolvedTier,
    read_only_enforced: readOnlyEnforced,
    dry_run: dryRun,
    outcome,
    exit_code: exitCode,
    duration_ms: Math.max(0, Math.round(Date.now() - startedAtMs)),
    recorded_at: new Date().toISOString(),
  });

  assertAllowedKeys(
    args,
    new Set([
      "command",
      "args",
      "fields",
      "compact",
      "max_tokens",
      "dry_run",
      "expected_version",
    ]),
    "invoke_capability",
  );

  const rawCommand = args.command;
  if (typeof rawCommand !== "string" || !rawCommand.trim()) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "invoke_capability: command must be a non-empty string.",
    );
  }

  const tokens = normalizeCommandPath(rawCommand);
  const def = tokens ? findExactCommand(tokens) : undefined;
  if (!def) {
    return toolErrorWithReceipt(
      {
        code: "usage",
        message: `Unregistered CLI capability "${sanitizeSingleLineText(rawCommand, 128)}". Use discover_capabilities first.`,
        next_action: "fix_arguments",
        retryable: false,
      },
      makeReceipt("failed", 2),
    );
  }

  const commandName = def.command.join(" ");
  const approval = resolveCommandApproval(def);
  const tier = resolveCommandTier(def, approval);
  resolvedCommand = commandName;
  resolvedTier = tier;

  // 1. Recursion guard: block all `mcp *` commands to prevent recursive server spawns or self-loops.
  if (def.command[0] === "mcp") {
    return toolErrorWithReceipt(
      {
        code: "operation_forbidden",
        message: `Command "${commandName}" cannot be invoked recursively through the MCP server.`,
        command: commandName,
        next_action: "check_capabilities",
        retryable: false,
      },
      makeReceipt("denied", 4),
    );
  }

  // 2. Validate and build CLI arguments with option-value and `--` terminator awareness.
  let cliArgs: string[] = [];
  if (args.args !== undefined) {
    if (Array.isArray(args.args)) {
      cliArgs = validateArgvArray(args.args);
    } else if (isPlainObject(args.args)) {
      cliArgs = convertObjectArgsToArgv(def, args.args);
    } else {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "invoke_capability: args must be a plain object or an array of strings.",
      );
    }
  }

  const scannedArgs = scanCommandArgv(cliArgs, def);
  for (const flag of scannedArgs.flags) {
    if (RESERVED_META_FLAGS.has(flag.lowerName)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `Flag "${sanitizeSingleLineText(flag.rawToken, 32)}" is not allowed in invoke_capability; use describe_capability instead.`,
      );
    }
    if (flag.lowerName === "--json" && flag.hasInlineValue) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `Flag "${sanitizeSingleLineText(flag.rawToken, 32)}" does not accept a value.`,
      );
    }
  }

  // Block stdin file reading inside MCP (stdin belongs to MCP transport or is unavailable).
  if (hasStdinFileReference(scannedArgs)) {
    return toolErrorWithReceipt(
      {
        code: "invalid_input",
        message:
          "Reading stdin ('-') through file flags is not supported inside MCP invoke_capability; pass inline content instead.",
        command: commandName,
        next_action: "fix_arguments",
        retryable: false,
      },
      makeReceipt("failed", 2),
    );
  }

  // Collect MCP-managed flags separately so they are always injected strictly
  // before any user `--` terminator or dangling user option.
  const managedFlags: string[] = [];

  // 3. Apply Wave 2 output budget options.
  if (args.fields !== undefined) {
    if (typeof args.fields !== "string" || !args.fields.trim()) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "invoke_capability: fields must be a non-empty string.",
      );
    }
    if (args.fields.length > MAX_FIELDS_LENGTH) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `invoke_capability: fields must be at most ${MAX_FIELDS_LENGTH} characters.`,
      );
    }
    if (args.fields.trim().startsWith("-")) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "invoke_capability: fields must not start with '-'.",
      );
    }
    if (findScannedFlags(scannedArgs, "--fields").length > 0) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        'invoke_capability: duplicate "--fields" flag passed in both args and fields parameter.',
      );
    }
    managedFlags.push(`--fields=${args.fields}`);
  }
  if (args.compact !== undefined) {
    if (typeof args.compact !== "boolean") {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "invoke_capability: compact must be a boolean.",
      );
    }
    const userCompactFlags = findScannedFlags(scannedArgs, "--compact");
    if (userCompactFlags.some((flag) => flag.hasInlineValue)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        'invoke_capability: flag "--compact" does not accept a value.',
      );
    }
    if (!args.compact && userCompactFlags.length > 0) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        'invoke_capability: conflicting arguments: args includes "--compact" while compact is false.',
      );
    }
    if (args.compact && userCompactFlags.length === 0) {
      managedFlags.push("--compact");
    }
  }
  if (args.max_tokens !== undefined) {
    if (
      typeof args.max_tokens !== "number" ||
      !Number.isSafeInteger(args.max_tokens) ||
      args.max_tokens < 64
    ) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "invoke_capability: max_tokens must be an integer >= 64.",
      );
    }
    if (findScannedFlags(scannedArgs, "--max-tokens").length > 0) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        'invoke_capability: duplicate "--max-tokens" flag passed in both args and max_tokens parameter.',
      );
    }
    managedFlags.push(`--max-tokens=${args.max_tokens}`);
  }

  // 4. Apply Wave 3 dry_run and expected_version flags.
  const supportsDryRun = Object.hasOwn(def.options, "--dry-run");
  const userDryRunFlags = findScannedFlags(scannedArgs, "--dry-run");
  if (args.dry_run !== undefined) {
    if (typeof args.dry_run !== "boolean") {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "invoke_capability: dry_run must be a boolean.",
      );
    }
    if (userDryRunFlags.some((flag) => flag.hasInlineValue)) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        'invoke_capability: flag "--dry-run" does not accept a value.',
      );
    }
    if (args.dry_run) {
      if (!supportsDryRun) {
        return toolErrorWithReceipt(
          {
            code: "invalid_input",
            message: `Command "${commandName}" does not support --dry-run.`,
            command: commandName,
            next_action: "fix_arguments",
            retryable: false,
          },
          makeReceipt("failed", 2),
        );
      }
      // Always pass `--dry-run` so duplicate specification in both `args` and
      // top-level `dry_run: true` fails identically to `--dry-run --dry-run`.
      managedFlags.push("--dry-run");
    } else if (userDryRunFlags.length > 0) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        'invoke_capability: conflicting arguments: args includes "--dry-run" while dry_run is false.',
      );
    }
  }
  if (args.expected_version !== undefined) {
    if (
      typeof args.expected_version !== "string" ||
      !EXPECTED_VERSION_PATTERN.test(args.expected_version)
    ) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        "invoke_capability: expected_version must be a valid state version token.",
      );
    }
    if (!Object.hasOwn(def.options, "--expected-version")) {
      return toolErrorWithReceipt(
        {
          code: "invalid_input",
          message: `Command "${commandName}" does not support --expected-version.`,
          command: commandName,
          next_action: "fix_arguments",
          retryable: false,
        },
        makeReceipt("failed", 2),
      );
    }
    if (findScannedFlags(scannedArgs, "--expected-version").length > 0) {
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        'invoke_capability: duplicate "--expected-version" flag passed in both args and expected_version parameter.',
      );
    }
    managedFlags.push(`--expected-version=${args.expected_version}`);
  }

  // 5. Streaming / unbounded hang guard.
  if (def.streaming) {
    if (commandName === "events tail") {
      const boundError = validateBoundedEventsTail(scannedArgs);
      if (boundError) {
        return toolErrorWithReceipt(
          {
            code: "invalid_input",
            message: boundError,
            command: commandName,
            next_action: "fix_arguments",
            retryable: false,
          },
          makeReceipt("failed", 2),
        );
      }
    } else {
      return toolErrorWithReceipt(
        {
          code: "operation_forbidden",
          message: `Streaming command "${commandName}" cannot be invoked through invoke_capability.`,
          command: commandName,
          next_action: "check_capabilities",
          retryable: false,
        },
        makeReceipt("denied", 4),
      );
    }
  }

  // 6. Local `--read-only` fail-closed enforcement (before ANY filesystem I/O or network call).
  if (runtime.readOnly) {
    const commandBlock = classifyMcpReadOnlyCommandBlock(def);
    if (
      commandBlock === "docs_get" ||
      commandBlock === "local_io" ||
      commandBlock === "host_inspection" ||
      commandBlock === "local_bridge"
    ) {
      const message =
        commandBlock === "docs_get"
          ? 'MCP server is running in --read-only mode; "docs get" writes local files/working copies and is blocked. Read documents via the linger://docs/{docId} MCP resource instead.'
          : commandBlock === "host_inspection"
            ? `MCP server is running in --read-only mode; host inspection command "${commandName}" is blocked locally.`
            : commandBlock === "local_bridge"
              ? `MCP server is running in --read-only mode; command "${commandName}" can invoke local browser bridges or post chat cards and is blocked locally.`
              : `MCP server is running in --read-only mode; command "${commandName}" performs local filesystem I/O and is blocked locally.`;
      return toolErrorWithReceipt(
        {
          code: "operation_forbidden",
          message,
          command: commandName,
          next_action: "check_capabilities",
          retryable: false,
        },
        makeReceipt("denied", 4),
      );
    }
    const disallowedLocalFlag = findDisallowedReadOnlyLocalFlag(cliArgs);
    if (disallowedLocalFlag !== undefined) {
      return toolErrorWithReceipt(
        {
          code: "operation_forbidden",
          message: `MCP server is running in --read-only mode; local filesystem flag "${sanitizeSingleLineText(disallowedLocalFlag, 64)}" on "${commandName}" is blocked locally.`,
          command: commandName,
          next_action: "check_capabilities",
          retryable: false,
        },
        makeReceipt("denied", 4),
      );
    }
    const effectiveApproval = resolveCommandApprovalForArgs(def, cliArgs);
    if (
      commandBlock !== undefined ||
      !def.readOnly ||
      tier !== "A" ||
      effectiveApproval !== "allow"
    ) {
      return toolErrorWithReceipt(
        {
          code: "operation_forbidden",
          message: `MCP server is running in --read-only mode; command "${commandName}" (Tier ${tier}) is blocked locally.`,
          command: commandName,
          next_action: "check_capabilities",
          retryable: false,
        },
        makeReceipt("denied", 4),
      );
    }
  }

  if (runtime.signal?.aborted) {
    return toolErrorWithReceipt(
      {
        code: "connection_failed",
        message: `Command "${commandName}" was cancelled before execution.`,
        command: commandName,
        next_action: "retry_later",
        retryable: true,
      },
      makeReceipt("failed", 1),
    );
  }

  // 7. Execute in-process via runCli (NEVER spawns a shell or child process).
  if (!hasActiveBareFlag(scannedArgs, "--json")) {
    managedFlags.push("--json");
  }
  const finalArgv = [...def.command, ...managedFlags, ...cliArgs];

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let lastRawProjected: Record<string, unknown> | undefined;

  const exitCode = await runCli(finalArgv, {
    cwd: runtime.cwd,
    env: runtime.env,
    fetch: runtime.fetch,
    stdout: (chunk) => {
      stdoutChunks.push(chunk);
    },
    stderr: (chunk) => {
      stderrChunks.push(chunk);
    },
    onExecute: (input) => {
      dryRun = supportsDryRun && input.dry_run === true;
    },
    onResult: (projected) => {
      lastRawProjected = projected;
    },
    ...(runtime.timing ? { timing: runtime.timing } : {}),
    ...(runtime.lookupHost ? { lookupHost: runtime.lookupHost } : {}),
    ...(runtime.sleep ? { sleep: runtime.sleep } : {}),
    ...(runtime.signal ? { signal: runtime.signal } : {}),
  });

  const rawStdout = stdoutChunks.join("");
  const rawStderr = stderrChunks.join("");

  if (exitCode === EXIT_CODE_PENDING_CONFIRMATION) {
    return toolSuccessWithReceipt(
      buildApprovalRequiredPayload(rawStdout, commandName, lastRawProjected),
      makeReceipt("approval_required", exitCode),
    );
  }

  if (exitCode === 0) {
    const parsedStdout = parseCapturedStdout(rawStdout, def.streaming);
    const pendingApproval =
      !def.readOnly &&
      (isPendingApprovalStructuredPayload(lastRawProjected) ||
        isPendingApprovalStructuredPayload(parsedStdout));
    return toolSuccessWithReceipt(
      parsedStdout,
      makeReceipt(pendingApproval ? "approval_required" : "succeeded", 0),
    );
  }

  const parsedError = parseCapturedError(rawStderr, exitCode, commandName);
  const errorOutcome: McpActionReceiptOutcome =
    parsedError.code === "forbidden" ||
    parsedError.code === "operation_forbidden"
      ? "denied"
      : "failed";
  return toolErrorWithReceipt(parsedError, makeReceipt(errorOutcome, exitCode));
}

export async function dispatchMcpToolCall(
  name: string,
  rawArguments: unknown,
  runtime: McpExecutionEnvironment,
): Promise<McpToolCallResult> {
  const args = rawArguments === undefined ? {} : rawArguments;
  if (!isPlainObject(args)) {
    throw new McpProtocolError(
      JSONRPC_ERROR.INVALID_PARAMS,
      "tools/call: arguments must be a JSON object.",
    );
  }
  switch (name) {
    case "discover_capabilities":
      return await handleDiscoverCapabilities(args, runtime);
    case "describe_capability":
      return await handleDescribeCapability(args, runtime);
    case "invoke_capability":
      return await handleInvokeCapability(args, runtime);
    default:
      throw new McpProtocolError(
        JSONRPC_ERROR.INVALID_PARAMS,
        `Unknown tool "${sanitizeSingleLineText(name, 64)}". Available tools: discover_capabilities, describe_capability, invoke_capability.`,
      );
  }
}
