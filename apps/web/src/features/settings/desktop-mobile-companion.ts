// Typed bridge adapter for window.lingerDesktop.mobileCompanion.
// Absent in browsers and older desktop builds; callers fall back gracefully.
import { isPlainRecord } from "@/lib/payload-records";

export interface DesktopMobileCompanionConfigState {
  readonly enabled: boolean;
  readonly port: number;
  readonly advertiseMdns: boolean;
  readonly tls: boolean;
  readonly customHost?: string;
}

export interface DesktopMobileCompanionPairingState {
  readonly pairId: string;
  readonly pin: string;
  readonly pairingUri: string;
  readonly qrSvg: string;
  readonly expiresAt: number;
}

export type DesktopMobileCompanionPairingOutcomeKind =
  | "paired"
  | "expired"
  | "locked"
  | "session_unavailable"
  | "closed";

export interface DesktopMobileCompanionPairingOutcome {
  readonly kind: DesktopMobileCompanionPairingOutcomeKind;
  readonly at: number;
  readonly deviceId?: string;
  readonly deviceName?: string;
}

export interface DesktopMobileCompanionDeviceState {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: string;
  readonly appVersion?: string;
  readonly createdAt: string;
  readonly lastSeenAt: string;
  readonly sessionMode: "dedicated" | "delegated";
  readonly activeSse: boolean;
  readonly activeConnections: number;
}

export interface DesktopMobileCompanionState {
  readonly running: boolean;
  readonly error?: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly desktopVersion: string;
  readonly tlsFingerprint: string;
  readonly shortFingerprint: string;
  readonly addresses: {
    readonly lan: readonly string[];
    readonly tailscale: readonly string[];
    readonly vpn?: readonly string[];
    readonly dns?: readonly string[];
  };
  readonly reachableUrls?: readonly string[];
  readonly listenPort?: number;
  readonly mdnsActive: boolean;
  readonly config: DesktopMobileCompanionConfigState;
  readonly pairing?: DesktopMobileCompanionPairingState;
  readonly pairingInProgress?: boolean;
  readonly lastPairingOutcome?: DesktopMobileCompanionPairingOutcome;
  readonly devices: readonly DesktopMobileCompanionDeviceState[];
}

export type DesktopMobileCompanionCommand =
  | {
      readonly op: "config.update";
      readonly patch: Partial<{
        readonly enabled: boolean;
        readonly port: number;
        readonly advertiseMdns: boolean;
        readonly tls: boolean;
        readonly customHost: string | null;
      }>;
    }
  | { readonly op: "pairing.open" }
  | { readonly op: "pairing.close" }
  | { readonly op: "pairing.copyUri" }
  | { readonly op: "device.revoke"; readonly deviceId: string }
  | { readonly op: "device.revokeAll" };

export interface DesktopMobileCompanionBridge {
  getState(): Promise<DesktopMobileCompanionState>;
  onState(callback: (state: DesktopMobileCompanionState) => void): () => void;
  run(
    command: DesktopMobileCompanionCommand,
  ): Promise<DesktopMobileCompanionState>;
  openWindow(): Promise<void>;
}

const DEFAULT_COMPANION_PORT = 48210;

const PAIRING_OUTCOME_KINDS = new Set<DesktopMobileCompanionPairingOutcomeKind>(
  ["paired", "expired", "locked", "session_unavailable", "closed"],
);

const normalizedBridgeCache = new WeakMap<
  DesktopMobileCompanionBridge,
  DesktopMobileCompanionBridge
>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asOptionalTrimmedString(value: unknown): string | undefined {
  const trimmed = asTrimmedString(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

function asValidPort(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535
    ? value
    : undefined;
}

function normalizeStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
}

function normalizeCompanionDevice(
  raw: unknown,
): DesktopMobileCompanionDeviceState | null {
  if (!isRecord(raw)) return null;
  const deviceId = asTrimmedString(raw.deviceId) || asTrimmedString(raw.id);
  if (!deviceId) return null;
  const deviceName =
    asTrimmedString(raw.deviceName) || asTrimmedString(raw.name) || deviceId;
  const platform = asTrimmedString(raw.platform);
  const appVersion = asOptionalTrimmedString(raw.appVersion);
  const createdAt = asTrimmedString(raw.createdAt);
  const lastSeenAt = asTrimmedString(raw.lastSeenAt);
  const sessionMode =
    raw.sessionMode === "dedicated" ? "dedicated" : "delegated";
  const activeSse = raw.activeSse === true;
  const activeConnections =
    typeof raw.activeConnections === "number" &&
    Number.isFinite(raw.activeConnections) &&
    raw.activeConnections >= 0
      ? Math.trunc(raw.activeConnections)
      : 0;

  return {
    deviceId,
    deviceName,
    platform,
    ...(appVersion ? { appVersion } : {}),
    createdAt,
    lastSeenAt,
    sessionMode,
    activeSse,
    activeConnections,
  };
}

function normalizeCompanionPairing(
  raw: unknown,
): DesktopMobileCompanionPairingState | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    pairId: asString(raw.pairId),
    pin: typeof raw.pin === "string" ? raw.pin : "",
    pairingUri: asString(raw.pairingUri),
    qrSvg: asString(raw.qrSvg),
    expiresAt:
      typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt)
        ? raw.expiresAt
        : 0,
  };
}

