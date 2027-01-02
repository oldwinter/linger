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
  return isRelayChainBridge(bridge) ? bridge : undefined;
}

export function isBareIpRelayInput(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const bare = parsed.hostname.replace(/^\[|\]$/gu, "");
    if (!bare || bare.includes("%")) return false;
    if (IPV4_RE.test(bare)) return true;
    return bare.includes(":") && /^[0-9a-fA-F:.]+$/u.test(bare);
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
    return Boolean(parsed.hostname) && !parsed.hostname.includes("%");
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
    body = trimmed.slice(8);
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
