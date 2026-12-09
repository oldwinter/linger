import net from "node:net";
import os from "node:os";

export interface DiscoveredAddresses {
  readonly lan: readonly string[];
  readonly tailscale: readonly string[];
  readonly allIps: readonly string[];
}

export interface HostValidationOptions {
  readonly localIps: ReadonlySet<string>;
  readonly hostname: string;
  readonly customHost?: string;
}

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
// Rejects C0 controls (\x00-\x1f), DEL (\x7f), and C1 controls (\x80-\x9f).
// eslint-disable-next-line no-control-regex
const HOST_CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f-\x9f]/u;

export function hasHostControlChars(value: string): boolean {
  return HOST_CONTROL_CHAR_PATTERN.test(value);
}

export function isValidDnsName(value: string): boolean {
  if (!value || value.length > 253) return false;
  const trimmed = value.endsWith(".") ? value.slice(0, -1) : value;
  if (!trimmed) return false;
  return trimmed.split(".").every((label) => DNS_LABEL_PATTERN.test(label));
}

function parseIpv6FirstHextet(ip: string): number | undefined {
  if (!net.isIPv6(ip)) return undefined;
  const lower = ip.toLowerCase();
  if (lower.startsWith("::")) return 0;
  const first = lower.split(":", 1)[0];
  if (!first || !/^[0-9a-f]{1,4}$/u.test(first)) return undefined;
  return Number.parseInt(first, 16);
}

// IPv6 Unique Local Addresses (`fc00::/7`: first 16-bit group `0xfc00`–`0xfdff`).
export function isIpv6Ula(ip: string): boolean {
  const first = parseIpv6FirstHextet(ip);
  return first !== undefined && first >= 0xfc00 && first <= 0xfdff;
}

// IPv6 Link-Local Unicast (`fe80::/10`: first 16-bit group `0xfe80`–`0xfebf`).
export function isIpv6LinkLocal(ip: string): boolean {
  const first = parseIpv6FirstHextet(ip);
  return first !== undefined && first >= 0xfe80 && first <= 0xfebf;
}

export function isIpv4Loopback(ip: string): boolean {
  return ip.startsWith("127.");
}

export function isIpv4LinkLocal(ip: string): boolean {
  return ip.startsWith("169.254.");
}

// RFC 2544 benchmark range (198.18.0.0/15), commonly used by macOS TUN proxies
// (FlClash, Clash/Mihomo, Surge) as local fake-IP addresses.
export function isBenchmarkOrProxyTunIpv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 198 && (second === 18 || second === 19);
}

const VIRTUAL_NON_LAN_PREFIXES = [
  "utun",
  "awdl",
  "llw",
  "bridge",
  "anpi",
  "docker",
  "veth",
  "virbr",
  "vmnet",
] as const;

export function isVirtualOrNonLanInterface(name: string): boolean {
  const lower = name.toLowerCase();
  return VIRTUAL_NON_LAN_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

// Tailscale IPv4 uses RFC 6598 CGNAT space: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255).
export function isTailscaleIpv4(ip: string): boolean {
  if (net.isIPv4(ip) === false) return false;
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 100 && second >= 64 && second <= 127;
}

// Tailscale IPv6 uses fd7a:115c:a1e0::/48.
export function isTailscaleIpv6(ip: string): boolean {
  if (net.isIPv6(ip) === false) return false;
  return ip.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

// Tailscale MagicDNS names have the form `<host>.<tailnet>.ts.net`.
export function isTailscaleDnsName(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  if (!bare.endsWith(".ts.net") || !isValidDnsName(bare)) return false;
  const labels = bare.slice(0, -".ts.net".length).split(".");
  return labels.length >= 2 && labels.every((label) => label.length > 0);
}

// Matches Tailscale WireGuard overlay addresses (RFC 6598 CGNAT IPv4,
// Tailscale ULA IPv6, or Tailscale MagicDNS `<host>.<tailnet>.ts.net`).
export function isTailscaleHost(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  return (
    isTailscaleIpv4(bare) || isTailscaleIpv6(bare) || isTailscaleDnsName(bare)
  );
}

export function isRfc1918Ipv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const parts = ip.split(".");
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return (
    first === 10 ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31)
  );
}

// Private LAN IPv6 Unique Local Addresses (`fc00::/7`), excluding Tailscale's
// `fd7a:115c:a1e0::/48` overlay prefix which is matched by `isTailscaleIpv6`.
export function isPrivateLanIpv6(ip: string): boolean {
  if (!net.isIPv6(ip)) return false;
  const lower = ip.toLowerCase();
  if (isTailscaleIpv6(lower)) return false;
  return isIpv6Ula(lower);
}

// Multicast DNS local hostnames (`<host>.local`).
export function isLocalMdnsName(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  if (!bare.endsWith(".local") || !isValidDnsName(bare)) return false;
  const labels = bare.slice(0, -".local".length).split(".");
  return labels.length >= 1 && labels.every((label) => label.length > 0);
}

// Matches private LAN addresses (RFC 1918 IPv4, IPv6 ULA excluding Tailscale,
// or mDNS `<host>.local` names). Excludes public internet hosts and proxy
// fake-IP ranges (198.18.0.0/15).
export function isPrivateLanHost(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  return isRfc1918Ipv4(bare) || isPrivateLanIpv6(bare) || isLocalMdnsName(bare);
}

