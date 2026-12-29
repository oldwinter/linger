import type { RunMcpDiagnosis } from "./provider.js";

const CANONICAL_MCP_FAILURE_DETAILS: Readonly<
  Record<
    | "start_failed"
    | "timeout"
    | "credentials_missing"
    | "policy_blocked"
    | "tools_changed",
    string
  >
> = {
  start_failed: "MCP server failed to start",
  timeout: "MCP server timed out while starting",
  credentials_missing: "MCP server requires credentials",
  policy_blocked: "MCP server is blocked by policy",
  tools_changed: "MCP server tools changed and require approval",
};

const SAFE_MCP_SERVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const SAFE_MCP_DISPLAY_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,63}$/u;
const UNSAFE_MCP_IDENTIFIER_CHARS = /[/\\:=@?&;"'<>|]/u;
const MCP_SECRET_KEYWORD_PATTERN =
  /(?:^|[^A-Za-z0-9])(token|api[_-]?key|apikey|secret|password|passwd|authorization|cookie|bearer|basic|credential)(?:$|[^A-Za-z0-9])/iu;
const MCP_SECRET_PREFIX_PATTERN =
  /\b(?:th_agent_|mcp_ctx_|cli_ctx_|sk-[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{12,})/iu;
const MCP_HIGH_ENTROPY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{24,}$/u;

const MAX_MCP_DIAGNOSIS_SERVERS = 20;
const MAX_MCP_SERVER_ID_LEN = 64;
const MAX_MCP_SAFE_SHORT_ID_LEN = 23;

const DEFAULT_SAFE_MCP_SERVER_ID = "mcp_server";
const DEFAULT_SAFE_MCP_DISPLAY_NAME = "MCP Server";

const hasControlCharacter = (value: string): boolean => {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const looksLikeOpaqueMcpSecret = (token: string): boolean => {
  if (!MCP_HIGH_ENTROPY_TOKEN_PATTERN.test(token)) return false;
  return /[0-9]/u.test(token) && /[A-Za-z]/u.test(token);
};

const hasUnsafeMcpIdentifierContent = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return true;
  if (UNSAFE_MCP_IDENTIFIER_CHARS.test(trimmed) || hasControlCharacter(trimmed))
    return true;
  if (
    MCP_SECRET_KEYWORD_PATTERN.test(trimmed) ||
    MCP_SECRET_PREFIX_PATTERN.test(trimmed)
  ) {
    return true;
  }
  for (const part of trimmed.split(/\s+/u)) {
    if (looksLikeOpaqueMcpSecret(part)) return true;
  }
  return false;
};

const sanitizeMcpServerId = (raw: string): string => {
  const trimmed = raw.trim();
  if (
    hasUnsafeMcpIdentifierContent(trimmed) ||
    !SAFE_MCP_SERVER_ID_PATTERN.test(trimmed)
  ) {
    return DEFAULT_SAFE_MCP_SERVER_ID;
  }
  return trimmed;
};

const sanitizeMcpDisplayName = (raw: string, fallbackId: string): string => {
  const normalized = raw.trim().replace(/\s+/gu, " ");
  if (
    hasUnsafeMcpIdentifierContent(normalized) ||
    !SAFE_MCP_DISPLAY_NAME_PATTERN.test(normalized)
  ) {
    return fallbackId !== DEFAULT_SAFE_MCP_SERVER_ID
      ? fallbackId
      : DEFAULT_SAFE_MCP_DISPLAY_NAME;
  }
  return normalized;
};

const sanitizeMcpSettingsRoute = (
  route: string | undefined,
): string | undefined => {
  if (route === undefined) return undefined;
  const trimmed = route.trim();
  if (trimmed.length === 0) return undefined;
  if (
    trimmed.length > 200 ||
    /[\s\\]/u.test(trimmed) ||
    hasControlCharacter(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("://") ||
    trimmed.startsWith("//")
  ) {
    return "/settings/services#mcp";
  }
  if (
    trimmed.startsWith("/settings/") ||
    trimmed === "/apps" ||
    trimmed.startsWith("/apps/") ||
    trimmed.startsWith("/apps#")
  ) {
    return trimmed;
  }
  return "/settings/services#mcp";
};

const isMcpFailureReason = (
  value: string,
): value is keyof typeof CANONICAL_MCP_FAILURE_DETAILS =>
  Object.hasOwn(CANONICAL_MCP_FAILURE_DETAILS, value);

const isRoundTripSafeMcpServerId = (candidate: string): boolean =>
  candidate.length > 0 &&
  candidate.length <= MAX_MCP_SERVER_ID_LEN &&
  sanitizeMcpServerId(candidate) === candidate;

const truncateAsciiPrefix = (base: string, maxLen: number): string => {
  const limit = Math.max(1, maxLen);
  return base.length > limit ? base.slice(0, limit) : base;
};

export const allocateUniqueMcpServerId = (
  baseId: string,
  usedIds: Set<string>,
): string => {
  if (isRoundTripSafeMcpServerId(baseId) && !usedIds.has(baseId)) {
    usedIds.add(baseId);
    return baseId;
  }
  for (let n = 2; ; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${truncateAsciiPrefix(baseId, MAX_MCP_SERVER_ID_LEN - suffix.length)}${suffix}`;
    if (isRoundTripSafeMcpServerId(candidate)) {
      if (!usedIds.has(candidate)) {
        usedIds.add(candidate);
        return candidate;
      }
      continue;
    }
    const shortPrefixLen = MAX_MCP_SAFE_SHORT_ID_LEN - suffix.length;
    if (shortPrefixLen >= 1) {
      const shortCandidate = `${truncateAsciiPrefix(baseId, shortPrefixLen)}${suffix}`;
      if (isRoundTripSafeMcpServerId(shortCandidate)) {
        if (!usedIds.has(shortCandidate)) {
          usedIds.add(shortCandidate);
          return shortCandidate;
        }
        continue;
      }
    }
    const fallbackCandidate = `${truncateAsciiPrefix(DEFAULT_SAFE_MCP_SERVER_ID, MAX_MCP_SAFE_SHORT_ID_LEN - suffix.length)}${suffix}`;
    if (
      isRoundTripSafeMcpServerId(fallbackCandidate) &&
      !usedIds.has(fallbackCandidate)
    ) {
      usedIds.add(fallbackCandidate);
      return fallbackCandidate;
    }
  }
};

export interface ContractMcpDiagnosis {
  status: "degraded" | "healthy";
  servers?: {
    server_id: string;
    display_name: string;
    reason:
      | "start_failed"
      | "timeout"
      | "credentials_missing"
      | "policy_blocked"
      | "tools_changed";
    detail?: string;
    retryable: boolean;
  }[];
  retryable: boolean;
  settings_route?: string;
  agent_actor_id?: string;
}

export const serializeMcpDiagnosis = (
  diagnosis: RunMcpDiagnosis | undefined,
): ContractMcpDiagnosis | undefined => {
  if (diagnosis === undefined) return undefined;
  if (diagnosis.status !== "degraded" && diagnosis.status !== "healthy") {
    throw new TypeError("Runtime MCP diagnosis status is invalid");
  }
  if (diagnosis.status === "healthy") {
    if (diagnosis.servers && diagnosis.servers.length > 0) {
      throw new TypeError(
        "Healthy Runtime MCP diagnosis must not list failing servers",
      );
    }
    return {
      status: "healthy",
      retryable: false,
      ...(diagnosis.agentActorId === undefined
        ? {}
        : { agent_actor_id: diagnosis.agentActorId }),
    };
  }
  if (
    !Array.isArray(diagnosis.servers) ||
    diagnosis.servers.length === 0 ||
    diagnosis.servers.length > MAX_MCP_DIAGNOSIS_SERVERS
  ) {
    throw new TypeError(
      "Degraded Runtime MCP diagnosis must list between 1 and 20 servers",
    );
  }
  const usedIds = new Set<string>();
  const servers = diagnosis.servers.map((server) => {
    const reason = server.reason;
    if (
      !isMcpFailureReason(reason) ||
      server.serverId.trim().length === 0 ||
      server.displayName.trim().length === 0
    ) {
      throw new TypeError("Runtime MCP server diagnosis entry is invalid");
    }
    const baseId = sanitizeMcpServerId(server.serverId);
    const serverId = allocateUniqueMcpServerId(baseId, usedIds);
    const displayName = sanitizeMcpDisplayName(server.displayName, baseId);
    return {
      server_id: serverId,
      display_name: displayName,
      reason,
      detail: CANONICAL_MCP_FAILURE_DETAILS[reason],
      retryable:
        Boolean(server.retryable) &&
        reason !== "policy_blocked" &&
        reason !== "tools_changed",
    };
  });
  const settingsRoute = sanitizeMcpSettingsRoute(diagnosis.settingsRoute);
  return {
    status: "degraded",
    servers,
    retryable:
      Boolean(diagnosis.retryable) &&
      servers.some((server) => server.retryable),
    ...(settingsRoute === undefined ? {} : { settings_route: settingsRoute }),
    ...(diagnosis.agentActorId === undefined
      ? {}
      : { agent_actor_id: diagnosis.agentActorId }),
  };
};
