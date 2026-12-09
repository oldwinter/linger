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

/** Builds deduplicated https/http URLs from customHost, LAN, and Tailscale addresses. */
export function computeCompanionReachableUrls(
  state: DesktopMobileCompanionState,
): readonly string[] {
  if (Array.isArray(state.reachableUrls)) {
    return state.reachableUrls;
  }
  const port = state.listenPort ?? state.config.port;
  if (!port) return [];
  const scheme = state.config.tls ? "https" : "http";
  const hosts = [
    ...(state.config.customHost ? [state.config.customHost] : []),
    ...state.addresses.lan,
    ...state.addresses.tailscale,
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
