// Typed bridge adapter for window.lingerDesktop.mobileCompanion.
// Absent in browsers and older desktop builds; callers fall back gracefully.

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
  return candidate;
}

function normalizeStringList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
}

/** Normalizes companion address buckets when IPC payloads contain null or partial shapes. */
export function normalizeCompanionAddresses(
  addresses: DesktopMobileCompanionState["addresses"] | null | undefined,
): {
  readonly lan: readonly string[];
  readonly tailscale: readonly string[];
  readonly vpn: readonly string[];
  readonly dns: readonly string[];
} {
  const raw = addresses as
    | {
        readonly lan?: unknown;
        readonly tailscale?: unknown;
        readonly vpn?: unknown;
        readonly dns?: unknown;
      }
    | null
    | undefined;
  return {
    lan: normalizeStringList(raw?.lan),
    tailscale: normalizeStringList(raw?.tailscale),
    vpn: normalizeStringList(raw?.vpn),
    dns: normalizeStringList(raw?.dns),
  };
}

/** Normalizes paired device lists when IPC payloads return null or non-array values. */
export function normalizeCompanionDevices(
  devices: DesktopMobileCompanionState["devices"] | null | undefined,
): readonly DesktopMobileCompanionDeviceState[] {
  if (!Array.isArray(devices)) return [];
  return devices.filter((device): device is DesktopMobileCompanionDeviceState =>
    Boolean(device && typeof device === "object"),
  );
}

/** Normalizes a Desktop Mobile Companion IPC state snapshot to safe runtime defaults. */
export function normalizeCompanionState(
  state: DesktopMobileCompanionState,
): DesktopMobileCompanionState {
  const rawConfig = state.config as
    | Partial<DesktopMobileCompanionConfigState>
    | null
    | undefined;
  const normalizedAddresses = normalizeCompanionAddresses(state.addresses);
  return {
    ...state,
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
    reachableUrls: Array.isArray(state.reachableUrls)
      ? normalizeStringList(state.reachableUrls)
      : undefined,
    config: {
      enabled: rawConfig?.enabled ?? false,
      port: rawConfig?.port ?? 48210,
      advertiseMdns: rawConfig?.advertiseMdns ?? true,
      tls: rawConfig?.tls ?? true,
      ...(rawConfig?.customHost ? { customHost: rawConfig.customHost } : {}),
    },
    devices: normalizeCompanionDevices(state.devices),
  };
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
