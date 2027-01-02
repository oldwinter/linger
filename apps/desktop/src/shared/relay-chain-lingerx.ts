export const RELAY_CHAIN_MAX_STORED = 8;
export const RELAY_CHAIN_MAX_ENABLED = 5;
export const RELAY_CHAIN_PER_HOST_TIMEOUT_MS = 15_000;

export const RELAY_CHAIN_IPC = {
  relayChainGet: "relay-chain.get",
  relayChainAdd: "relay-chain.add",
  relayChainRemove: "relay-chain.remove",
  relayChainSetEnabled: "relay-chain.set-enabled",
  relayChainReorder: "relay-chain.reorder",
  relayChainSetPolicy: "relay-chain.set-policy",
  relayChainUpdateEndpoint: "relay-chain.update-endpoint",
  relayChainProbe: "relay-chain.probe",
} as const;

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
  readonly id?: string;
  readonly label?: string;
  readonly url: string;
  readonly enabled?: boolean;
  readonly certPinSha256?: string;
  readonly authToken?: string;
}

export interface RelayChainRemoveInput {
  readonly id: string;
}

export interface RelayChainSetEnabledInput {
  readonly id: string;
  readonly enabled: boolean;
}

export interface RelayChainReorderInput {
  readonly ids: readonly string[];
}

export interface RelayChainSetPolicyInput {
  readonly policy: RelayChainSelectionPolicy;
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

export interface DesktopRelayChainApi {
  get(): Promise<RelayChainResult>;
  add(input: RelayChainAddInput): Promise<RelayChainResult>;
  remove(input: RelayChainRemoveInput): Promise<RelayChainResult>;
  setEnabled(input: RelayChainSetEnabledInput): Promise<RelayChainResult>;
  reorder(input: RelayChainReorderInput): Promise<RelayChainResult>;
  setPolicy(input: RelayChainSetPolicyInput): Promise<RelayChainResult>;
  updateEndpoint(
    input: RelayChainUpdateEndpointInput,
  ): Promise<RelayChainResult>;
  probe(): Promise<RelayChainResult>;
}

export interface RelayChainPreloadInvoker {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

const IPV4_LITERAL_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/u;
const COLON_HEX_32_RE = /^(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}$/u;
const BASE64URL_43_RE = /^[A-Za-z0-9_-]{43}$/u;
const BASE64_44_RE = /^[A-Za-z0-9+/]{43}=$/u;
// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_OR_SPACE_RE = /[\x00-\x20\x7f]/u;

export function isBareIpHostname(hostname: string): boolean {
  const bare = hostname.trim().replace(/^\[|\]$/gu, "");
  if (!bare || bare.includes("%")) return false;
  if (IPV4_LITERAL_RE.test(bare)) return true;
  return bare.includes(":") && /^[0-9a-fA-F:.]+$/u.test(bare);
}

// eslint-disable-next-line no-control-regex
const RAW_CONTROL_RE = /[\x00-\x1f\x7f]/u;

export function normalizeRelayCertPinSha256(raw: string): string | null {
  if (RAW_CONTROL_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (ASCII_CONTROL_OR_SPACE_RE.test(trimmed)) return null;
  let body = trimmed;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("sha256//")) {
    const rest = trimmed.slice(8);
    body = rest.length === 43 && rest.endsWith("=") ? `/${rest}` : rest;
  } else if (lower.startsWith("sha256/")) {
    body = trimmed.slice(7);
  } else if (lower.startsWith("sha256:")) {
    body = trimmed.slice(7);
  }
  if (!body) return null;
  if (COLON_HEX_32_RE.test(body)) {
    return body.replaceAll(":", "").toLowerCase();
  }
  if (HEX_64_RE.test(body)) {
    return body.toLowerCase();
  }
  if (BASE64URL_43_RE.test(body) || BASE64_44_RE.test(body)) {
    return trimmed;
  }
  return null;
}

export function validateRelayEndpointUrl(raw: string): {
  readonly ok: boolean;
  readonly normalized?: string;
  readonly bareIp?: boolean;
} {
  if (RAW_CONTROL_RE.test(raw)) {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 512 ||
    ASCII_CONTROL_OR_SPACE_RE.test(trimmed)
  ) {
    return { ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "wss:" && parsed.protocol !== "https:") {
    return { ok: false };
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { ok: false };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  if (cleanPath !== "") {
    return { ok: false };
  }
  if (!parsed.hostname || parsed.hostname.includes("%")) {
    return { ok: false };
  }
  const bareIp = isBareIpHostname(parsed.hostname);
  const host = parsed.hostname.toLowerCase();
  const authority =
    parsed.port && parsed.port !== "443" ? `${host}:${parsed.port}` : host;
  return {
    ok: true,
    normalized: `${parsed.protocol}//${authority}`,
    bareIp,
  };
}

export function createRelayChainPreloadApi(
  invoker: RelayChainPreloadInvoker,
): DesktopRelayChainApi {
  return {
    get: () =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainGet,
      ) as Promise<RelayChainResult>,
    add: (input) =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainAdd,
        input,
      ) as Promise<RelayChainResult>,
    remove: (input) =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainRemove,
        input,
      ) as Promise<RelayChainResult>,
    setEnabled: (input) =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainSetEnabled,
        input,
      ) as Promise<RelayChainResult>,
    reorder: (input) =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainReorder,
        input,
      ) as Promise<RelayChainResult>,
    setPolicy: (input) =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainSetPolicy,
        input,
      ) as Promise<RelayChainResult>,
    updateEndpoint: (input) =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainUpdateEndpoint,
        input,
      ) as Promise<RelayChainResult>,
    probe: () =>
      invoker.invoke(
        RELAY_CHAIN_IPC.relayChainProbe,
      ) as Promise<RelayChainResult>,
  };
}
