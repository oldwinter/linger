import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { EnterpriseSecurityPolicy } from "@/features/enterprise/enterprise-discovery";

type AgentMcpServer = components["schemas"]["AgentMcpServer"];

export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
export const MCP_MAX_URL_BYTES = 2048;
export const MCP_MAX_ARGS_COUNT = 32;

const RESERVED_MCP_NAMES: ReadonlySet<string> = new Set([
  "computer",
  "browser",
  "linger_teamhub_collaboration",
  "__proto__",
  "constructor",
  "prototype",
]);

const SENSITIVE_QUERY_KEYS: ReadonlySet<string> = new Set([
  "token",
  "access_token",
  "access_key",
  "api_token",
  "auth",
  "auth_token",
  "authorization",
  "bearer",
  "key",
  "api_key",
  "apikey",
  "x_api_key",
  "secret",
  "client_secret",
  "private_key",
  "session_token",
  "password",
  "passwd",
  "pwd",
  "pat",
]);

const SENSITIVE_ARG_PATTERN =
  /(?:^--?(?:api[-_]?key|token|access[-_]?token|auth(?:[-_]?token)?|bearer|secret|password|passwd|pwd)(?:=|$)|(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|AUTH_TOKEN)=)/iu;

export type McpNameValidationError = "required" | "invalid_format" | "reserved";

export function validateMcpServerName(raw: string):
  | { readonly ok: true; readonly value: string }
  | {
      readonly ok: false;
      readonly reason: McpNameValidationError;
    } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "required" };
  }
  if (!MCP_SERVER_NAME_PATTERN.test(trimmed)) {
    return { ok: false, reason: "invalid_format" };
  }
  if (RESERVED_MCP_NAMES.has(trimmed.toLowerCase())) {
    return { ok: false, reason: "reserved" };
  }
  return { ok: true, value: trimmed };
}

export type McpUrlValidationError =
  | "required"
  | "invalid_syntax"
  | "https_required"
  | "userinfo_or_fragment"
  | "secret_in_query";

function containsControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateMcpServerUrl(raw: string):
  | {
      readonly ok: true;
      readonly value: string;
      readonly hasQueryParams: boolean;
    }
  | { readonly ok: false; readonly reason: McpUrlValidationError } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "required" };
  }
  if (
    trimmed.length > MCP_MAX_URL_BYTES ||
    containsControlOrWhitespace(trimmed)
  ) {
    return { ok: false, reason: "invalid_syntax" };
  }
  const sepIndex = trimmed.indexOf("://");
  if (sepIndex > 0) {
    const afterScheme = trimmed.slice(sepIndex + 3);
    const authorityEnd = afterScheme.search(/[/?#]/u);
    const authority =
      authorityEnd >= 0 ? afterScheme.slice(0, authorityEnd) : afterScheme;
    if (authority.includes("\\") || authority.endsWith(":")) {
      return { ok: false, reason: "invalid_syntax" };
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "invalid_syntax" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "https_required" };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return { ok: false, reason: "userinfo_or_fragment" };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: "invalid_syntax" };
  }
  for (const key of parsed.searchParams.keys()) {
    const normalizedKey = key.trim().toLowerCase().replace(/-/gu, "_");
    if (SENSITIVE_QUERY_KEYS.has(normalizedKey)) {
      return { ok: false, reason: "secret_in_query" };
    }
  }
  return {
    ok: true,
    value: trimmed,
    hasQueryParams: parsed.search.length > 0,
  };
}

export function urlHasQueryParams(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    return new URL(trimmed).search.length > 0;
  } catch {
    return trimmed.includes("?");
  }
}

export function hasSuspiciousSecretArgs(args: readonly string[]): boolean {
  return args.some((arg) => SENSITIVE_ARG_PATTERN.test(arg.trim()));
}

/**
 * Extracts an exact endpoint key (`origin + pathname`, without userinfo, query
 * string, or hash fragment) so editing a URL to a different host OR any
 * different path on the same gateway — including trailing-slash differences
 * like `/a/mcp` vs `/a/mcp/` preserved by servers and relays — clears
 * previously entered credentials.
 */
export function extractNormalizedMcpEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === "null") return "";
    return `${parsed.origin.toLowerCase()}${parsed.pathname}`;
  } catch {
    return "";
  }
}

/**
 * Normalizes an MCP endpoint for cross-source deduplication (e.g. comparing
 * LingerX MCP servers with DeepSeek extension-provided MCP servers): strips
 * userinfo, query string, hash fragment, default ports (handled by URL), and
 * any trailing slashes on the pathname so `https://host/mcp` and
 * `https://host/mcp/` (or `https://host` and `https://host/`) match reliably.
 */
