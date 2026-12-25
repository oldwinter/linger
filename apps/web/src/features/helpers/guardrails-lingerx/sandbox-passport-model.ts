import type { Translate } from "@/i18n/language";

import { guardrailsLingerxMessages as m } from "./guardrails-lingerx.messages";

export type SandboxPassportBackend =
  | "seatbelt"
  | "landlock"
  | "bubblewrap"
  | "windows-dacl-job"
  | "none";

export type SandboxPassportNetworkMode =
  | "airgap_blocked"
  | "loopback_only"
  | "outbound_allowed";

export type SandboxPassportDegradedReason =
  | "helper_missing"
  | "nested_sandbox"
  | "sandbox_unavailable"
  | "unsupported_kernel"
  | "unsupported_os";

/**
 * Validated, path-free OS kernel Sandbox Passport summary projected from
 * `LocalComputer.runtimes[].health.sandbox_passport`.
 */
export interface SandboxPassportSummary {
  readonly backend: SandboxPassportBackend;
  readonly enforced: boolean;
  readonly readOnlySweep: boolean;
  readonly networkMode: SandboxPassportNetworkMode;
  readonly writableScopeLabels: readonly string[];
  readonly deniedCategories: readonly string[];
  readonly gitGatewayRepos: readonly string[];
  readonly degradedReason?: SandboxPassportDegradedReason;
}

export interface AgentPlacementHint {
  readonly computer_id?: string | null;
  readonly runtime_type?: string | null;
}

const VALID_BACKENDS = new Set<string>([
  "seatbelt",
  "landlock",
  "bubblewrap",
  "windows-dacl-job",
  "none",
]);

const VALID_NETWORK_MODES = new Set<string>([
  "airgap_blocked",
  "loopback_only",
  "outbound_allowed",
]);

const VALID_DEGRADED_REASONS = new Set<string>([
  "helper_missing",
  "nested_sandbox",
  "sandbox_unavailable",
  "unsupported_kernel",
  "unsupported_os",
]);

const SAFE_SYMBOL_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_WRITABLE_SCOPE_LABELS = 16;
const MAX_DENIED_CATEGORIES = 32;
const MAX_GIT_GATEWAY_REPOS = 32;

