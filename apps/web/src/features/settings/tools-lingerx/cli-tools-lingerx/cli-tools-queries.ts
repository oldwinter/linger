import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";

type Schemas = components["schemas"];

export type CliToolEntry = Schemas["CliToolEntry"];
export type CliToolAuthState = CliToolEntry["auth_state"];
export type CliToolSandboxReachability = CliToolEntry["sandbox_reachability"];
export type CliToolCategory = CliToolEntry["category"];
export type CliToolInstaller = Schemas["CliToolInstaller"];
export type CliToolInstallerPreference = NonNullable<
  Schemas["CliToolJobRequest"]["installer"]
>;
export type CliToolJobAction = Schemas["CliToolAction"];
export type CliToolJobStatus = Schemas["CliToolJob"]["status"];
export type CliToolInstallBlockedReason = NonNullable<
  CliToolEntry["install_blocked_reason"]
>;
export type CliToolManagedId = Schemas["CliToolJobRequest"]["tool_id"];

export type CliToolsStatusResponse = Schemas["CliToolsStatus"];
export type CliToolsPrerequisites = CliToolsStatusResponse["prerequisites"];
export type CliToolStartJobRequest = Schemas["CliToolJobRequest"];
export type CliToolStartJobResponse = Schemas["CliToolJobStarted"];
export type CliToolJobResponse = Schemas["CliToolJob"];

export const CLI_TOOLS_STATUS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/cli-tools" as const;
export const CLI_TOOLS_JOBS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/cli-tools/jobs" as const;
export const CLI_TOOLS_JOB_DETAIL_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/cli-tools/jobs/{jobId}" as const;
export const CLI_TOOLS_JOB_CANCEL_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/cli-tools/jobs/{jobId}/cancel" as const;

export const CLI_TOOL_JOB_POLL_INTERVAL_MS = 1_500;

export const CLI_TOOL_CATEGORY_ORDER: readonly CliToolCategory[] = [
  "code",
  "knowledge",
  "cloud",
  "infra",
];

/** Exact 18 curated MVP tool IDs (companion `all-cli` is tracked separately). */
export const CURATED_CLI_TOOL_IDS = [
  "gh",
  "linear",
  "glab",
  "obsidian",
  "opencli",
  "rg",
  "fd",
  "yq",
  "uv",
  "just",
  "rclone",
  "vercel",
  "wrangler",
  "railway",
  "netlify",
  "aws",
  "docker",
  "kubectl",
] as const satisfies readonly CliToolManagedId[];

export const CURATED_CLI_TOOL_COUNT = CURATED_CLI_TOOL_IDS.length;

export const FEATURED_CLI_TOOL_IDS = new Set<string>([
  "gh",
  "linear",
  "obsidian",
  "opencli",
  "rg",
  "uv",
  "vercel",
]);

export const COMPANION_ALL_CLI_ID: CliToolManagedId = "all-cli";

const MANAGED_CLI_TOOL_ID_SET = new Set<string>([
  ...CURATED_CLI_TOOL_IDS,
  COMPANION_ALL_CLI_ID,
]);

export function isManagedCliToolId(value: string): value is CliToolManagedId {
  return MANAGED_CLI_TOOL_ID_SET.has(value);
}

/** Nine AI coding harnesses strictly excluded from Shared CLI Tools. */
export const EXCLUDED_AI_HARNESS_IDS = new Set<string>([
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
  "pi",
]);

export const HOMEBREW_INSTALL_COMMAND =
  '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"';
export const NODEJS_DOWNLOAD_URL = "https://nodejs.org";

// Module-level monotonic counter so switching computers or reconnecting always
// produces a unique generation that discards stale responses, job polls, and modals.
let nextCliToolsGeneration = 0;

export function allocateCliToolsGeneration(): number {
  nextCliToolsGeneration += 1;
  return nextCliToolsGeneration;
}

export function localCliToolsQueryKey(
  tenantId: string,
  computerId: string,
  connectionGen?: number,
) {
  return connectionGen === undefined
    ? (["teamhub", tenantId, "local-cli-tools", computerId] as const)
    : ([
        "teamhub",
        tenantId,
        "local-cli-tools",
        computerId,
        connectionGen,
      ] as const);
}

export function fetchLocalCliToolsStatus(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  options?: {
    readonly refresh?: boolean;
    readonly signal?: AbortSignal;
  },
): Promise<CliToolsStatusResponse> {
  return teamHubData(
    api.GET(CLI_TOOLS_STATUS_PATH, {
      params: {
        path: { computerId, tenantId },
        ...(options?.refresh ? { query: { refresh: true } } : {}),
      },
      signal: options?.signal,
    }),
  );
}