export function normalizeMcpEndpointForDeduplication(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const extracted = extractNormalizedMcpEndpoint(trimmed);
  if (extracted) {
    return extracted.replace(/\/+$/, "");
  }
  return trimmed.replace(/\/+$/, "").toLowerCase();
}

export interface SafeMcpEndpointDisplay {
  /** Safe display string (sanitized URL origin+pathname, or executable command name only). */
  readonly primary: string;
  /** Number of configured Stdio CLI arguments (never renders raw arg values). */
  readonly argCount: number;
  /** True when query parameters, hash fragments, or userinfo were redacted from a URL. */
  readonly redactedQuery: boolean;
}

/**
 * Redacts an MCP server endpoint before rendering it in the DOM.
 * - HTTP/SSE/custom URLs: strips userinfo, query string, and hash fragment.
 * - Stdio: displays ONLY the executable command name and argument count; raw
 *   CLI argument strings are never rendered into DOM text.
 */
export function formatSafeMcpEndpoint(
  server: Pick<AgentMcpServer, "transport" | "url" | "command" | "args">,
): SafeMcpEndpointDisplay {
  if (server.transport === "stdio") {
    const command = (server.command ?? "").trim();
    const argCount = Array.isArray(server.args)
      ? server.args.filter(
          (part) => typeof part === "string" && part.length > 0,
        ).length
      : 0;
    return { primary: command, argCount, redactedQuery: false };
  }

  const rawUrl = (server.url ?? "").trim();
  if (!rawUrl) {
    return { primary: "", argCount: 0, redactedQuery: false };
  }

  try {
    const parsed = new URL(rawUrl);
    const hadSensitivePart = Boolean(
      parsed.username || parsed.password || parsed.search || parsed.hash,
    );
    const base =
      parsed.origin !== "null"
        ? `${parsed.origin}${parsed.pathname}`
        : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    return { primary: base, argCount: 0, redactedQuery: hadSensitivePart };
  } catch {
    const stripped = rawUrl
      .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@\s]+@/u, "$1")
      .replace(/[?#].*$/u, "");
    return {
      primary: stripped,
      argCount: 0,
      redactedQuery: stripped !== rawUrl,
    };
  }
}

export type EffectiveMcpPolicyMode =
  | "unrestricted"
  | "allowlist_only"
  | "disabled";

export interface EffectiveMcpPolicy {
  readonly mode: EffectiveMcpPolicyMode;
  readonly allowedServers: readonly string[];
}

function normalizeServerId(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Computes the effective Enterprise MCP policy matching TeamHub's backend
 * `policy_service.go` + `adjudicator.go` precedence:
 * 1. Explicit `custom_rules.mcp_policy_mode` when set
 * 2. `allow_external_mcp === false && allowed_mcp_servers.length === 0` -> `disabled`
 * 3. `allowed_mcp_servers.length > 0` -> `allowlist_only` (even when `allow_external_mcp === false`)
 * 4. Otherwise -> `unrestricted`
 */
export function resolveEffectiveEnterpriseMcpPolicy(
  policy: EnterpriseSecurityPolicy | null | undefined,
): EffectiveMcpPolicy {
  if (!policy) {
    return { mode: "unrestricted", allowedServers: [] };
  }
  const allowedServers = Array.isArray(policy.allowed_mcp_servers)
    ? policy.allowed_mcp_servers.filter(
        (item): item is string =>
          typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const rawCustomRules =
    policy.custom_rules && typeof policy.custom_rules === "object"
      ? (policy.custom_rules as Record<string, unknown>)
      : null;
  const rawMode =
    typeof rawCustomRules?.mcp_policy_mode === "string"
      ? rawCustomRules.mcp_policy_mode.trim()
      : "";

  if (
    rawMode === "disabled" ||
    rawMode === "allowlist_only" ||
    rawMode === "unrestricted"
  ) {
    return { mode: rawMode, allowedServers };
  }
  if (policy.allow_external_mcp === false && allowedServers.length === 0) {
    return { mode: "disabled", allowedServers: [] };
  }
  if (allowedServers.length > 0) {
    return { mode: "allowlist_only", allowedServers };
  }
  return { mode: "unrestricted", allowedServers: [] };
}

export function isMcpServerNameAllowedByPolicy(
  effective: EffectiveMcpPolicy,
  serverName: string,
): boolean {
  const norm = normalizeServerId(serverName);
  if (!norm) return false;
  switch (effective.mode) {
    case "disabled":
      return false;
    case "unrestricted":
      return true;
    case "allowlist_only":
      return effective.allowedServers.some(
        (allowed) => normalizeServerId(allowed) === norm,
      );
  }
}
