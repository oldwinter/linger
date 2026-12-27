import {
  access,
  constants as fsConstants,
  readFile,
  stat,
} from "node:fs/promises";
import path from "node:path";
import type { CommandDefinition, CommandTier } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { loadConfig, type TeamHubConfig } from "./config.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { createTeamHubClient, teamHubData } from "./http-client.js";
import { echo, invalidFlag } from "./input-issues.js";

type PreflightStatus = "ready" | "degraded" | "blocked";
type PreflightCheckCategory =
  | "cli_command"
  | "mcp_tool"
  | "mcp_resource"
  | "shared_cli"
  | "live_policy"
  | "sandbox_passport";
type PreflightCheckStatus = "ok" | "warn" | "fail";

interface PreflightCheck {
  readonly category: PreflightCheckCategory;
  readonly target: string;
  readonly status: PreflightCheckStatus;
  readonly reason?: string;
  readonly next_action?: string;
}

interface ParsedSkillManifestRequirements {
  readonly cliCommands: readonly string[];
  readonly mcpTools: readonly string[];
  readonly sharedCliTools: readonly string[];
  readonly minTier?: CommandTier;
  readonly requiresSandboxEnforced?: boolean;
}

const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_LIST_ITEMS = 64;
const LIVE_PROBE_TIMEOUT_MS = 5_000;
const MAX_CHECK_TARGET_LEN = 220;
const MAX_CHECK_REASON_LEN = 512;
const MAX_MISSING_CAPABILITY_LEN = 256;
const SHARED_CLI_NAME_RE = /^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,63}$/u;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DISALLOWED_STDIN_PATHS = new Set([
  "-",
  "/dev/stdin",
  "/dev/fd/0",
  "/proc/self/fd/0",
  "/proc/thread-self/fd/0",
]);

const MCP_META_TOOL_NAMES = new Set([
  "discover_capabilities",
  "describe_capability",
  "invoke_capability",
]);

const TASK_CONTEXT_BLOCKED_COMMANDS = new Set([
  "agent avatar list",
  "agent package export",
  "briefing audio",
  "briefing context",
  "briefing latest",
  "inbox list",
  "inbox snooze",
  "inbox unsnooze",
  "models byok list",
  "models byok test",
  "wiki export-garden",
  "wiki preview",
  "wiki graph",
  "wiki annotations list",
  "wiki memory list",
  "wiki memory get",
]);

/**
 * Fail-closed allowlist of CLI commands permitted under server external
 * non-Owner taint (`whoami.policy.external_taint === true`). Mirrors
 * `ExternalNonOwnerAllowed: true` in
 * `apps/teamhub/internal/agentauth/action_policy.go` plus pure-offline Tier A
 * CLI commands that require no server authorization.
 */
const EXTERNAL_TAINT_ALLOWED_COMMANDS = new Set([
  "whoami",
  "agent avatar list",
  "agent templates",
  "apps search",
  "apps execute",
  "automation list",
  "channel reply-prepare",
  "computer permissions status",
  "docs comment get",
  "docs comment reply",
  "docs comment replace",
  "docs create",
  "docs update",
  "message card",
  "message emoji",
  "message send",
  "message sequence",
  "routine list",
  "task create",
  "web search",
  "capabilities search",
  "doctor",
  "skills preflight",
]);

/**
 * Commands whose TeamHub server `ActionPolicy` uses `ActionTierLegacy` with
 * `ExternalNonOwnerAllowed: true` while their CLI risk tier is B or C.
 * Under `whoami.policy.external_taint === true`, TeamHub grants
 * `allowed_tiers: ["tier_a", "legacy"]` (blocking Tier B/C actions) while
 * permitting these Legacy actions subject to `read_only_sweep`, actor kind,
 * and Task Context checks.
 */
const LEGACY_SERVER_TIER_EXTERNAL_TAINT_COMMANDS = new Set([
  "apps execute",
  "channel reply-prepare",
  "docs comment reply",
  "docs comment replace",
  "docs create",
  "docs update",
  "message card",
  "message emoji",
  "message send",
  "message sequence",
  "task create",
]);

/**
 * CLI Tier A commands whose TeamHub server `ActionPolicy` or route policy uses
 * `ActionTierLegacy` with `ReadOnlySweepAllowed: false` (see
 * `apps/teamhub/internal/agentauth/action_policy.go` and
 * `apps/teamhub/internal/app/agent_api_route_policy.go`). They require `"legacy"`
 * in `whoami.policy.allowed_tiers` rather than `"tier_a"` alone and are blocked
 * under `read_only_sweep: true` even when `"legacy"` is present.
 */
const LEGACY_NON_SWEEP_CLI_TIER_A_COMMANDS = new Set([
  "task check",
  "browser connect",
  "browser secure-form",
  "computer permissions request",
  "apps auto-reminders list",
  "apps connect",
  "web connect",
  "agent package export",
  "wiki export-garden",
]);

/**
 * CLI Tier A commands whose TeamHub server `ActionPolicy` uses `ActionTierA`
 * with `ReadOnlySweepAllowed: false` (see
 * `apps/teamhub/internal/agentauth/action_policy.go`). They require `"tier_a"`
 * in `whoami.policy.allowed_tiers`, but are blocked under `read_only_sweep: true`.
 */
const TIER_A_NON_SWEEP_COMMANDS = new Set([
  "models byok list",
  "models byok test",
  "briefing asr refresh",
  "briefing tts refresh",
  "briefing context",
  "briefing latest",
  "briefing audio",
]);

