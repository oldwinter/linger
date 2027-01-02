// Typed bridge adapter for window.lingerDesktop.tailscaleMesh (LAN & Tailscale
// Multi-Device Hub-and-Spoke networking). Absent in browsers and older desktop
// builds; callers fall back gracefully.

import type { Message } from "@/i18n/messages";

import { tailscaleMeshMessages as m } from "./tailscale-mesh.messages";

export interface DesktopTailscaleMeshConfigState {
  readonly enabled: boolean;
  readonly port: number;
  readonly allowLan?: boolean;
  readonly customHost?: string;
}

export type DesktopTailscaleMeshEndpointKind =
  | "custom"
  | "tailscale"
  | "vpn"
  | "lan";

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
  readonly vpnAddresses?: readonly string[];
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

export const DEFAULT_MESH_PORT = 48220;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is string =>
      typeof entry === "string" && entry.trim().length > 0,
  );
}

function normalizeEndpointKind(
  value: unknown,
): DesktopTailscaleMeshEndpointKind | null {
  if (
    value === "custom" ||
    value === "tailscale" ||
    value === "vpn" ||
    value === "lan"
  ) {
    return value;
  }
  return null;
}

function normalizePeer(raw: unknown): DesktopTailscalePeerView | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const hostName = typeof raw.hostName === "string" ? raw.hostName.trim() : "";
  const ip = typeof raw.ip === "string" ? raw.ip.trim() : "";
  const dnsName =
    typeof raw.dnsName === "string" && raw.dnsName.trim()
      ? raw.dnsName.trim()
      : undefined;
  if (!id) return null;
  return {
    id,
    hostName: hostName || dnsName || ip || id,
    ...(dnsName ? { dnsName } : {}),
    ip,
    ...(typeof raw.os === "string" && raw.os.trim()
      ? { os: raw.os.trim() }
      : {}),
    online: raw.online === true,
    self: raw.self === true,
  };
}

/**
 * Normalizes a bridge payload from `window.lingerDesktop.tailscaleMesh` so
 * partial or malformed nested fields (`hubUrls`, `tailscale`, `config`,
 * `invite`) never throw inside Settings › Computers components.
 */
export function normalizeDesktopTailscaleMeshState(
  raw: unknown,
): DesktopTailscaleMeshState | null {
  if (!isRecord(raw)) return null;
  const mode: DesktopTailscaleMeshMode =
    raw.mode === "local_hub" ||
    raw.mode === "remote_spoke" ||
    raw.mode === "unconfigured"
      ? raw.mode
      : "unconfigured";

  const rawTailscale = isRecord(raw.tailscale) ? raw.tailscale : {};
  const peers = Array.isArray(rawTailscale.peers)
    ? rawTailscale.peers
        .map((peer) => normalizePeer(peer))
        .filter((peer): peer is DesktopTailscalePeerView => peer !== null)
    : [];

  const rawConfig = isRecord(raw.config) ? raw.config : {};
  const rawPort =
    typeof rawConfig.port === "number" &&
    Number.isInteger(rawConfig.port) &&
    rawConfig.port >= 1024 &&
    rawConfig.port <= 65535
      ? rawConfig.port
      : DEFAULT_MESH_PORT;

  const rawEndpoints = Array.isArray(raw.hubEndpoints)
    ? raw.hubEndpoints
        .map((entry): DesktopTailscaleMeshEndpoint | null => {
          if (!isRecord(entry) || typeof entry.url !== "string") return null;
          const url = entry.url.trim();
          const kind = normalizeEndpointKind(entry.kind);
          if (!url || !kind) return null;
          return { url, kind };
        })
        .filter(
          (entry): entry is DesktopTailscaleMeshEndpoint => entry !== null,
        )
    : undefined;

  let invite: DesktopTailscaleMeshInviteState | undefined;
  if (
    isRecord(raw.invite) &&
    typeof raw.invite.inviteToken === "string" &&
    raw.invite.inviteToken.trim() &&
    typeof raw.invite.hubUrl === "string" &&
    raw.invite.hubUrl.trim() &&
    typeof raw.invite.expiresAt === "number" &&
    Number.isFinite(raw.invite.expiresAt)
  ) {
    invite = {
      inviteToken: raw.invite.inviteToken.trim(),
      hubUrl: raw.invite.hubUrl.trim(),
      expiresAt: raw.invite.expiresAt,
    };
  }

  return {
    mode,
    hubRunning: raw.hubRunning === true,
    ...(typeof raw.hubListenPort === "number" &&
    Number.isFinite(raw.hubListenPort)
      ? { hubListenPort: raw.hubListenPort }
      : {}),
    ...(typeof raw.hubError === "string" && raw.hubError.trim()
      ? { hubError: raw.hubError }
      : {}),
    hubUrls: normalizeStringArray(raw.hubUrls),
    ...(rawEndpoints ? { hubEndpoints: rawEndpoints } : {}),
    ...(Array.isArray(raw.lanAddresses)
      ? { lanAddresses: normalizeStringArray(raw.lanAddresses) }
      : {}),
    ...(Array.isArray(raw.vpnAddresses)
      ? { vpnAddresses: normalizeStringArray(raw.vpnAddresses) }
      : {}),
    ...(typeof raw.currentServerUrl === "string" && raw.currentServerUrl.trim()
      ? { currentServerUrl: raw.currentServerUrl }
      : {}),
    hostName: typeof raw.hostName === "string" ? raw.hostName : "",
    hasLocalInstance: raw.hasLocalInstance === true,
    tailscale: {
      cliAvailable: rawTailscale.cliAvailable === true,
      running: rawTailscale.running === true,
      ...(typeof rawTailscale.selfIp === "string" && rawTailscale.selfIp.trim()
        ? { selfIp: rawTailscale.selfIp.trim() }
        : {}),
      ...(typeof rawTailscale.dnsName === "string" &&
      rawTailscale.dnsName.trim()
        ? { dnsName: rawTailscale.dnsName.trim() }
        : {}),
      ...(typeof rawTailscale.tailnetName === "string" &&
      rawTailscale.tailnetName.trim()
        ? { tailnetName: rawTailscale.tailnetName.trim() }
        : {}),
      addresses: normalizeStringArray(rawTailscale.addresses),
      peers,
    },
    config: {
      enabled: rawConfig.enabled === true,
      port: rawPort,
      ...(typeof rawConfig.allowLan === "boolean"
        ? { allowLan: rawConfig.allowLan }
        : {}),
      ...(typeof rawConfig.customHost === "string" &&
      rawConfig.customHost.trim()
        ? { customHost: rawConfig.customHost.trim() }
        : {}),
    },
    ...(invite ? { invite } : {}),
    activeConnections:
      typeof raw.activeConnections === "number" &&
      Number.isFinite(raw.activeConnections) &&
      raw.activeConnections >= 0
        ? Math.trunc(raw.activeConnections)
        : 0,
  };
}

