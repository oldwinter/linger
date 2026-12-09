// Typed bridge adapter for window.lingerDesktop.tailscaleMesh.
// Absent in browsers and older desktop builds; callers fall back gracefully.

export interface DesktopTailscaleMeshConfigState {
  readonly enabled: boolean;
  readonly port: number;
  readonly customHost?: string;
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
        readonly customHost: string | null;
      }>;
    }
  | { readonly op: "invite.create" }
  | { readonly op: "invite.revoke" }
  | { readonly op: "refresh" }
  | { readonly op: "hub.join"; readonly target: string }
  | { readonly op: "hub.leaveToLocal" };

export interface DesktopTailscaleMeshBridge {
  getState(): Promise<DesktopTailscaleMeshState>;
  onState(callback: (state: DesktopTailscaleMeshState) => void): () => void;
  run(command: DesktopTailscaleMeshCommand): Promise<DesktopTailscaleMeshState>;
}

/** Returns the Electron Desktop Tailscale Mesh bridge when running inside LingerX Desktop. */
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