export function isMeshReachableHost(hostname: string): boolean {
  return isTailscaleHost(hostname) || isPrivateLanHost(hostname);
}

function isIpv6LinkLocalOrLoopback(ip: string): boolean {
  const lower = ip.toLowerCase();
  return lower === "::1" || isIpv6LinkLocal(lower);
}

function lanPriority(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  if (isRfc1918Ipv4(ip)) return 2;
  return 3;
}

export function discoverAddresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): DiscoveredAddresses {
  const lanSet = new Set<string>();
  const tailscaleSet = new Set<string>();
  const allSet = new Set<string>(["127.0.0.1", "::1"]);

  for (const [ifName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    const virtualNonLan = isVirtualOrNonLanInterface(ifName);
    for (const info of entries) {
      const address = info.address.split("%", 1)[0] ?? "";
      if (!address) continue;
      const lower = address.toLowerCase();
      allSet.add(lower);
      if (info.internal) continue;

      if (info.family === "IPv4") {
        if (isIpv4Loopback(address) || isIpv4LinkLocal(address)) continue;
        if (isTailscaleIpv4(address)) {
          tailscaleSet.add(address);
        } else if (!virtualNonLan && !isBenchmarkOrProxyTunIpv4(address)) {
          lanSet.add(address);
        }
      } else if (info.family === "IPv6") {
        if (isIpv6LinkLocalOrLoopback(lower)) continue;
        if (isTailscaleIpv6(lower)) {
          tailscaleSet.add(lower);
        }
      }
    }
  }

  const lan = [...lanSet].sort(
    (a, b) => lanPriority(a) - lanPriority(b) || a.localeCompare(b),
  );
  const tailscale = [...tailscaleSet].sort((a, b) => {
    const aV4 = net.isIPv4(a) ? 0 : 1;
    const bV4 = net.isIPv4(b) ? 0 : 1;
    return aV4 - bV4 || a.localeCompare(b);
  });
  const allIps = [...allSet].sort();

  return { lan, tailscale, allIps };
}

function isValidHostToken(host: string): boolean {
  return net.isIPv4(host) || isValidDnsName(host);
}

export function extractHostName(rawHost: string | undefined): string | null {
  if (!rawHost || hasHostControlChars(rawHost)) return null;
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (/[\s/@\\?#,]/u.test(trimmed)) return null;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return null;
    const ipv6 = trimmed.slice(1, closeIdx);
    if (!net.isIPv6(ipv6)) return null;
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!isValidPortSuffix(rest)) return null;
    }
    return ipv6.toLowerCase();
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    // Unbracketed IPv6 has multiple colons and is invalid in Host headers.
    if (trimmed.indexOf(":", colonIdx + 1) !== -1) return null;
    const portSuffix = trimmed.slice(colonIdx);
    if (!isValidPortSuffix(portSuffix)) return null;
    const hostPart = trimmed.slice(0, colonIdx).toLowerCase();
    return hostPart && isValidHostToken(hostPart) ? hostPart : null;
  }

  const hostPart = trimmed.toLowerCase();
  return isValidHostToken(hostPart) ? hostPart : null;
}

function isValidPortSuffix(suffix: string): boolean {
  if (!suffix.startsWith(":")) return false;
  const portStr = suffix.slice(1);
  if (!/^\d{1,5}$/u.test(portStr)) return false;
  const port = Number(portStr);
  return port >= 1 && port <= 65535;
}

export function normalizeCustomHost(
  raw: string | undefined,
): string | undefined {
  if (!raw || hasHostControlChars(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260) return undefined;
  if (net.isIPv6(trimmed)) {
    return trimmed.toLowerCase();
  }
  const extracted = extractHostName(trimmed);
  if (!extracted) return undefined;
  const bare = extracted.endsWith(".") ? extracted.slice(0, -1) : extracted;
  return bare || undefined;
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  options: HostValidationOptions,
): boolean {
  const host = extractHostName(hostHeader);
  if (!host) return false;

  const bareHost = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!bareHost) return false;

  if (
    bareHost === "localhost" ||
    bareHost === "127.0.0.1" ||
    bareHost === "::1"
  ) {
    return true;
  }

  if (options.localIps.has(bareHost)) {
    return true;
  }

  const machineHost = options.hostname.trim().toLowerCase().replace(/\.$/u, "");
  if (machineHost) {
    const shortHost = machineHost.replace(/\.local$/u, "");
    if (bareHost === machineHost || bareHost === shortHost) {
      return true;
    }
    if (shortHost && bareHost === `${shortHost}.local`) {
      return true;
    }
    if (shortHost && bareHost.endsWith(".ts.net") && isValidDnsName(bareHost)) {
      const labels = bareHost.slice(0, -".ts.net".length).split(".");
      if (labels.length >= 2 && labels[0] === shortHost) {
        return true;
      }
    }
  }

  if (options.customHost) {
    const normalizedCustom = normalizeCustomHost(options.customHost);
    if (normalizedCustom && bareHost === normalizedCustom.replace(/\.$/u, "")) {
      return true;
    }
  }

  return false;
}