export function localCliToolsQueryOptions(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  connectionGen?: number,
) {
  return queryOptions({
    queryFn: ({ signal }) =>
      fetchLocalCliToolsStatus(api, tenantId, computerId, { signal }),
    queryKey: localCliToolsQueryKey(tenantId, computerId, connectionGen),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 10_000,
  });
}

export function startLocalCliToolJob(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  body: CliToolStartJobRequest,
): Promise<CliToolStartJobResponse> {
  return teamHubData(
    api.POST(CLI_TOOLS_JOBS_PATH, {
      body,
      params: { path: { computerId, tenantId } },
    }),
  );
}

export function fetchLocalCliToolJob(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  jobId: string,
  options?: {
    readonly cursor?: number;
    readonly signal?: AbortSignal;
  },
): Promise<CliToolJobResponse> {
  return teamHubData(
    api.GET(CLI_TOOLS_JOB_DETAIL_PATH, {
      params: {
        path: { computerId, jobId, tenantId },
        ...(options?.cursor !== undefined
          ? { query: { cursor: options.cursor } }
          : {}),
      },
      signal: options?.signal,
    }),
  );
}

export function cancelLocalCliToolJob(
  api: TeamHubApi,
  tenantId: string,
  computerId: string,
  jobId: string,
): Promise<CliToolJobResponse> {
  return teamHubData(
    api.POST(CLI_TOOLS_JOB_CANCEL_PATH, {
      params: { path: { computerId, jobId, tenantId } },
    }),
  );
}

export function isTerminalCliToolJobStatus(status: CliToolJobStatus): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "cancelled"
  );
}

export function extractCliToolsErrorCode(error: unknown): string {
  if (error instanceof TeamHubError && typeof error.code === "string") {
    return error.code.toUpperCase();
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code.toUpperCase();
  }
  return "";
}

export function extractCliToolsErrorStatus(error: unknown): number | null {
  if (error instanceof TeamHubError) return error.status;
  if (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
  ) {
    return (error as { status: number }).status;
  }
  return null;
}

export type CliToolsHttpErrorKind =
  | "invalid_request"
  | "airgap_blocked"
  | "forbidden"
  | "job_not_found"
  | "unsupported_daemon"
  | "job_conflict"
  | "package_manager_missing"
  | "unsupported_platform"
  | "daemon_request_failed"
  | "computer_offline"
  | "timeout"
  | "unknown";

export function isCliToolsUnsupportedError(error: unknown): boolean {
  const code = extractCliToolsErrorCode(error);
  if (
    code === "CLI_TOOLS_UNSUPPORTED_DAEMON" ||
    code === "LOCAL_AI_CONTROL_UNSUPPORTED" ||
    code === "CAPABILITY_UNAVAILABLE" ||
    code === "NOT_IMPLEMENTED"
  ) {
    return true;
  }
  const status = extractCliToolsErrorStatus(error);
  if (status === 501) return true;
  if (
    status === 404 &&
    code !== "LOCAL_COMPUTER_NOT_FOUND" &&
    code !== "CLI_TOOL_JOB_NOT_FOUND"
  ) {
    return true;
  }
  return false;
}

export function isCliToolsOfflineError(error: unknown): boolean {
  if (error instanceof TeamHubTransportError) return true;
  const code = extractCliToolsErrorCode(error);
  if (code === "LOCAL_COMPUTER_OFFLINE" || code === "COMPUTER_OFFLINE") {
    return true;
  }
  return extractCliToolsErrorStatus(error) === 503 && code === "";
}

export function isCliToolsAirgapError(error: unknown): boolean {
  return extractCliToolsErrorCode(error) === "AIRGAP_BLOCKED";
}

export function classifyCliToolsHttpError(
  error: unknown,
): CliToolsHttpErrorKind {
  const code = extractCliToolsErrorCode(error);
  const status = extractCliToolsErrorStatus(error);

  if (code === "AIRGAP_BLOCKED") return "airgap_blocked";
  if (code === "CLI_TOOL_JOB_NOT_FOUND") return "job_not_found";
  if (isCliToolsUnsupportedError(error)) return "unsupported_daemon";
  if (code === "CLI_TOOL_JOB_CONFLICT") return "job_conflict";
  if (code === "PACKAGE_MANAGER_MISSING") return "package_manager_missing";
  if (code === "UNSUPPORTED_PLATFORM") return "unsupported_platform";
  if (code === "DAEMON_REQUEST_FAILED") return "daemon_request_failed";
  if (code === "LOCAL_AI_CONTROL_TIMEOUT" || status === 504) return "timeout";
  if (isCliToolsOfflineError(error)) return "computer_offline";
  if (code === "FORBIDDEN" || status === 403) return "forbidden";
  if (code === "INVALID_REQUEST" || status === 400) return "invalid_request";
  if (status === 502) return "daemon_request_failed";
  return "unknown";
}

