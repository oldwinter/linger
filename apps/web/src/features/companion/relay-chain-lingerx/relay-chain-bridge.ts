export type RelayChainSelectionPolicy = "priority" | "auto_best_latency";

export type RelayChainHealthState =
  | "unknown"
  | "healthy"
  | "degraded"
  | "unreachable"
  | "pin_mismatch"
  | "pin_required"
  | "timeout";

export type RelayChainFailureCode =
  | "hostOnly"
  | "invalid"
  | "relay_limit_exceeded"
  | "enabled_relay_limit_exceeded"
  | "relay_duplicate"
  | "relay_not_found"
  | "relay_pin_invalid"
  | "relay_pin_required"
  | "keychain_unavailable"
  | "unavailable";

export interface RelayChainEntryView {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly enabled: boolean;
  readonly priority: number;
  readonly bareIp: boolean;
  readonly pinned: boolean;
  readonly certPinSha256?: string;
  readonly hasAuthToken: boolean;
  readonly active: boolean;
  readonly connected: boolean;
  readonly health: RelayChainHealthState;
  readonly rttMs: number;
  readonly lastProbedAt?: string;
  readonly lastErrorCode?: string;
  readonly observedCertSha256?: string;
  readonly updatedAt?: string;
}

export interface RelayChainSnapshot {
  readonly selectionPolicy: RelayChainSelectionPolicy;
  readonly activeRelayId?: string;
  readonly maxStoredRelays: number;
  readonly maxEnabledRelays: number;
  readonly storedCount: number;
  readonly enabledCount: number;
  readonly perHostTimeoutMs: number;
  readonly failbackCooldownSec: number;
  readonly lastSwitchReason?: string;
  readonly lastSwitchAt?: string;
  readonly relays: readonly RelayChainEntryView[];
}

export interface RelayChainAddInput {
  readonly label?: string;
  readonly url: string;
  readonly enabled?: boolean;
  readonly certPinSha256?: string;
  readonly authToken?: string;
}

export interface RelayChainUpdateEndpointInput {
  readonly id: string;
  readonly url: string;
  readonly certPinSha256?: string;
  readonly clearPin?: boolean;
  readonly authToken?: string;
  readonly clearAuthToken?: boolean;
}

export type RelayChainResult =
  | { readonly ok: true; readonly snapshot: RelayChainSnapshot }
  | { readonly ok: false; readonly reason: RelayChainFailureCode };

export interface DesktopRelayChainBridge {
  get(): Promise<RelayChainResult>;
  add(input: RelayChainAddInput): Promise<RelayChainResult>;
  remove(input: { readonly id: string }): Promise<RelayChainResult>;
  setEnabled(input: {
    readonly id: string;
    readonly enabled: boolean;
  }): Promise<RelayChainResult>;
  reorder(input: {
    readonly ids: readonly string[];
  }): Promise<RelayChainResult>;
  setPolicy(input: {
    readonly policy: RelayChainSelectionPolicy;
  }): Promise<RelayChainResult>;
  updateEndpoint(
    input: RelayChainUpdateEndpointInput,
  ): Promise<RelayChainResult>;
  probe(): Promise<RelayChainResult>;
}

const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/u;
const COLON_HEX_32_RE = /^(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}$/u;
const BASE64URL_43_RE = /^[A-Za-z0-9_-]{43}$/u;
const BASE64_44_RE = /^[A-Za-z0-9+/]{43}=$/u;
// eslint-disable-next-line no-control-regex
const RAW_CTRL_RE = /[\x00-\x1f\x7f]/u;
// eslint-disable-next-line no-control-regex
const CTRL_OR_SPACE_RE = /[\x00-\x20\x7f]/u;