const ANOTHERME_ONLY_COMMANDS = new Set([
  "message sequence",
  "pulse goals",
  "personal-profile show",
  "personal-profile build",
  "personal-profile write",
  "account-profile show",
  "account-profile update",
  "inbox list",
  "inbox snooze",
  "inbox unsnooze",
  "models byok list",
  "models byok test",
  "wiki preview",
  "wiki graph",
  "wiki annotations list",
  "wiki annotations add",
  "wiki annotations update",
  "wiki annotations delete",
  "wiki memory list",
  "wiki memory get",
  "alchemy status",
  "alchemy tickets generate",
  "alchemy tickets update",
  "alchemy flashback act",
  "alchemy undercurrents act",
  "briefing context",
  "briefing latest",
  "briefing generate",
  "briefing audio",
  "briefing barge-in",
  "briefing transcribe",
  "briefing dj speak",
]);

const TIER_RANK: Readonly<Record<CommandTier, number>> = {
  A: 1,
  B: 2,
  C: 3,
};

type LivePolicyKey = "tier_a" | "tier_b" | "tier_c" | "legacy";

const TIER_TO_POLICY_KEY: Readonly<Record<CommandTier, LivePolicyKey>> = {
  A: "tier_a",
  B: "tier_b",
  C: "tier_c",
};

const VALID_LIVE_POLICY_KEYS = new Set<string>([
  "tier_a",
  "tier_b",
  "tier_c",
  "legacy",
]);

interface ServerCommandPolicy {
  readonly policyKey: LivePolicyKey;
  readonly readOnlySweepAllowed: boolean;
}

function resolveServerCommandPolicy(
  command: string,
  def: CommandDefinition,
  tier: CommandTier,
): ServerCommandPolicy {
  if (
    LEGACY_SERVER_TIER_EXTERNAL_TAINT_COMMANDS.has(command) ||
    LEGACY_NON_SWEEP_CLI_TIER_A_COMMANDS.has(command) ||
    def.toolName.startsWith("connector_")
  ) {
    return {
      policyKey: "legacy",
      readOnlySweepAllowed: false,
    };
  }
  if (TIER_A_NON_SWEEP_COMMANDS.has(command)) {
    return {
      policyKey: "tier_a",
      readOnlySweepAllowed: false,
    };
  }
  return {
    policyKey: TIER_TO_POLICY_KEY[tier],
    readOnlySweepAllowed: tier === "A",
  };
}

function sanitizeSingleLine(value: unknown, maxLength = 240): string {
  const cleaned = displayText(value ?? "")
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "")
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = [...cleaned];
  if (chars.length <= maxLength) return cleaned;
  return chars.slice(0, Math.max(0, maxLength - 3)).join("") + "...";
}

function parseCsvFlag(raw: string, flag: string): string[] {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw invalidFlag(
      flag,
      "invalid_value",
      "must contain at least one comma-separated entry.",
    );
  }
  if (parts.length > MAX_LIST_ITEMS) {
    throw invalidFlag(
      flag,
      "out_of_range",
      `cannot list more than ${MAX_LIST_ITEMS} entries.`,
    );
  }
  return parts;
}

function validateSharedCliName(raw: string, sourceLabel: string): string {
  const name = raw.trim();
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.startsWith("-") ||
    !SHARED_CLI_NAME_RE.test(name)
  ) {
    throw invalidFlag(
      sourceLabel,
      "invalid_value",
      `shared CLI tool name must be a bare executable name (1-64 chars of [a-zA-Z0-9._-], no paths or traversal); got ${echo(raw)}.`,
    );
  }
  return name;
}

function normalizeCommandString(raw: string): string {
  const parts = raw.trim().split(/\s+/u).filter(Boolean);
  if (parts[0] === "teamhub") {
    parts.shift();
  }
  return parts.join(" ");
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function maxTier(
  current: CommandTier | null,
  candidate: CommandTier,
): CommandTier {
  if (current === null) return candidate;
  return TIER_RANK[candidate] > TIER_RANK[current] ? candidate : current;
}

function formatMissingCapability(prefix: string, target: string): string {
  const maxTargetLen = Math.max(
    1,
    MAX_MISSING_CAPABILITY_LEN - prefix.length - 1,
  );
  return `${prefix}:${sanitizeSingleLine(target, maxTargetLen)}`;
}

function isCallerAbort(
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  error?: unknown,
): boolean {
  if (callerSignal?.aborted) return true;
  if (
    !timeoutSignal.aborted &&
    error instanceof Error &&
    error.name === "AbortError"
  ) {
    return true;
  }
  return false;
}

function hasForbiddenObjectKey(value: unknown, depth = 0): boolean {
  if (depth > 16 || value === null || typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((entry) => hasForbiddenObjectKey(entry, depth + 1));
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (
      hasForbiddenObjectKey((value as Record<string, unknown>)[key], depth + 1)
    ) {
      return true;
    }
  }
  return false;
}

function isDisallowedStdinPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed === "-") return true;
  const normalized = path.posix.normalize(trimmed.replaceAll("\\", "/"));
  return DISALLOWED_STDIN_PATHS.has(normalized);
}

function extractStringArrayField(
  obj: Record<string, unknown>,
  field: string,
): string[] {
  const raw = obj[field];
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_LIST_ITEMS) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      `manifest field "${field}" must be an array of at most ${MAX_LIST_ITEMS} strings.`,
    );
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw invalidFlag(
        "--manifest",
        "invalid_value",
        `manifest field "${field}" entries must be non-empty strings.`,
      );
    }
    out.push(entry.trim());
  }
  return out;
}

function parseMinTier(raw: unknown): CommandTier | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      'manifest field "min_tier" must be "A", "B", or "C".',
    );
  }
  const upper = raw.trim().toUpperCase();
  if (upper === "A" || upper === "B" || upper === "C") {
    return upper;
  }
  throw invalidFlag(
    "--manifest",
    "invalid_value",
    `manifest field "min_tier" must be "A", "B", or "C"; got ${echo(raw)}.`,
  );
}

function extractFrontmatterBlock(markdown: string): string | undefined {
  const normalized = markdown.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) return undefined;
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx < 0) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "SKILL.md manifest frontmatter is missing a closing '---' delimiter.",
    );
  }
  return normalized.slice(4, endIdx);
}