function normalizeCompanionPairingOutcome(
  raw: unknown,
): DesktopMobileCompanionPairingOutcome | undefined {
  if (!isRecord(raw) || typeof raw.kind !== "string") return undefined;
  if (
    !PAIRING_OUTCOME_KINDS.has(
      raw.kind as DesktopMobileCompanionPairingOutcomeKind,
    )
  ) {
    return undefined;
  }
  const deviceId = asOptionalTrimmedString(raw.deviceId);
  const deviceName = asOptionalTrimmedString(raw.deviceName);
  return {
    kind: raw.kind as DesktopMobileCompanionPairingOutcomeKind,
    at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0,
    ...(deviceId ? { deviceId } : {}),
    ...(deviceName ? { deviceName } : {}),
  };
}

/**
 * Validates that a raw Desktop IPC payload represents a genuine Mobile Companion
 * state snapshot rather than null, a primitive, or an empty/unrecognized object.
 */
export function parseDesktopMobileCompanionState(
  raw: unknown,
): DesktopMobileCompanionState | null {
  if (!isPlainRecord(raw)) return null;
  const hasRunning = typeof raw.running === "boolean";
  const hasConfigEnabled =
    isPlainRecord(raw.config) && typeof raw.config.enabled === "boolean";
  if (!hasRunning && !hasConfigEnabled) return null;
  return normalizeDesktopMobileCompanionState(raw);
}

/** Returns the Electron desktop Mobile Companion bridge when running in LingerX Desktop. */
export function desktopMobileCompanion():
  | DesktopMobileCompanionBridge
  | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { mobileCompanion?: DesktopMobileCompanionBridge };
    }
  ).lingerDesktop?.mobileCompanion;
  if (
    !candidate ||
    typeof candidate.getState !== "function" ||
    typeof candidate.run !== "function" ||
    typeof candidate.onState !== "function"
  ) {
    return undefined;
  }
  const cached = normalizedBridgeCache.get(candidate);
  if (cached) return cached;

  const wrapped: DesktopMobileCompanionBridge = {
    getState: async () => {
      const parsed = parseDesktopMobileCompanionState(
        await candidate.getState(),
      );
      if (!parsed) {
        throw new TypeError("Invalid Mobile Companion state snapshot");
      }
      return parsed;
    },
    onState: (callback) => {
      const rawUnsub: unknown = candidate.onState((rawNext) => {
        const parsed = parseDesktopMobileCompanionState(rawNext);
        if (!parsed) return;
        callback(parsed);
      });
      return () => {
        if (typeof rawUnsub === "function") {
          (rawUnsub as () => void)();
        }
      };
    },
    run: async (command) => {
      const parsed = parseDesktopMobileCompanionState(
        await candidate.run(command),
      );
      if (!parsed) {
        throw new TypeError("Invalid Mobile Companion state snapshot");
      }
      return parsed;
    },
    openWindow: () =>
      typeof candidate.openWindow === "function"
        ? candidate.openWindow()
        : Promise.resolve(),
  };
  normalizedBridgeCache.set(candidate, wrapped);
  return wrapped;
}

/** Normalizes companion address buckets when IPC payloads contain null or partial shapes. */
export function normalizeCompanionAddresses(addresses: unknown): {
  readonly lan: readonly string[];
  readonly tailscale: readonly string[];
  readonly vpn: readonly string[];
  readonly dns: readonly string[];
} {
  const raw = isRecord(addresses) ? addresses : undefined;
  return {
    lan: normalizeStringList(raw?.lan),
    tailscale: normalizeStringList(raw?.tailscale),
    vpn: normalizeStringList(raw?.vpn),
    dns: normalizeStringList(raw?.dns),
  };
}

