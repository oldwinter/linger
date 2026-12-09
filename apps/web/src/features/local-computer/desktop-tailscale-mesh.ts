// Typed bridge adapter for window.lingerDesktop.tailscaleMesh (LAN & Tailscale
// Multi-Device Hub-and-Spoke networking). Absent in browsers and older desktop
// builds; callers fall back gracefully.

export interface DesktopTailscaleMeshConfigState {
  readonly enabled: boolean;
  readonly port: number;
  readonly allowLan?: boolean;
  readonly customHost?: string;
}

export type DesktopTailscaleMeshEndpointKind = "custom" | "tailscale" | "lan";

export interface DesktopTailscaleMeshEndpoint {
  readonly url: string;
  readonly kind: DesktopTailscaleMeshEndpointKind;
}

export interface DesktopTailscalePeerView {
  readonly id: string;
  readonly hostName: string;
  readonly dnsName?: string;
  readonly ip: string;
  readonly os?: string;
  readonly online: boolean;
  readonly self: boolean;
}

export interface DesktopTailscaleStatusView {
  readonly cliAvailable: boolean;
  readonly running: boolean;
  readonly selfIp?: string;
  readonly dnsName?: string;
  readonly tailnetName?: string;
  readonly addresses: readonly string[];
  readonly peers: readonly DesktopTailscalePeerView[];
}

export interface DesktopTailscaleMeshInviteState {
  readonly inviteToken: string;
  readonly hubUrl: string;
  readonly expiresAt: number;
}

export type DesktopTailscaleMeshMode =
  | "local_hub"
  | "remote_spoke"
  | "unconfigured";

export interface DesktopTailscaleMeshState {
  readonly mode: DesktopTailscaleMeshMode;
  readonly hubRunning: boolean;
  readonly hubListenPort?: number;
  readonly hubError?: string;
  readonly hubUrls: readonly string[];
  readonly hubEndpoints?: readonly DesktopTailscaleMeshEndpoint[];
  readonly lanAddresses?: readonly string[];
  readonly currentServerUrl?: string;
  readonly hostName: string;
  readonly hasLocalInstance: boolean;
  readonly tailscale: DesktopTailscaleStatusView;
  readonly config: DesktopTailscaleMeshConfigState;
  readonly invite?: DesktopTailscaleMeshInviteState;
  readonly activeConnections: number;
}

export type DesktopTailscaleMeshCommand =
  | {
      readonly op: "config.update";
      readonly patch: Partial<{
        readonly enabled: boolean;
        readonly port: number;
        readonly allowLan: boolean;
        readonly customHost: string | null;
      }>;
    }
  | { readonly op: "invite.create"; readonly hubUrl?: string }
  | { readonly op: "invite.revoke" }
  | { readonly op: "refresh" }
  | { readonly op: "hub.join"; readonly target: string }
  | { readonly op: "hub.leaveToLocal" };

export interface DesktopTailscaleMeshBridge {
  getState(): Promise<DesktopTailscaleMeshState>;
  onState(callback: (state: DesktopTailscaleMeshState) => void): () => void;
  run(command: DesktopTailscaleMeshCommand): Promise<DesktopTailscaleMeshState>;
}

function classifyFallbackEndpointKind(
  rawUrl: string,
  customHost?: string,
): DesktopTailscaleMeshEndpointKind {
  try {
    const host = new URL(rawUrl).hostname
      .replace(/^\[|\]$/gu, "")
      .toLowerCase();
    if (customHost && host === customHost.trim().toLowerCase()) {
      return "custom";
    }
    if (
      host.endsWith(".ts.net") ||
      host.startsWith("fd7a:115c:a1e0:") ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./u.test(host)
    ) {
      return "tailscale";
    }
    return "lan";
  } catch {
    return "lan";
  }
}

/**
 * Returns structured Hub endpoints with LAN / Tailscale / Custom classification,
 * gracefully deriving kinds from `hubUrls` on older Desktop builds.
 */
export function resolveMeshEndpoints(
  state: DesktopTailscaleMeshState,
): readonly DesktopTailscaleMeshEndpoint[] {
  if (state.hubEndpoints && state.hubEndpoints.length > 0) {
    return state.hubEndpoints;
  }
  return state.hubUrls.map((url) => ({
    url,
    kind: classifyFallbackEndpointKind(url, state.config.customHost),
  }));
}

/** Whether LAN peer connections are currently enabled on this Hub. */
export function meshAllowsLan(state: DesktopTailscaleMeshState): boolean {
  return state.config.allowLan === true;
}

/** Returns the Electron Desktop Multi-Device Mesh bridge when running inside LingerX Desktop. */
export function desktopTailscaleMesh(): DesktopTailscaleMeshBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as {
      lingerDesktop?: { tailscaleMesh?: DesktopTailscaleMeshBridge };
    }
  ).lingerDesktop?.tailscaleMesh;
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