function tryExtractClosedFrontmatter(text: string): string | undefined {
  const normalized = text.replace(/\r\n/gu, "\n");
  if (!normalized.startsWith("---\n")) return undefined;
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx < 0) return undefined;
  return normalized.slice(4, endIdx);
}

async function readSkillManifestRequirements(
  rawPath: string,
  cwd: string,
): Promise<ParsedSkillManifestRequirements> {
  const trimmedPath = rawPath.trim();
  if (!trimmedPath || trimmedPath.includes("\0")) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest path must be a non-empty file path.",
    );
  }
  if (isDisallowedStdinPath(trimmedPath)) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest path cannot read from stdin.",
    );
  }

  const resolvedPath = path.resolve(cwd, trimmedPath);
  let fileStat;
  try {
    fileStat = await stat(resolvedPath);
  } catch {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest file could not be read.",
    );
  }
  if (!fileStat.isFile()) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest path must reference a regular file.",
    );
  }
  if (fileStat.size > MAX_MANIFEST_BYTES) {
    throw invalidFlag(
      "--manifest",
      "out_of_range",
      `manifest file exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes (256 KiB).`,
    );
  }

  let bytes: Buffer;
  try {
    bytes = await readFile(resolvedPath);
  } catch {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest file could not be read.",
    );
  }
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw invalidFlag(
      "--manifest",
      "out_of_range",
      `manifest file exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes (256 KiB).`,
    );
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest file must be valid UTF-8 text.",
    );
  }

  const normalizedText = text.replace(/\r\n/gu, "\n");
  const trimmed = normalizedText.trim();
  const ext = path.extname(resolvedPath).toLowerCase();
  let parsed: unknown;

  if (ext === ".json") {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw invalidFlag(
        "--manifest",
        "invalid_value",
        "manifest JSON syntax is invalid.",
      );
    }
  } else if (ext === ".yaml" || ext === ".yml") {
    if (!trimmed) {
      return { cliCommands: [], mcpTools: [], sharedCliTools: [] };
    }
    const { parse: parseYaml } = await import("yaml");
    try {
      parsed = parseYaml(normalizedText, { maxAliasCount: 32 });
    } catch {
      throw invalidFlag(
        "--manifest",
        "invalid_value",
        "manifest YAML syntax is invalid.",
      );
    }
  } else if (ext === ".md" || ext === ".markdown") {
    const frontmatter = extractFrontmatterBlock(normalizedText);
    if (frontmatter === undefined || !frontmatter.trim()) {
      return { cliCommands: [], mcpTools: [], sharedCliTools: [] };
    }
    const { parse: parseYaml } = await import("yaml");
    try {
      parsed = parseYaml(frontmatter, { maxAliasCount: 32 });
    } catch {
      throw invalidFlag(
        "--manifest",
        "invalid_value",
        "manifest frontmatter YAML syntax is invalid.",
      );
    }
  } else {
    if (!trimmed) {
      return { cliCommands: [], mcpTools: [], sharedCliTools: [] };
    }
    let parsedAsJson = false;
    if (trimmed.startsWith("{")) {
      try {
        parsed = JSON.parse(trimmed);
        parsedAsJson = true;
      } catch {
        // Fall through to YAML parser so flow mappings `{ ... }` still work.
      }
    }
    if (!parsedAsJson) {
      const { parse: parseYaml } = await import("yaml");
      const frontmatter = tryExtractClosedFrontmatter(normalizedText);
      const yamlSource =
        frontmatter !== undefined ? frontmatter : normalizedText;
      try {
        parsed = parseYaml(yamlSource, { maxAliasCount: 32 });
      } catch {
        throw invalidFlag(
          "--manifest",
          "invalid_value",
          "manifest JSON/YAML syntax is invalid.",
        );
      }
    }
  }

  if (parsed === null || parsed === undefined) {
    return { cliCommands: [], mcpTools: [], sharedCliTools: [] };
  }
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest document must be a JSON/YAML object.",
    );
  }
  if (hasForbiddenObjectKey(parsed)) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest contains a forbidden object key.",
    );
  }

  const doc = parsed as Record<string, unknown>;
  let reqObj: Record<string, unknown> = {};
  const candidate =
    doc.ai_native_requirements !== undefined
      ? doc.ai_native_requirements
      : doc.requirements !== undefined
        ? doc.requirements
        : doc;
  if (
    candidate !== null &&
    typeof candidate === "object" &&
    !Array.isArray(candidate)
  ) {
    reqObj = candidate as Record<string, unknown>;
  } else if (candidate !== undefined) {
    throw invalidFlag(
      "--manifest",
      "invalid_value",
      "manifest requirements block must be an object.",
    );
  }

  const cliCommands = extractStringArrayField(reqObj, "cli_commands");
  const mcpTools = extractStringArrayField(reqObj, "mcp_tools");
  const sharedCliTools = extractStringArrayField(
    reqObj,
    "shared_cli_tools",
  ).map((tool) => validateSharedCliName(tool, "--manifest"));
  const minTier = parseMinTier(reqObj.min_tier);
  let requiresSandboxEnforced: boolean | undefined;
  if (reqObj.requires_sandbox_enforced !== undefined) {
    if (typeof reqObj.requires_sandbox_enforced !== "boolean") {
      throw invalidFlag(
        "--manifest",
        "invalid_value",
        'manifest field "requires_sandbox_enforced" must be a boolean.',
      );
    }
    requiresSandboxEnforced = reqObj.requires_sandbox_enforced;
  }

  return {
    cliCommands,
    mcpTools,
    sharedCliTools,
    ...(minTier !== undefined ? { minTier } : {}),
    ...(requiresSandboxEnforced !== undefined
      ? { requiresSandboxEnforced }
      : {}),
  };
}

async function isExecutableOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const pathEnv = env.PATH ?? env.Path ?? "";
  if (!pathEnv) return false;
  const dirs = pathEnv
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
  const extensions =
    process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      try {
        const info = await stat(candidate);
        if (!info.isFile()) continue;
        await access(
          candidate,
          process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
        );
        return true;
      } catch {
        // Keep searching PATH entries; never spawn or leak paths.
      }
    }
  }
  return false;
}

const skillsPreflightInputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    commands: {
      type: "array",
      maxItems: MAX_LIST_ITEMS,
      items: { type: "string", minLength: 1, maxLength: 128 },
    },
    mcp_tools: {
      type: "array",
      maxItems: MAX_LIST_ITEMS,
      items: { type: "string", minLength: 1, maxLength: 256 },
    },
    shared_cli: {
      type: "array",
      maxItems: MAX_LIST_ITEMS,
      items: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        pattern: "^[a-zA-Z0-9._][a-zA-Z0-9._-]{0,63}$",
      },
    },
    manifest: {
      type: "string",
      minLength: 1,
      maxLength: 1024,
    },
    requires_sandbox_enforced: {
      type: "boolean",
    },
    offline: {
      type: "boolean",
    },
  },
} as const;

const skillsPreflightOutputSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "preflight_status",
    "offline",
    "required_max_tier",
    "checks",
    "missing_capabilities",
    "sandbox_passport_enforced",
  ],
  properties: {
    preflight_status: { enum: ["ready", "degraded", "blocked"] },
    offline: { type: "boolean" },
    required_max_tier: {
      anyOf: [{ enum: ["A", "B", "C"] }, { type: "null" }],
    },
    checks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "target", "status"],
        properties: {
          category: {
            enum: [
              "cli_command",
              "mcp_tool",
              "mcp_resource",
              "shared_cli",
              "live_policy",
              "sandbox_passport",
            ],
          },
          target: { type: "string", minLength: 1, maxLength: 256 },
          status: { enum: ["ok", "warn", "fail"] },
          reason: { type: "string", maxLength: 512 },
          next_action: { type: "string", maxLength: 128 },
        },
      },
    },
    missing_capabilities: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 256 },
    },
    sandbox_passport_enforced: {
      anyOf: [{ type: "boolean" }, { type: "null" }],
    },
  },
} as const;

function renderSkillsPreflight(result: Record<string, unknown>): string {
  const status = displayText(result.preflight_status);
  const offline = result.offline === true ? "offline" : "online";
  const maxTierText =
    typeof result.required_max_tier === "string"
      ? `Tier ${result.required_max_tier}`
      : "none";
  const sandbox =
    result.sandbox_passport_enforced === true
      ? "enforced"
      : result.sandbox_passport_enforced === false
        ? "not_enforced"
        : "unknown";
  const checks = Array.isArray(result.checks)
    ? (result.checks as PreflightCheck[])
    : [];
  const missing = Array.isArray(result.missing_capabilities)
    ? (result.missing_capabilities as string[])
    : [];

  const lines = [
    `Skill Preflight: ${status.toUpperCase()} (${offline}, max_tier=${maxTierText}, sandbox=${sandbox})`,
  ];
  for (const check of checks) {
    const reason = check.reason ? ` - ${check.reason}` : "";
    lines.push(
      `  [${check.status.toUpperCase()}] ${check.category}:${check.target}${reason}`,
    );
  }
  if (missing.length > 0) {
    lines.push(`Missing/Blocked: ${missing.join(", ")}`);
  }
  return lines.join("\n");
}

