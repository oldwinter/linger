import { execFile } from "node:child_process";
import net from "node:net";

import type {
  TailscaleMeshEndpoint,
  TailscaleMeshEndpointKind,
  TailscalePeerView,
  TailscaleStatusView,
} from "../../shared/tailscale-mesh.js";
import {
  discoverAddresses,
  isHostCompatibleWithListenerFamily,
  isTailscaleDnsName,
  isTailscaleIpv4,
  isTailscaleIpv6,
  type DiscoveredAddresses,
  type ListenerAddressFamily,
} from "../companion/network.js";

const DEFAULT_CLI_TIMEOUT_MS = 2_000;
const MAX_CLI_BUFFER_BYTES = 2 * 1024 * 1024;

// Standard locations where the Tailscale CLI lives across macOS (App Store /
// Standalone / Homebrew), Linux, and Windows when PATH is minimal (e.g. Finder
// or Dock launches).
function tailscaleBinaryCandidates(
  platform: NodeJS.Platform,
): readonly string[] {
  if (platform === "darwin") {
    return [
      "tailscale",
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "/opt/homebrew/bin/tailscale",
      "/usr/local/bin/tailscale",
    ];
  }
  if (platform === "win32") {
    return [
      "tailscale",
      "C:\\Program Files\\Tailscale\\tailscale.exe",
      "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
    ];
  }
  return ["tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale"];
}

export interface TailscaleProbeOptions {
  readonly discover?: () => DiscoveredAddresses;
  readonly runCli?: (
    binary: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<string>;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
}

function defaultRunCli(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(
            error instanceof Error
              ? error
              : new Error(
                  typeof error === "string" ? error : "tailscale CLI failed",
                ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function stripTrailingDot(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\.$/u, "").toLowerCase();
  return trimmed || undefined;
}

function pickTailscaleIp(ips: unknown): string | undefined {
  if (!Array.isArray(ips)) return undefined;
  let ipv6Fallback: string | undefined;
  for (const raw of ips) {
    if (typeof raw !== "string") continue;
    const ip = raw.trim();
    if (isTailscaleIpv4(ip)) return ip;
    if (!ipv6Fallback && isTailscaleIpv6(ip)) ipv6Fallback = ip.toLowerCase();
  }
  return ipv6Fallback;
}

interface RawTailscaleNode {
  readonly ID?: unknown;
  readonly HostName?: unknown;
  readonly DNSName?: unknown;
  readonly OS?: unknown;
  readonly Online?: unknown;
  readonly TailscaleIPs?: unknown;
}

interface RawTailscaleStatus {
  readonly BackendState?: unknown;
  readonly Self?: RawTailscaleNode;
  readonly CurrentTailnet?: {
    readonly Name?: unknown;
    readonly MagicDNSSuffix?: unknown;
  };
  readonly Peer?: Record<string, RawTailscaleNode>;
}

function parseNode(
  raw: RawTailscaleNode | undefined,
  fallbackId: string,
  self: boolean,
): TailscalePeerView | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const ip = pickTailscaleIp(raw.TailscaleIPs);
  if (!ip) return undefined;
  const rawDns = stripTrailingDot(raw.DNSName);
  const dnsName = rawDns && isTailscaleDnsName(rawDns) ? rawDns : undefined;
  const rawHost =
    typeof raw.HostName === "string" ? raw.HostName.trim() : undefined;
  const hostName = rawHost || dnsName?.split(".", 1)[0] || ip;
  const id =
    typeof raw.ID === "string" && raw.ID.trim() ? raw.ID.trim() : fallbackId;
  const os =
    typeof raw.OS === "string" && raw.OS.trim() ? raw.OS.trim() : undefined;
  const online = self ? true : raw.Online === true;
  return {
    id,
    hostName,
    ...(dnsName ? { dnsName } : {}),
    ip,
    ...(os ? { os } : {}),
    online,
    self,
  };
}

export function parseTailscaleStatusJson(
  stdout: string,
  interfaceAddresses: readonly string[],
): TailscaleStatusView | undefined {
  let parsed: RawTailscaleStatus;
  try {
    const json: unknown = JSON.parse(stdout);
    if (!json || typeof json !== "object" || Array.isArray(json))
      return undefined;
    parsed = json;
  } catch {
    return undefined;
  }

  const backendState =
    typeof parsed.BackendState === "string" ? parsed.BackendState : "";
  const selfNode = parseNode(parsed.Self, "self", true);
  const addressSet = new Set<string>(interfaceAddresses);
  if (Array.isArray(parsed.Self?.TailscaleIPs)) {
    for (const raw of parsed.Self.TailscaleIPs) {
      if (typeof raw !== "string") continue;
      const ip = raw.trim();
      if (isTailscaleIpv4(ip)) addressSet.add(ip);
      else if (isTailscaleIpv6(ip)) addressSet.add(ip.toLowerCase());
    }
  }
  const addresses = [...addressSet].sort((a, b) => {
    const aV4 = net.isIPv4(a) ? 0 : 1;
    const bV4 = net.isIPv4(b) ? 0 : 1;
    return aV4 - bV4 || a.localeCompare(b);
  });

  const peers: TailscalePeerView[] = [];
  if (
    parsed.Peer &&
    typeof parsed.Peer === "object" &&
    !Array.isArray(parsed.Peer)
  ) {
    for (const [key, rawPeer] of Object.entries(parsed.Peer)) {
      const peer = parseNode(rawPeer, key, false);
      if (peer) peers.push(peer);
    }
  }
  peers.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostName.localeCompare(b.hostName);
  });