/**
 * Builds a valid HTTP Hub candidate URL from a discovered Tailscale peer,
 * falling back from blank MagicDNS names to the peer's IP and bracketing IPv6
 * literals (`http://[fd7a:...]:48220`). Returns `null` when neither host nor
 * IP is available.
 */
export function buildMeshPeerCandidateUrl(
  peer: Pick<DesktopTailscalePeerView, "dnsName" | "ip">,
  port?: number,
): string | null {
  const dns = typeof peer.dnsName === "string" ? peer.dnsName.trim() : "";
  const ip = typeof peer.ip === "string" ? peer.ip.trim() : "";
  const candidateHost = dns || ip;
  if (!candidateHost) return null;
  const formattedHost =
    candidateHost.includes(":") && !candidateHost.startsWith("[")
      ? `[${candidateHost}]`
      : candidateHost;
  const effectivePort =
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
      ? port
      : DEFAULT_MESH_PORT;
  return `http://${formattedHost}:${effectivePort}`;
}

/**
 * Returns structured Hub endpoints with LAN / Tailscale / Custom classification,
 * gracefully deriving kinds from `hubUrls` on older Desktop builds.
 */
export function resolveMeshEndpoints(
  state: DesktopTailscaleMeshState,
): readonly DesktopTailscaleMeshEndpoint[] {
  if (Array.isArray(state.hubEndpoints) && state.hubEndpoints.length > 0) {
    return state.hubEndpoints;
  }
  const urls = Array.isArray(state.hubUrls) ? state.hubUrls : [];
  const customHost = state.config?.customHost;
  return urls.map((url) => ({
    url,
    kind: classifyFallbackEndpointKind(url, customHost),
  }));
}

/** Whether LAN peer connections are currently enabled on this Hub. */
export function meshAllowsLan(state: DesktopTailscaleMeshState): boolean {
  return state.config?.allowLan === true;
}

const TAILSCALE_MESH_ERROR_CODES: Record<string, Message<string>> = {
  INVALID_PORT: m.invalidPort,
  JOIN_TARGET_REQUIRED: m.joinTargetRequired,
  MESH_LOAD_FAILED: m.loadFailed,
  MESH_ACTION_FAILED: m.actionFailed,
};

function readMeshErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.code === "string" && error.code.trim()
    ? error.code.trim()
    : undefined;
}

/**
 * Maps an Electron IPC or bridge error to a localized message via a strict
 * structured error-code allowlist so raw `error.message` strings (host paths,
 * loopback URLs, Bearer tokens, or Electron IPC prefixes) never reach UI alerts.
 */
export function resolveTailscaleMeshError(
  error: unknown,
  fallback: "load" | "action",
): Message<string> {
  const code = readMeshErrorCode(error);
  if (code && Object.hasOwn(TAILSCALE_MESH_ERROR_CODES, code)) {
    return TAILSCALE_MESH_ERROR_CODES[code]!;
  }
  return fallback === "load" ? m.loadFailed : m.actionFailed;
}

export function resolveTailscaleMeshHubError(
  hubError: unknown,
): Message<string> {
  if (
    typeof hubError === "string" &&
    Object.hasOwn(TAILSCALE_MESH_ERROR_CODES, hubError.trim())
  ) {
    return TAILSCALE_MESH_ERROR_CODES[hubError.trim()]!;
  }
  return m.actionFailed;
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
