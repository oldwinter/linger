// Typed IPC contract for Multi-Device Mesh (LAN & Tailscale Hub-and-Spoke
// networking) shared between the Desktop main process, preload bridge, and Web UI.

export const DEFAULT_TAILSCALE_MESH_PORT = 48220;

export interface TailscaleMeshConfigState {
  readonly enabled: boolean;
  readonly port: number;
  readonly allowLan: boolean;
  readonly customHost?: string;
}

export type TailscaleMeshEndpointKind = "custom" | "tailscale" | "vpn" | "lan";

export interface TailscaleMeshEndpoint {
  readonly url: string;
  readonly kind: TailscaleMeshEndpointKind;
}

export interface TailscalePeerView {
  readonly id: string;
  readonly hostName: string;
  readonly dnsName?: string;
  readonly ip: string;
  readonly os?: string;
  readonly online: boolean;
  readonly self: boolean;
}

export interface TailscaleStatusView {
  readonly cliAvailable: boolean;
  readonly running: boolean;
  readonly selfIp?: string;
  readonly dnsName?: string;
  readonly tailnetName?: string;
  readonly addresses: readonly string[];
  readonly peers: readonly TailscalePeerView[];
}

export interface TailscaleMeshInviteState {
  readonly inviteToken: string;
  readonly hubUrl: string;
  readonly expiresAt: number;
}

export type TailscaleMeshMode = "local_hub" | "remote_spoke" | "unconfigured";

export interface TailscaleMeshState {
  readonly mode: TailscaleMeshMode;
  readonly hubRunning: boolean;
  readonly hubListenPort?: number;
  readonly hubError?: string;
  readonly hubUrls: readonly string[];
  readonly hubEndpoints: readonly TailscaleMeshEndpoint[];
  readonly lanAddresses: readonly string[];
  readonly vpnAddresses?: readonly string[];
  readonly currentServerUrl?: string;
  readonly hostName: string;
  readonly hasLocalInstance: boolean;
  readonly tailscale: TailscaleStatusView;
  readonly config: TailscaleMeshConfigState;
  readonly invite?: TailscaleMeshInviteState;
  readonly activeConnections: number;
}

export type TailscaleMeshCommand =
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

export interface DesktopTailscaleMeshApi {
  getState(): Promise<TailscaleMeshState>;
  onState(callback: (state: TailscaleMeshState) => void): () => void;
  run(command: TailscaleMeshCommand): Promise<TailscaleMeshState>;
}