/** Normalizes paired device lists when IPC payloads return null, partial, or non-array values. */
export function normalizeCompanionDevices(
  devices: unknown,
): readonly DesktopMobileCompanionDeviceState[] {
  if (!Array.isArray(devices)) return [];
  const seen = new Set<string>();
  const normalized: DesktopMobileCompanionDeviceState[] = [];
  for (const entry of devices) {
    const device = normalizeCompanionDevice(entry);
    if (!device || seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    normalized.push(device);
  }
  return normalized;
}

/** Normalizes a Desktop Mobile Companion IPC state snapshot to safe runtime defaults. */
export function normalizeDesktopMobileCompanionState(
  raw: unknown,
): DesktopMobileCompanionState {
  const source = isRecord(raw) ? raw : {};
  const rawConfig = isRecord(source.config) ? source.config : {};
  const normalizedAddresses = normalizeCompanionAddresses(source.addresses);
  const error = asOptionalTrimmedString(source.error);
  const listenPort = asValidPort(source.listenPort);
  const customHost = asOptionalTrimmedString(rawConfig.customHost);
  const pairing = normalizeCompanionPairing(source.pairing);
  const lastPairingOutcome = normalizeCompanionPairingOutcome(
    source.lastPairingOutcome,
  );

  return {
    running: source.running === true,
    ...(error ? { error } : {}),
    hostId: asString(source.hostId),
    hostName: asString(source.hostName),
    desktopVersion: asString(source.desktopVersion),
    tlsFingerprint: asString(source.tlsFingerprint),
    shortFingerprint: asString(source.shortFingerprint),
    addresses: {
      lan: normalizedAddresses.lan,
      tailscale: normalizedAddresses.tailscale,
      ...(normalizedAddresses.vpn.length > 0
        ? { vpn: normalizedAddresses.vpn }
        : {}),
      ...(normalizedAddresses.dns.length > 0
        ? { dns: normalizedAddresses.dns }
        : {}),
    },
    ...(Array.isArray(source.reachableUrls)
      ? { reachableUrls: normalizeStringList(source.reachableUrls) }
      : {}),
    ...(listenPort !== undefined ? { listenPort } : {}),
    mdnsActive: source.mdnsActive === true,
    config: {
      enabled: rawConfig.enabled === true,
      port: asValidPort(rawConfig.port) ?? DEFAULT_COMPANION_PORT,
      advertiseMdns:
        typeof rawConfig.advertiseMdns === "boolean"
          ? rawConfig.advertiseMdns
          : true,
      tls: typeof rawConfig.tls === "boolean" ? rawConfig.tls : true,
      ...(customHost ? { customHost } : {}),
    },
    ...(pairing ? { pairing } : {}),
    ...(typeof source.pairingInProgress === "boolean"
      ? { pairingInProgress: source.pairingInProgress }
      : {}),
    ...(lastPairingOutcome ? { lastPairingOutcome } : {}),
    devices: normalizeCompanionDevices(source.devices),
  };
}

/** Alias retained for existing callers of the Desktop Mobile Companion state normalizer. */
export function normalizeCompanionState(
  state: unknown,
): DesktopMobileCompanionState {
  return normalizeDesktopMobileCompanionState(state);
}

/** Builds deduplicated https/http URLs from customHost, LAN, and Tailscale addresses. */
export function computeCompanionReachableUrls(
  state: DesktopMobileCompanionState | null | undefined,
): readonly string[] {
  if (!state) return [];
  if (Array.isArray(state.reachableUrls)) {
    return normalizeStringList(state.reachableUrls);
  }
  const config = state.config as
    | Partial<DesktopMobileCompanionConfigState>
    | null
    | undefined;
  const port = state.listenPort ?? config?.port;
  if (!port) return [];
  const scheme = config?.tls ? "https" : "http";
  const addresses = normalizeCompanionAddresses(state.addresses);
  const hosts = [
    ...(config?.customHost ? [config.customHost] : []),
    ...addresses.lan,
    ...addresses.tailscale,
    ...addresses.vpn,
    ...addresses.dns,
  ];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const host of hosts) {
    if (!host) continue;
    const formatted =
      host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const url = `${scheme}://${formatted}:${String(port)}`;
    if (seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}