export const skillsCommandDefinitions: readonly CommandDefinition[] = [
  {
    command: ["skills", "preflight"],
    toolName: "skills_preflight",
    description:
      "Verify whether required teamhub CLI commands, MCP tools/resources, shared host CLI binaries, live policy tiers, and SandboxPassport enforcement are ready before executing a Skill.",
    readOnly: true,
    tier: "A",
    offline: true,
    schema: true,
    operationId: false,
    judgeFlags: ["--manifest"],
    discoveryTags: [
      "skills",
      "skill",
      "preflight",
      "readiness",
      "governance",
      "capabilities",
      "sandbox",
      "passport",
      "shared-cli",
      "offline",
    ],
    discoveryAliases: [
      "skill preflight",
      "skills preflight",
      "check skill requirements",
      "skill readiness check",
      "verify skill dependencies",
    ],
    usage: [
      "[--commands <csv>] [--mcp-tools <csv>] [--shared-cli <csv>] [--manifest <path>] [--requires-sandbox-enforced] [--offline] [flags]",
    ],
    arguments: [],
    options: {
      "--commands": {
        description:
          'Comma-separated teamhub command paths (e.g. "pulse goals,room catchup,room delete").',
        rejectLeadingHyphen: true,
      },
      "--mcp-tools": {
        description:
          "Comma-separated MCP tool names or linger:// resource URIs.",
        rejectLeadingHyphen: true,
      },
      "--shared-cli": {
        description:
          "Comma-separated bare local executable names checked read-only via PATH (e.g. git,gh,jq).",
        rejectLeadingHyphen: true,
      },
      "--manifest": {
        description:
          "Optional local Skill JSON, YAML, or SKILL.md frontmatter file declaring requirements (max 256 KiB; blocked in MCP --read-only).",
        rejectLeadingHyphen: true,
      },
      "--requires-sandbox-enforced": {
        description:
          "Require live SandboxPassport enforcement; blocks preflight if degraded, unverified, or offline.",
        boolean: true,
      },
      "--offline": {
        description:
          "Skip live GET /api/agent/v1/whoami/capabilities policy and SandboxPassport probing.",
        boolean: true,
      },
    },
    examples: [
      'teamhub skills preflight --commands "pulse goals,brief today" --offline --json',
      'teamhub skills preflight --commands "room catchup,room delete" --mcp-tools "invoke_capability,linger://brief/today" --shared-cli "git,jq" --json',
      "teamhub skills preflight --manifest ./SKILL.md --requires-sandbox-enforced --json",
    ],
    notes: [
      "Offline-capable Tier A governance check. Shared CLI verification inspects PATH permissions read-only and never spawns target binaries.",
      "Passing --manifest reads a local file (<= 256 KiB) and is marked as a judge/local-IO flag blocked fail-closed under MCP --read-only.",
    ],
    inputSchema: skillsPreflightInputSchema,
    outputSchema: skillsPreflightOutputSchema,
    async normalize(args) {
      assertPositionals(args, 0);
      const rawCommands = option(args, "--commands");
      const rawMcpTools = option(args, "--mcp-tools");
      const rawSharedCli = option(args, "--shared-cli");
      const rawManifest = option(args, "--manifest");
      const requiresSandboxEnforced =
        option(args, "--requires-sandbox-enforced") !== undefined;
      const offline = option(args, "--offline") !== undefined;

      const commands =
        rawCommands !== undefined
          ? parseCsvFlag(rawCommands, "--commands")
          : undefined;
      const mcpTools =
        rawMcpTools !== undefined
          ? parseCsvFlag(rawMcpTools, "--mcp-tools")
          : undefined;
      const sharedCli =
        rawSharedCli !== undefined
          ? parseCsvFlag(rawSharedCli, "--shared-cli").map((item) =>
              validateSharedCliName(item, "--shared-cli"),
            )
          : undefined;

      if (rawManifest !== undefined) {
        if (!rawManifest.trim() || isDisallowedStdinPath(rawManifest)) {
          throw invalidFlag(
            "--manifest",
            "invalid_value",
            "must be a valid local file path (stdin is not supported).",
          );
        }
      }

      return {
        input: {
          ...(commands !== undefined ? { commands } : {}),
          ...(mcpTools !== undefined ? { mcp_tools: mcpTools } : {}),
          ...(sharedCli !== undefined ? { shared_cli: sharedCli } : {}),
          ...(rawManifest !== undefined
            ? { manifest: rawManifest.trim() }
            : {}),
          ...(requiresSandboxEnforced
            ? { requires_sandbox_enforced: true }
            : {}),
          ...(offline ? { offline: true } : {}),
        },
      };
    },
    async offlineExecute(input, context) {
      if (context.signal?.aborted) {
        throw new CliError(
          "connection_failed",
          "Skill preflight was cancelled before completion.",
          { aborted: true, retryable: true },
        );
      }
      const offline = input.offline === true;
      let requiresSandbox = input.requires_sandbox_enforced === true;

      let manifestReq: ParsedSkillManifestRequirements = {
        cliCommands: [],
        mcpTools: [],
        sharedCliTools: [],
      };
      if (typeof input.manifest === "string" && input.manifest.trim()) {
        manifestReq = await readSkillManifestRequirements(
          input.manifest,
          context.cwd,
        );
        if (manifestReq.requiresSandboxEnforced === true) {
          requiresSandbox = true;
        }
      }

      const cliCommandInputs = dedupeStrings([
        ...manifestReq.cliCommands,
        ...(Array.isArray(input.commands) ? (input.commands as string[]) : []),
      ]);
      const mcpToolInputs = dedupeStrings([
        ...manifestReq.mcpTools,
        ...(Array.isArray(input.mcp_tools)
          ? (input.mcp_tools as string[])
          : []),
      ]);
      const sharedCliInputs = dedupeStrings([
        ...manifestReq.sharedCliTools,
        ...(Array.isArray(input.shared_cli)
          ? (input.shared_cli as string[])
          : []),
      ]);

      const [
        { commandDefinitions },
        { resolveCommandApproval, resolveCommandTier },
        { resolveMcpResourceBackingCommand },
      ] = await Promise.all([
        import("./domain-commands.js"),
        import("./command-manifest.js"),
        import("./mcp/resources.js"),
      ]);

      const commandByPath = new Map<string, CommandDefinition>();
      for (const def of commandDefinitions) {
        commandByPath.set(def.command.join(" "), def);
      }

      const checks: PreflightCheck[] = [];
      const missingCapabilities: string[] = [];
      const resolvedPolicyTargets: Array<{
        readonly target: string;
        readonly command: string;
        readonly def: CommandDefinition;
        readonly tier: CommandTier;
        readonly livePolicyKey: LivePolicyKey;
        readonly readOnlySweepAllowed: boolean;
        readonly isResource: boolean;
      }> = [];

      let requiredMaxTier: CommandTier | null = manifestReq.minTier ?? null;
      let requiredLiveTier: CommandTier | null = manifestReq.minTier ?? null;

      // 1. CLI command checks (offline against registered CommandDefinitions).
      for (const rawCmd of cliCommandInputs) {
        const normalized = normalizeCommandString(rawCmd);
        const def = normalized ? commandByPath.get(normalized) : undefined;
        if (!def) {
          const target = sanitizeSingleLine(
            normalized || rawCmd,
            MAX_CHECK_TARGET_LEN,
          );
          checks.push({
            category: "cli_command",
            target,
            status: "fail",
            reason: "Command is not registered in this teamhub CLI build.",
            next_action: "discover_capabilities",
          });
          missingCapabilities.push(formatMissingCapability("cli", target));
          continue;
        }
        const tier = resolveCommandTier(def, resolveCommandApproval(def));
        const serverPolicy = resolveServerCommandPolicy(normalized, def, tier);
        requiredMaxTier = maxTier(requiredMaxTier, tier);
        if (serverPolicy.policyKey !== "legacy") {
          requiredLiveTier = maxTier(requiredLiveTier, tier);
        }
        resolvedPolicyTargets.push({
          target: normalized,
          command: normalized,
          def,
          tier,
          livePolicyKey: serverPolicy.policyKey,
          readOnlySweepAllowed: serverPolicy.readOnlySweepAllowed,
          isResource: false,
        });
        checks.push({
          category: "cli_command",
          target: normalized,
          status: "ok",
          reason: `Registered Tier ${tier} command.`,
        });
      }

      // 2. MCP meta-tool & linger:// resource checks (offline + backing command policy resolution).
      for (const rawTarget of mcpToolInputs) {
        const rawTrimmed = rawTarget.trim();
        const displayTarget =
          sanitizeSingleLine(rawTrimmed, MAX_CHECK_TARGET_LEN) || "unknown";
        if (rawTrimmed.startsWith("linger://")) {
          const backingCommand = resolveMcpResourceBackingCommand(rawTrimmed);
          const backingDef = backingCommand
            ? commandByPath.get(backingCommand)
            : undefined;
          if (backingCommand && backingDef) {
            const tier = resolveCommandTier(
              backingDef,
              resolveCommandApproval(backingDef),
            );
            const serverPolicy = resolveServerCommandPolicy(
              backingCommand,
              backingDef,
              tier,
            );
            requiredMaxTier = maxTier(requiredMaxTier, tier);
            if (serverPolicy.policyKey !== "legacy") {
              requiredLiveTier = maxTier(requiredLiveTier, tier);
            }
            resolvedPolicyTargets.push({
              target: displayTarget,
              command: backingCommand,
              def: backingDef,
              tier,
              livePolicyKey: serverPolicy.policyKey,
              readOnlySweepAllowed: serverPolicy.readOnlySweepAllowed,
              isResource: true,
            });
            checks.push({
              category: "mcp_resource",
              target: displayTarget,
              status: "ok",
              reason: sanitizeSingleLine(
                `Registered read-only linger:// MCP resource (Tier ${tier}, backed by "${backingCommand}").`,
                MAX_CHECK_REASON_LEN,
              ),
            });
          } else {
            checks.push({
              category: "mcp_resource",
              target: displayTarget,
              status: "fail",
              reason: "Unknown or malformed linger:// MCP resource URI.",
              next_action: "check_capabilities",
            });
            missingCapabilities.push(
              formatMissingCapability("mcp_resource", displayTarget),
            );
          }
        } else if (MCP_META_TOOL_NAMES.has(rawTrimmed)) {
          checks.push({
            category: "mcp_tool",
            target: displayTarget,
            status: "ok",
            reason: "Registered MCP progressive-discovery meta-tool.",
          });
        } else {
          checks.push({
            category: "mcp_tool",
            target: displayTarget,
            status: "fail",
            reason:
              "Unknown MCP tool; expected discover_capabilities, describe_capability, or invoke_capability.",
            next_action: "check_capabilities",
          });
          missingCapabilities.push(
            formatMissingCapability("mcp_tool", displayTarget),
          );
        }
      }

      // 3. Shared host CLI binary checks (pure read-only PATH access check; NEVER spawns).
      const env = context.env ?? {};
      for (const binaryName of sharedCliInputs) {
        const found = await isExecutableOnPath(binaryName, env);
        if (found) {
          checks.push({
            category: "shared_cli",
            target: binaryName,
            status: "ok",
            reason: "Executable is available on PATH.",
          });
        } else {
          checks.push({
            category: "shared_cli",
            target: binaryName,
            status: "fail",
            reason: "Executable was not found on PATH.",
            next_action: "install_shared_cli",
          });
          missingCapabilities.push(
            formatMissingCapability("shared_cli", binaryName),
          );
        }
      }

      // 4. Live policy and SandboxPassport verification (unless --offline).
      let sandboxPassportEnforced: boolean | null = null;
      if (offline) {
        if (requiresSandbox) {
          checks.push({
            category: "sandbox_passport",
            target: "sandbox_passport_enforced",
            status: "fail",
            reason:
              "Cannot verify live SandboxPassport enforcement in --offline mode.",
            next_action: "check_capabilities",
          });
          missingCapabilities.push("sandbox_passport_enforced");
        }
      } else {
        if (context.signal?.aborted) {
          throw new CliError(
            "connection_failed",
            "Skill preflight was cancelled before completion.",
            { aborted: true, retryable: true },
          );
        }
        let loadedConfig: TeamHubConfig | undefined;
        try {
          loadedConfig = await loadConfig(env, context.timing);
        } catch {
          loadedConfig = undefined;
        }

        if (!loadedConfig) {
          if (requiresSandbox) {
            checks.push({
              category: "live_policy",
              target: "whoami/capabilities",
              status: "fail",
              reason:
                "TeamHub CLI is not configured; live policy check is required for sandbox verification.",
              next_action: "reauthenticate",
            });
            checks.push({
              category: "sandbox_passport",
              target: "sandbox_passport_enforced",
              status: "fail",
              reason:
                "SandboxPassport enforcement cannot be verified without TeamHub credentials.",
              next_action: "reauthenticate",
            });
            missingCapabilities.push("sandbox_passport_enforced");
          } else {
            checks.push({
              category: "live_policy",
              target: "whoami/capabilities",
              status: "warn",
              reason:
                "TeamHub CLI is not configured; skipped live policy probe.",
              next_action: "reauthenticate",
            });
          }
        } else {
          const timeoutController = new AbortController();
          const timer = setTimeout(
            () => timeoutController.abort(),
            LIVE_PROBE_TIMEOUT_MS,
          );
          const combinedSignal = context.signal
            ? AbortSignal.any([context.signal, timeoutController.signal])
            : timeoutController.signal;
          try {
            const client = createTeamHubClient(loadedConfig, {
              fetch: context.fetch ?? globalThis.fetch,
              timing: context.timing,
              signal: combinedSignal,
            });
            const whoami = await teamHubData(
              client.api.GET("/api/agent/v1/whoami/capabilities"),
            );
            if (context.signal?.aborted) {
              throw new CliError(
                "connection_failed",
                "Skill preflight was cancelled before completion.",
                { aborted: true, retryable: true },
              );
            }

            const livePolicy = whoami.policy as
              | {
                  readonly mode?: unknown;
                  readonly allowed_tiers?: unknown;
                  readonly read_only_sweep?: unknown;
                  readonly external_taint?: unknown;
                }
              | undefined;
            const rawPolicyMode =
              typeof livePolicy?.mode === "string"
                ? livePolicy.mode.trim().toLowerCase()
                : undefined;
            const isLockedMode = rawPolicyMode === "locked";
            const rawAllowedTiers = livePolicy?.allowed_tiers;
            const hasExplicitAllowedTiers = rawAllowedTiers !== undefined;
            const allowedTiers = new Set<string>();
            if (Array.isArray(rawAllowedTiers)) {
              for (const tierEntry of rawAllowedTiers) {
                if (typeof tierEntry !== "string") continue;
                const normalizedTier = tierEntry.trim().toLowerCase();
                if (VALID_LIVE_POLICY_KEYS.has(normalizedTier)) {
                  allowedTiers.add(normalizedTier);
                }
              }
            }
            const readOnlySweep =
              livePolicy?.read_only_sweep === true ||
              rawPolicyMode === "read_only_sweep";
            const externalTaint = livePolicy?.external_taint === true;
            const actorKind = whoami.actor?.kind ?? "general";
            const taskContext = whoami.actor?.task_context === true;
            const emptyOrLockedPolicy =
              isLockedMode ||
              (hasExplicitAllowedTiers && allowedTiers.size === 0);

            let policyBlockedCount = 0;
            for (const entry of resolvedPolicyTargets) {
              const label = entry.isResource
                ? `Resource "${entry.target}" (backed by "${entry.command}")`
                : `Command "${entry.command}"`;
              const policyKey = entry.livePolicyKey;
              const blockedByLockedMode = isLockedMode;
              const blockedByReadOnlySweep =
                readOnlySweep && !entry.readOnlySweepAllowed;
              const blockedByAllowedTiers =
                hasExplicitAllowedTiers && !allowedTiers.has(policyKey);
              if (
                blockedByLockedMode ||
                blockedByReadOnlySweep ||
                blockedByAllowedTiers
              ) {
                policyBlockedCount += 1;
                let reason: string;
                if (blockedByLockedMode) {
                  reason =
                    hasExplicitAllowedTiers && allowedTiers.size === 0
                      ? `Live policy mode "locked" with empty allowed_tiers blocks ${label.toLowerCase()}.`
                      : `Live policy mode "locked" blocks ${label.toLowerCase()}.`;
                } else if (blockedByReadOnlySweep) {
                  reason =
                    entry.tier === "A"
                      ? `Current policy mode read_only_sweep does not allow ${label.toLowerCase()}.`
                      : `Current policy mode read_only_sweep blocks Tier ${entry.tier} ${label.toLowerCase()}.`;
                } else if (hasExplicitAllowedTiers && allowedTiers.size === 0) {
                  reason = `Effective policy allowed_tiers permits no capabilities and blocks ${label.toLowerCase()}.`;
                } else if (policyKey === "legacy") {
                  reason = `Effective policy does not allow legacy action ${label.toLowerCase()}.`;
                } else {
                  reason = `Effective policy does not allow Tier ${entry.tier} ${label.toLowerCase()}.`;
                }
                checks.push({
                  category: "live_policy",
                  target: entry.target,
                  status: "fail",
                  reason: sanitizeSingleLine(reason, MAX_CHECK_REASON_LEN),
                  next_action: "check_capabilities",
                });
                missingCapabilities.push(
                  formatMissingCapability("policy", entry.target),
                );
                continue;
              }
              if (
                externalTaint &&
                !EXTERNAL_TAINT_ALLOWED_COMMANDS.has(entry.command)
              ) {
                policyBlockedCount += 1;
                checks.push({
                  category: "live_policy",
                  target: entry.target,
                  status: "fail",
                  reason: sanitizeSingleLine(
                    `${label} is blocked under external non-Owner taint (external_taint).`,
                    MAX_CHECK_REASON_LEN,
                  ),
                  next_action: "check_capabilities",
                });
                missingCapabilities.push(
                  formatMissingCapability("policy", entry.target),
                );
                continue;
              }
              if (
                ANOTHERME_ONLY_COMMANDS.has(entry.command) &&
                actorKind !== "anotherme"
              ) {
                policyBlockedCount += 1;
                checks.push({
                  category: "live_policy",
                  target: entry.target,
                  status: "fail",
                  reason: sanitizeSingleLine(
                    `${label} requires an AnotherMe identity (current actor is ${actorKind}).`,
                    MAX_CHECK_REASON_LEN,
                  ),
                  next_action: "check_capabilities",
                });
                missingCapabilities.push(
                  formatMissingCapability("policy", entry.target),
                );
                continue;
              }
              if (
                taskContext &&
                (Boolean(entry.def.unavailableInTask) ||
                  TASK_CONTEXT_BLOCKED_COMMANDS.has(entry.command))
              ) {
                policyBlockedCount += 1;
                checks.push({
                  category: "live_policy",
                  target: entry.target,
                  status: "fail",
                  reason: sanitizeSingleLine(
                    `${label} is unavailable inside a Task Context.`,
                    MAX_CHECK_REASON_LEN,
                  ),
                  next_action: "switch_context",
                });
                missingCapabilities.push(
                  formatMissingCapability("policy", entry.target),
                );
              }
            }

            if (
              requiredLiveTier !== null &&
              policyBlockedCount === 0 &&
              (isLockedMode ||
                (readOnlySweep && requiredLiveTier !== "A") ||
                (externalTaint && requiredLiveTier !== "A") ||
                (hasExplicitAllowedTiers &&
                  !allowedTiers.has(TIER_TO_POLICY_KEY[requiredLiveTier])))
            ) {
              policyBlockedCount += 1;
              let reason: string;
              if (isLockedMode) {
                reason =
                  hasExplicitAllowedTiers && allowedTiers.size === 0
                    ? `Live policy mode "locked" with empty allowed_tiers blocks required Tier ${requiredLiveTier}.`
                    : `Live policy mode "locked" blocks required Tier ${requiredLiveTier}.`;
              } else if (readOnlySweep && requiredLiveTier !== "A") {
                reason = `Current policy mode read_only_sweep blocks required Tier ${requiredLiveTier}.`;
              } else if (externalTaint && requiredLiveTier !== "A") {
                reason = `External non-Owner taint (external_taint) blocks required Tier ${requiredLiveTier}.`;
              } else if (hasExplicitAllowedTiers && allowedTiers.size === 0) {
                reason = `Effective policy allowed_tiers permits no capabilities and blocks required Tier ${requiredLiveTier}.`;
              } else {
                reason = `Effective policy does not allow required Tier ${requiredLiveTier}.`;
              }
              checks.push({
                category: "live_policy",
                target: `tier_${requiredLiveTier.toLowerCase()}`,
                status: "fail",
                reason: sanitizeSingleLine(reason, MAX_CHECK_REASON_LEN),
                next_action: "check_capabilities",
              });
              missingCapabilities.push(
                `policy:tier_${requiredLiveTier.toLowerCase()}`,
              );
            }

            if (policyBlockedCount === 0 && emptyOrLockedPolicy) {
              policyBlockedCount += 1;
              checks.push({
                category: "live_policy",
                target: "whoami/capabilities",
                status: "fail",
                reason: sanitizeSingleLine(
                  isLockedMode
                    ? 'Live policy mode "locked" blocks capability execution.'
                    : "Effective policy allowed_tiers permits no capabilities.",
                  MAX_CHECK_REASON_LEN,
                ),
                next_action: "check_capabilities",
              });
              missingCapabilities.push("live_policy");
            }

            if (policyBlockedCount === 0) {
              checks.push({
                category: "live_policy",
                target: "whoami/capabilities",
                status: "ok",
                reason: sanitizeSingleLine(
                  `Live policy mode "${typeof livePolicy?.mode === "string" && livePolicy.mode.trim() ? livePolicy.mode.trim() : "default"}" permits requested capabilities.`,
                  MAX_CHECK_REASON_LEN,
                ),
              });
            }

            const passport = whoami.sandbox_passport ?? null;
            sandboxPassportEnforced =
              passport !== null ? passport.enforced === true : false;
            if (requiresSandbox) {
              if (passport !== null && passport.enforced === true) {
                checks.push({
                  category: "sandbox_passport",
                  target: "sandbox_passport_enforced",
                  status: "ok",
                  reason: sanitizeSingleLine(
                    `SandboxPassport enforced via backend "${passport.backend}".`,
                    MAX_CHECK_REASON_LEN,
                  ),
                });
              } else {
                const detail = passport?.degraded_reason
                  ? `SandboxPassport is degraded (${passport.degraded_reason}).`
                  : "SandboxPassport enforcement is not active for this Agent.";
                checks.push({
                  category: "sandbox_passport",
                  target: "sandbox_passport_enforced",
                  status: "fail",
                  reason: sanitizeSingleLine(detail, MAX_CHECK_REASON_LEN),
                  next_action: "check_capabilities",
                });
                missingCapabilities.push("sandbox_passport_enforced");
              }
            } else if (passport !== null) {
              if (passport.enforced === true) {
                checks.push({
                  category: "sandbox_passport",
                  target: "sandbox_passport_enforced",
                  status: "ok",
                  reason: sanitizeSingleLine(
                    `SandboxPassport enforced via backend "${passport.backend}".`,
                    MAX_CHECK_REASON_LEN,
                  ),
                });
              } else {
                checks.push({
                  category: "sandbox_passport",
                  target: "sandbox_passport_enforced",
                  status: "warn",
                  reason: sanitizeSingleLine(
                    passport.degraded_reason
                      ? `SandboxPassport is degraded (${passport.degraded_reason}).`
                      : "SandboxPassport is present but not enforced.",
                    MAX_CHECK_REASON_LEN,
                  ),
                  next_action: "check_capabilities",
                });
              }
            }
          } catch (error) {
            if (
              isCallerAbort(context.signal, timeoutController.signal, error)
            ) {
              if (error instanceof CliError) {
                throw error;
              }
              throw new CliError(
                "connection_failed",
                "Skill preflight was cancelled before completion.",
                { aborted: true, retryable: true },
              );
            }
            const isAuthError =
              error instanceof CliError &&
              (error.code === "unauthenticated" ||
                error.code === "agent_credential_invalid" ||
                error.code === "forbidden" ||
                error.code === "operation_forbidden");
            const errStatus: PreflightCheckStatus =
              requiresSandbox || isAuthError ? "fail" : "warn";
            const nextAction = isAuthError ? "reauthenticate" : "retry_later";
            checks.push({
              category: "live_policy",
              target: "whoami/capabilities",
              status: errStatus,
              reason: isAuthError
                ? "Live capability probe was rejected by TeamHub authentication/policy."
                : "Could not reach TeamHub /api/agent/v1/whoami/capabilities for live policy verification.",
              next_action: nextAction,
            });
            if (errStatus === "fail") {
              missingCapabilities.push("live_policy");
            }
            if (requiresSandbox) {
              checks.push({
                category: "sandbox_passport",
                target: "sandbox_passport_enforced",
                status: "fail",
                reason:
                  "SandboxPassport enforcement could not be verified because live capability probing failed.",
                next_action: nextAction,
              });
              missingCapabilities.push("sandbox_passport_enforced");
            }
          } finally {
            clearTimeout(timer);
          }
        }
      }

      const hasFail = checks.some((check) => check.status === "fail");
      const hasWarn = checks.some((check) => check.status === "warn");
      const preflightStatus: PreflightStatus = hasFail
        ? "blocked"
        : hasWarn
          ? "degraded"
          : "ready";

      return {
        preflight_status: preflightStatus,
        offline,
        required_max_tier: requiredMaxTier,
        checks,
        missing_capabilities: dedupeStrings(missingCapabilities),
        sandbox_passport_enforced: sandboxPassportEnforced,
      };
    },
    render: renderSkillsPreflight,
  },
];