  const rawTailnet =
    typeof parsed.CurrentTailnet?.Name === "string"
      ? parsed.CurrentTailnet.Name.trim()
      : undefined;
  const running =
    backendState === "Running" || (backendState === "" && addresses.length > 0);
  const selfIp = selfNode?.ip ?? addresses[0];

  return {
    cliAvailable: true,
    running,
    ...(selfIp ? { selfIp } : {}),
    ...(selfNode?.dnsName ? { dnsName: selfNode.dnsName } : {}),
    ...(rawTailnet ? { tailnetName: rawTailnet } : {}),
    addresses,
    peers,
  };
}

/**
 * Probes Tailscale status using OS network interfaces plus a best-effort
 * `tailscale status --json` invocation. Never throws: when the Tailscale CLI
 * is absent, falls back cleanly to OS-discovered Tailscale interface IPs.
 */
export async function probeTailscaleStatus(
  options: TailscaleProbeOptions = {},
): Promise<TailscaleStatusView> {
  const discovered = (options.discover ?? discoverAddresses)();
  const interfaceAddresses = discovered.tailscale;
  const runCli = options.runCli ?? defaultRunCli;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  const candidates = tailscaleBinaryCandidates(
    options.platform ?? process.platform,
  );

  for (const binary of candidates) {
    try {
      const stdout = await runCli(binary, ["status", "--json"], timeoutMs);
      const parsed = parseTailscaleStatusJson(stdout, interfaceAddresses);
      if (parsed) return parsed;
    } catch {
      // Try next binary location or fall back to interface discovery.
    }
  }

  return {
    cliAvailable: false,
    running: interfaceAddresses.length > 0,
    ...(interfaceAddresses[0] ? { selfIp: interfaceAddresses[0] } : {}),
    addresses: interfaceAddresses,
    peers: [],
  };
}

export function formatMeshUrl(
  host: string,
  port: number,
  scheme: "http" | "https" = "http",
): string {
  const formattedHost =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const isDefaultPort =
    (scheme === "http" && port === 80) || (scheme === "https" && port === 443);
  return isDefaultPort
    ? `${scheme}://${formattedHost}`
    : `${scheme}://${formattedHost}:${port}`;
}

export function buildHubReachableEndpoints(input: {
  readonly port: number;
  readonly tailscale: TailscaleStatusView;
  readonly vpnAddresses?: readonly string[];
  readonly lanAddresses?: readonly string[];
  readonly allowLan?: boolean;
  readonly customHost?: string;
  readonly listenerFamily?: ListenerAddressFamily;
}): readonly TailscaleMeshEndpoint[] {
  const endpoints: TailscaleMeshEndpoint[] = [];
  const seen = new Set<string>();
  const add = (
    host: string | undefined,
    kind: TailscaleMeshEndpointKind,
  ): void => {
    if (!host) return;
    const trimmed = host.trim();
    if (!trimmed) return;
    if (
      input.listenerFamily &&
      !isHostCompatibleWithListenerFamily(trimmed, input.listenerFamily)
    ) {
      return;
    }
    const url = formatMeshUrl(trimmed, input.port, "http");
    if (!seen.has(url)) {
      seen.add(url);
      endpoints.push({ url, kind });
    }
  };
  add(input.customHost, "custom");
  add(input.tailscale.dnsName, "tailscale");
  for (const ip of input.tailscale.addresses) {
    add(ip, "tailscale");
  }
  for (const ip of input.vpnAddresses ?? []) {
    add(ip, "vpn");
  }
  if (input.allowLan) {
    for (const ip of input.lanAddresses ?? []) {
      add(ip, "lan");
    }
  }
  return endpoints;
}

export function buildHubReachableUrls(input: {
  readonly port: number;
  readonly tailscale: TailscaleStatusView;
  readonly vpnAddresses?: readonly string[];
  readonly lanAddresses?: readonly string[];
  readonly allowLan?: boolean;
  readonly customHost?: string;
  readonly listenerFamily?: ListenerAddressFamily;
}): readonly string[] {
  return buildHubReachableEndpoints(input).map((endpoint) => endpoint.url);
}