const CREDENTIAL_DENIED_CATEGORIES = new Set<string>([
  "cloud_credentials",
  "container_credentials",
  "credentials",
  "env_secrets",
  "gateway_secrets",
  "git_credentials",
  "gpg_keys",
  "host_keychain",
  "keychain",
  "keychains",
  "netrc",
  "secrets",
  "ssh",
  "ssh_keys",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Accepts strictly lowercase symbolic labels (`^[a-z][a-z0-9_-]{0,47}$`).
 * Rejects host paths (`/Users/...`, `C:\...`), `~`, URLs, and whitespace so
 * filesystem paths can never reach the rendered DOM.
 */
export function isSafePassportSymbol(value: string): boolean {
  return SAFE_SYMBOL_RE.test(value);
}

/**
 * Accepts strictly `owner/repo` identifiers with safe ASCII segments, matching
 * TeamHub's server-side allowlist while rejecting wildcards, URLs, and `..`.
 */
export function isSafePassportRepo(value: string): boolean {
  if (value.length < 3 || value.length > 128) return false;
  const slashIndex = value.indexOf("/");
  if (slashIndex <= 0 || slashIndex !== value.lastIndexOf("/")) return false;
  const owner = value.slice(0, slashIndex);
  const name = value.slice(slashIndex + 1);
  if (
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    !SAFE_REPO_SEGMENT_RE.test(owner) ||
    !SAFE_REPO_SEGMENT_RE.test(name)
  ) {
    return false;
  }
  return true;
}

function filterUniqueStrings(
  raw: unknown,
  predicate: (value: string) => boolean,
  limit: number,
): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed) || !predicate(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Parses and defensively sanitizes a raw `LocalSandboxPassport` payload.
 * Guarantees fail-closed semantics:
 * - Unknown `backend` or `network_mode` returns `null`.
 * - `backend === "none"` ALWAYS locks `enforced` to `false` (no fake green).
 * - Any host paths or unsafe strings in label arrays are dropped.
 */
export function parseSandboxPassport(
  raw: unknown,
): SandboxPassportSummary | null {
  if (!isRecord(raw)) return null;
  const backendRaw = typeof raw.backend === "string" ? raw.backend.trim() : "";
  if (!VALID_BACKENDS.has(backendRaw)) return null;
  const backend = backendRaw as SandboxPassportBackend;

  const networkModeRaw =
    typeof raw.network_mode === "string" ? raw.network_mode.trim() : "";
  if (!VALID_NETWORK_MODES.has(networkModeRaw)) return null;
  const networkMode = networkModeRaw as SandboxPassportNetworkMode;

  const enforced = raw.enforced === true && backend !== "none";
  const readOnlySweep = raw.read_only_sweep === true;
  const writableScopeLabels = filterUniqueStrings(
    raw.writable_scope_labels,
    isSafePassportSymbol,
    MAX_WRITABLE_SCOPE_LABELS,
  );
  const deniedCategories = filterUniqueStrings(
    raw.denied_categories,
    isSafePassportSymbol,
    MAX_DENIED_CATEGORIES,
  );
  const gitGatewayRepos = filterUniqueStrings(
    raw.git_gateway_repos,
    isSafePassportRepo,
    MAX_GIT_GATEWAY_REPOS,
  );

  let degradedReason: SandboxPassportDegradedReason | undefined;
  if (!enforced && typeof raw.degraded_reason === "string") {
    const trimmedReason = raw.degraded_reason.trim();
    if (VALID_DEGRADED_REASONS.has(trimmedReason)) {
      degradedReason = trimmedReason as SandboxPassportDegradedReason;
    }
  }

  return {
    backend,
    ...(degradedReason ? { degradedReason } : {}),
    deniedCategories,
    enforced,
    gitGatewayRepos,
    networkMode,
    readOnlySweep,
    writableScopeLabels,
  };
}

function readPassportFromRuntime(
  runtime: unknown,
): SandboxPassportSummary | null {
  if (!isRecord(runtime)) return null;
  const health = runtime.health;
  if (!isRecord(health)) return null;
  return parseSandboxPassport(health.sandbox_passport);
}

function extractPassportFromComputer(
  computer: Record<string, unknown>,
  preferredRuntimeType?: string,
): SandboxPassportSummary | null {
  const runtimes = Array.isArray(computer.runtimes) ? computer.runtimes : [];
  if (preferredRuntimeType) {
    for (const rt of runtimes) {
      if (isRecord(rt) && rt.type === preferredRuntimeType) {
        const matched = readPassportFromRuntime(rt);
        if (matched) return matched;
      }
    }
  }
  for (const rt of runtimes) {
    if (isRecord(rt) && rt.status === "ready") {
      const readyPassport = readPassportFromRuntime(rt);
      if (readyPassport) return readyPassport;
    }
  }
  for (const rt of runtimes) {
    const fallbackPassport = readPassportFromRuntime(rt);
    if (fallbackPassport) return fallbackPassport;
  }
  return null;
}

/**
 * Extracts the active read-only OS Kernel Sandbox Passport from online
 * Local Computers in the tenant inventory. When an Agent placement hint is
 * provided, matches that computer and runtime first before falling back to
 * the first online computer reporting a valid passport.
 */
export function extractSandboxPassportFromComputers(
  computers: readonly unknown[] | null | undefined,
  placement?: AgentPlacementHint | null,
): SandboxPassportSummary | null {
  if (!Array.isArray(computers) || computers.length === 0) return null;

  const targetComputerId = placement?.computer_id?.trim() || "";
  const targetRuntimeType = placement?.runtime_type?.trim() || "";

  const onlineComputers: Record<string, unknown>[] = [];
  for (const item of computers) {
    if (isRecord(item) && item.status === "online") {
      onlineComputers.push(item);
    }
  }
  if (onlineComputers.length === 0) return null;

  if (targetComputerId) {
    const placedComputer = onlineComputers.find(
      (item) => item.computer_id === targetComputerId,
    );
    // Strict multi-computer isolation: never borrow another computer's passport
    // when the Agent's placed computer is offline or omits a passport.
    if (!placedComputer) return null;
    return extractPassportFromComputer(
      placedComputer,
      targetRuntimeType || undefined,
    );
  }

  for (const computer of onlineComputers) {
    const passport = extractPassportFromComputer(
      computer,
      targetRuntimeType || undefined,
    );
    if (passport) return passport;
  }
  return null;
}

export function hasCredentialDenial(passport: SandboxPassportSummary): boolean {
  return passport.deniedCategories.some((category) =>
    CREDENTIAL_DENIED_CATEGORIES.has(category),
  );
}

export function formatSandboxBackendName(
  backend: SandboxPassportBackend,
  t: Translate,
): string {
  switch (backend) {
    case "seatbelt":
      return "Seatbelt";
    case "landlock":
      return "Landlock";
    case "bubblewrap":
      return "Bubblewrap";
    case "windows-dacl-job":
      return "Windows DACL";
    case "none":
      return t(m.sandboxBackendNone);
  }
}

export function formatSandboxNetworkMode(
  mode: SandboxPassportNetworkMode,
  t: Translate,
): string {
  switch (mode) {
    case "airgap_blocked":
      return t(m.sandboxNetworkAirgap);
    case "loopback_only":
      return t(m.sandboxNetworkLoopback);
    case "outbound_allowed":
      return t(m.sandboxNetworkOutbound);
  }
}

export function formatSandboxDegradedReason(
  reason: SandboxPassportDegradedReason,
  t: Translate,
): string {
  switch (reason) {
    case "helper_missing":
      return t(m.sandboxDegradedHelperMissing);
    case "nested_sandbox":
      return t(m.sandboxDegradedNested);
    case "sandbox_unavailable":
      return t(m.sandboxDegradedUnavailable);
    case "unsupported_kernel":
      return t(m.sandboxDegradedUnsupportedKernel);
    case "unsupported_os":
      return t(m.sandboxDegradedUnsupportedOs);
  }
}

export function formatSandboxScopeLabel(symbol: string, t: Translate): string {
  switch (symbol) {
    case "workspace":
      return t(m.sandboxScopeWorkspace);
    case "operation_temp":
    case "temp_scratch":
      return t(m.sandboxScopeTemp);
    case "playground":
      return t(m.sandboxScopePlayground);
    case "runtime_home":
      return t(m.sandboxScopeRuntimeHome);
    default:
      return symbol.replace(/[_-]+/g, " ");
  }
}

export function formatSandboxDeniedCategory(
  symbol: string,
  t: Translate,
): string {
  switch (symbol) {
    case "ssh":
    case "ssh_keys":
      return t(m.sandboxDeniedSsh);
    case "gpg_keys":
      return t(m.sandboxDeniedGpg);
    case "host_keychain":
    case "keychain":
    case "keychains":
      return t(m.sandboxDeniedKeychain);
    case "cloud_credentials":
      return t(m.sandboxDeniedCloudCredentials);
    case "container_credentials":
      return t(m.sandboxDeniedContainerCredentials);
    case "credentials":
    case "git_credentials":
    case "netrc":
      return t(m.sandboxDeniedCredentials);
    case "env_secrets":
    case "gateway_secrets":
    case "secrets":
      return t(m.sandboxDeniedSecrets);
    case "desktop_bridge":
      return t(m.sandboxDeniedDesktopBridge);
    case "browser_profiles":
      return t(m.sandboxDeniedBrowserProfiles);
    default:
      return symbol.replace(/[_-]+/g, " ");
  }
}