const VALID_POLICIES = new Set<RelayChainSelectionPolicy>([
  "priority",
  "auto_best_latency",
]);
const VALID_HEALTH_STATES = new Set<RelayChainHealthState>([
  "unknown",
  "healthy",
  "degraded",
  "unreachable",
  "pin_mismatch",
  "pin_required",
  "timeout",
]);
const VALID_FAILURE_CODES = new Set<RelayChainFailureCode>([
  "hostOnly",
  "invalid",
  "relay_limit_exceeded",
  "enabled_relay_limit_exceeded",
  "relay_duplicate",
  "relay_not_found",
  "relay_pin_invalid",
  "relay_pin_required",
  "keychain_unavailable",
  "unavailable",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function parseRelayEntryView(raw: unknown): RelayChainEntryView | null {
  if (!isPlainRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    typeof raw.label !== "string" ||
    typeof raw.url !== "string" ||
    raw.url.length === 0 ||
    typeof raw.enabled !== "boolean" ||
    !isNonNegativeInt(raw.priority) ||
    typeof raw.bareIp !== "boolean" ||
    typeof raw.pinned !== "boolean" ||
    typeof raw.hasAuthToken !== "boolean" ||
    typeof raw.active !== "boolean" ||
    typeof raw.connected !== "boolean" ||
    typeof raw.health !== "string" ||
    !VALID_HEALTH_STATES.has(raw.health as RelayChainHealthState) ||
    !isNonNegativeInt(raw.rttMs)
  ) {
    return null;
  }
  return {
    id: raw.id,
    label: raw.label,
    url: raw.url,
    enabled: raw.enabled,
    priority: raw.priority,
    bareIp: raw.bareIp,
    pinned: raw.pinned,
    ...(typeof raw.certPinSha256 === "string" && raw.certPinSha256
      ? { certPinSha256: raw.certPinSha256 }
      : {}),
    hasAuthToken: raw.hasAuthToken,
    active: raw.active,
    connected: raw.connected,
    health: raw.health as RelayChainHealthState,
    rttMs: raw.rttMs,
    ...(typeof raw.lastProbedAt === "string" && raw.lastProbedAt
      ? { lastProbedAt: raw.lastProbedAt }
      : {}),
    ...(typeof raw.lastErrorCode === "string" && raw.lastErrorCode
      ? { lastErrorCode: raw.lastErrorCode }
      : {}),
    ...(typeof raw.observedCertSha256 === "string" && raw.observedCertSha256
      ? { observedCertSha256: raw.observedCertSha256 }
      : {}),
    ...(typeof raw.updatedAt === "string" && raw.updatedAt
      ? { updatedAt: raw.updatedAt }
      : {}),
  };
}

export function normalizeRelayChainResult(raw: unknown): RelayChainResult {
  if (!isPlainRecord(raw) || typeof raw.ok !== "boolean") {
    return { ok: false, reason: "unavailable" };
  }
  if (!raw.ok) {
    const reason =
      typeof raw.reason === "string" &&
      VALID_FAILURE_CODES.has(raw.reason as RelayChainFailureCode)
        ? (raw.reason as RelayChainFailureCode)
        : "unavailable";
    return { ok: false, reason };
  }
  const snap = raw.snapshot;
  if (
    !isPlainRecord(snap) ||
    typeof snap.selectionPolicy !== "string" ||
    !VALID_POLICIES.has(snap.selectionPolicy as RelayChainSelectionPolicy) ||
    !isPositiveInt(snap.maxStoredRelays) ||
    !isPositiveInt(snap.maxEnabledRelays) ||
    !isNonNegativeInt(snap.storedCount) ||
    !isNonNegativeInt(snap.enabledCount) ||
    !isPositiveInt(snap.perHostTimeoutMs) ||
    !isPositiveInt(snap.failbackCooldownSec) ||
    !Array.isArray(snap.relays)
  ) {
    return { ok: false, reason: "unavailable" };
  }
  const relays: RelayChainEntryView[] = [];
  for (const item of snap.relays) {
    const entry = parseRelayEntryView(item);
    if (!entry) return { ok: false, reason: "unavailable" };
    relays.push(entry);
  }
  return {
    ok: true,
    snapshot: {
      selectionPolicy: snap.selectionPolicy as RelayChainSelectionPolicy,
      ...(typeof snap.activeRelayId === "string" && snap.activeRelayId
        ? { activeRelayId: snap.activeRelayId }
        : {}),
      maxStoredRelays: snap.maxStoredRelays,
      maxEnabledRelays: snap.maxEnabledRelays,
      storedCount: snap.storedCount,
      enabledCount: snap.enabledCount,
      perHostTimeoutMs: snap.perHostTimeoutMs,
      failbackCooldownSec: snap.failbackCooldownSec,
      ...(typeof snap.lastSwitchReason === "string" && snap.lastSwitchReason
        ? { lastSwitchReason: snap.lastSwitchReason }
        : {}),
      ...(typeof snap.lastSwitchAt === "string" && snap.lastSwitchAt
        ? { lastSwitchAt: snap.lastSwitchAt }
        : {}),
      relays,
    },
  };
}

function isRelayChainBridge(value: unknown): value is DesktopRelayChainBridge {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.get === "function" &&
    typeof candidate.add === "function" &&
    typeof candidate.remove === "function" &&
    typeof candidate.setEnabled === "function" &&
    typeof candidate.reorder === "function" &&
    typeof candidate.setPolicy === "function" &&
    typeof candidate.updateEndpoint === "function" &&
    typeof candidate.probe === "function"
  );
}

export function getRelayChainDesktopBridge():
  | DesktopRelayChainBridge
  | undefined {
  if (typeof window === "undefined" || !("lingerDesktop" in window)) {
    return undefined;
  }
  const desktop: unknown = Reflect.get(window, "lingerDesktop");
  if (typeof desktop !== "object" || desktop === null) return undefined;
  const bridge: unknown = Reflect.get(desktop, "relayChain");
  if (!isRelayChainBridge(bridge)) return undefined;
  return {
    get: async () => normalizeRelayChainResult(await bridge.get()),
    add: async (input) => normalizeRelayChainResult(await bridge.add(input)),
    remove: async (input) =>
      normalizeRelayChainResult(await bridge.remove(input)),
    setEnabled: async (input) =>
      normalizeRelayChainResult(await bridge.setEnabled(input)),
    reorder: async (input) =>
      normalizeRelayChainResult(await bridge.reorder(input)),
    setPolicy: async (input) =>
      normalizeRelayChainResult(await bridge.setPolicy(input)),
    updateEndpoint: async (input) =>
      normalizeRelayChainResult(await bridge.updateEndpoint(input)),
    probe: async () => normalizeRelayChainResult(await bridge.probe()),
  };
}

function extractRawAuthorityHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx < 0) return "";
  const afterScheme = trimmed.slice(schemeIdx + 3);
  const authority = afterScheme.split(/[/?#]/u, 1)[0] ?? "";
  if (!authority) return "";
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) return "";
    const afterBracket = authority.slice(closeIdx + 1);
    const portIdx = afterBracket.indexOf(":");
    const suffix = portIdx >= 0 ? afterBracket.slice(0, portIdx) : afterBracket;
    return authority.slice(0, closeIdx + 1) + suffix;
  }
  const colonIdx = authority.indexOf(":");
  return colonIdx >= 0 ? authority.slice(0, colonIdx) : authority;
}