export function isToolReadyForAgents(tool: CliToolEntry): boolean {
  return (
    tool.installed &&
    tool.sandbox_reachability === "ready_for_agents" &&
    (tool.auth_state === "logged_in" || tool.auth_state === "not_applicable")
  );
}

export function isToolNeedsAttention(tool: CliToolEntry): boolean {
  if (!tool.installed) return false;
  if (
    tool.sandbox_reachability === "host_only_keychain" ||
    tool.sandbox_reachability === "host_only_sandbox_denied"
  ) {
    return true;
  }
  return tool.auth_state === "logged_out" || tool.auth_state === "unknown";
}

/**
 * Splits a raw `CliToolsStatus` payload into the curated 18-tool list (strictly
 * excluding all 9 AI coding harnesses and companion `all-cli`) plus the
 * companion `all-cli` entry and enhanced flag from `prerequisites.all_cli`.
 */
export function partitionCliToolsSnapshot(
  snapshot: CliToolsStatusResponse | undefined,
): {
  readonly curatedTools: readonly CliToolEntry[];
  readonly companionTool: CliToolEntry | undefined;
  readonly allCliEnhanced: boolean;
} {
  if (!snapshot) {
    return {
      curatedTools: [],
      companionTool: undefined,
      allCliEnhanced: false,
    };
  }
  const rawTools = Array.isArray(snapshot.tools) ? snapshot.tools : [];
  const curatedTools: CliToolEntry[] = [];
  let companionTool: CliToolEntry | undefined;

  for (const entry of rawTools) {
    if (!entry || typeof entry.id !== "string") continue;
    const normalizedId = entry.id.trim().toLowerCase();
    if (EXCLUDED_AI_HARNESS_IDS.has(normalizedId)) continue;
    if (normalizedId === COMPANION_ALL_CLI_ID) {
      companionTool = entry;
      continue;
    }
    curatedTools.push(entry);
  }

  const allCliEnhanced = Boolean(snapshot.prerequisites?.all_cli?.active);

  return {
    curatedTools,
    companionTool,
    allCliEnhanced,
  };
}

// Strict safe-token pattern for backend-returned allowlisted CLI sign-in commands:
// rejects all ASCII control chars (0x00-0x1f, 0x7f) and shell metacharacters.
const SAFE_ALLOWLISTED_LOGIN_CMD_RE = /^[A-Za-z0-9][A-Za-z0-9._/@:+=,\- ]*$/u;

/**
 * Returns ONLY a backend-provided allowlisted sign-in command (never constructs
 * or concatenates shell commands on the client). Rejects control characters and
 * shell metacharacters as defense in depth before forwarding to terminal launch.
 */
export function resolveAllowlistedLoginCommand(
  tool: CliToolEntry,
  options?: { readonly preferSandbox?: boolean },
): string | null {
  const candidates = options?.preferSandbox
    ? [tool.sandbox_login_command, tool.login_command]
    : [tool.login_command, tool.sandbox_login_command];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (!SAFE_ALLOWLISTED_LOGIN_CMD_RE.test(trimmed)) continue;
    return trimmed;
  }
  return null;
}

const BARE_CONTEXT_KEYS = new Set([
  "host",
  "account",
  "user",
  "username",
  "profile",
  "context",
  "cluster",
  "workspace",
  "organization",
  "org",
  "team",
  "namespace",
  "region",
  "project",
]);

const PREFERRED_CONTEXT_KEY_ORDER = [
  "host",
  "organization",
  "org",
  "workspace",
  "team",
  "account",
  "username",
  "user",
  "profile",
  "cluster",
  "context",
  "namespace",
  "region",
  "project",
] as const;

export function formatCliToolContextSummary(
  context: Readonly<Record<string, string>> | undefined,
): string | null {
  if (!context) return null;
  const parts: string[] = [];
  const seen = new Set<string>();

  for (const key of PREFERRED_CONTEXT_KEY_ORDER) {
    const rawValue = context[key];
    const value = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!value) continue;
    seen.add(key);
    parts.push(value);
  }

  for (const [key, rawValue] of Object.entries(context)) {
    if (seen.has(key)) continue;
    const value = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!value) continue;
    parts.push(BARE_CONTEXT_KEYS.has(key) ? value : `${key}: ${value}`);
  }

  if (parts.length === 0) return null;
  return parts.join(" \u00b7 ");
}