function isIpLiteralHost(rawHostname: string): boolean {
  const bare = rawHostname.replace(/^\[|\]$/gu, "").replace(/\.+$/u, "");
  if (!bare || bare.includes("%")) return false;
  if (IPV4_RE.test(bare)) return true;
  return bare.includes(":") && /^[0-9a-fA-F:.]+$/u.test(bare);
}

export function isBareIpRelayInput(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  const rawHost = extractRawAuthorityHost(trimmed);
  if (rawHost && isIpLiteralHost(rawHost)) return true;
  try {
    return isIpLiteralHost(new URL(trimmed).hostname);
  } catch {
    return false;
  }
}

export function validateRelayUrlInput(rawUrl: string): boolean {
  if (RAW_CTRL_RE.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512 || CTRL_OR_SPACE_RE.test(trimmed)) {
    return false;
  }
  const rawHost = extractRawAuthorityHost(trimmed);
  if (rawHost.endsWith(".") && isIpLiteralHost(rawHost)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "wss:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return false;
    }
    if (parsed.pathname.replace(/\/+$/u, "") !== "") {
      return false;
    }
    const host = parsed.hostname;
    if (!host || host.includes("%") || host.includes("..")) {
      return false;
    }
    if (host.endsWith(".") && isIpLiteralHost(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isValidRelayCertPinInput(rawPin: string): boolean {
  if (RAW_CTRL_RE.test(rawPin)) return false;
  const trimmed = rawPin.trim();
  if (!trimmed) return true;
  if (CTRL_OR_SPACE_RE.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  let body = trimmed;
  if (lower.startsWith("sha256//")) {
    const rest = trimmed.slice(8);
    body = rest.length === 43 && rest.endsWith("=") ? `/${rest}` : rest;
  } else if (lower.startsWith("sha256/") || lower.startsWith("sha256:")) {
    body = trimmed.slice(7);
  }
  return (
    HEX_64_RE.test(body) ||
    COLON_HEX_32_RE.test(body) ||
    BASE64URL_43_RE.test(body) ||
    BASE64_44_RE.test(body)
  );
}

export function formatColonFingerprint(canonicalHex: string): string {
  const clean = canonicalHex.trim().replaceAll(":", "").toUpperCase();
  if (clean.length !== 64) return canonicalHex;
  const pairs: string[] = [];
  for (let i = 0; i < 64; i += 2) {
    pairs.push(clean.slice(i, i + 2));
  }
  return pairs.join(":");
}
