import net from "node:net";
import os from "node:os";

export interface DiscoveredAddresses {
  readonly lan: readonly string[];
  readonly tailscale: readonly string[];
  readonly allIps: readonly string[];
}

export interface HostValidationOptions {
  readonly peerAddress?: string;
  readonly localIps: ReadonlySet<string>;
  readonly hostname: string;
  readonly customHost?: string;
  readonly tailscaleDnsNames?: readonly string[] | ReadonlySet<string>;
}

const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

function parseIpv6FirstGroup(ip: string): number | null {
  if (!net.isIPv6(ip)) return null;
  if (ip.startsWith("::")) return 0;
  const colonIdx = ip.indexOf(":");
  if (colonIdx <= 0) return null;
  const first = ip.slice(0, colonIdx);
  if (!/^[0-9a-f]{1,4}$/iu.test(first)) return null;
  return Number.parseInt(first, 16);
}

export function isIpv6Loopback(ip: string): boolean {
  if (!net.isIPv6(ip)) return false;
  const lower = ip.toLowerCase();
  if (lower === "::1") return true;
  const [leftRaw, rightRaw] = lower.split("::");
  if (rightRaw !== undefined) {
    const left = leftRaw ? leftRaw.split(":") : [];
    const right = rightRaw ? rightRaw.split(":") : [];
    if (left.some((part) => !/^0{1,4}$/u.test(part))) return false;
    if (right.length === 0) return false;
    const last = right[right.length - 1];
    if (!last || !/^0{0,3}1$/u.test(last)) return false;
    return right.slice(0, -1).every((part) => /^0{1,4}$/u.test(part));
  }
  const groups = lower.split(":");
  if (groups.length !== 8) return false;
  const last = groups[7];
  if (!last || !/^0{0,3}1$/u.test(last)) return false;
  return groups.slice(0, 7).every((part) => /^0{1,4}$/u.test(part));
}

// Unique Local Addresses: fc00::/7 (first 16-bit group 0xfc00..0xfdff).
export function isIpv6Ula(ip: string): boolean {
  const first = parseIpv6FirstGroup(ip);
  return first !== null && (first & 0xfe00) === 0xfc00;
}

// Link-local unicast: fe80::/10 (first 16-bit group 0xfe80..0xfebf).
export function isIpv6LinkLocal(ip: string): boolean {
  const first = parseIpv6FirstGroup(ip);
  return first !== null && (first & 0xffc0) === 0xfe80;
}

export function isValidDnsName(value: string): boolean {
  if (!value || value.length > 253) return false;
  const trimmed = value.endsWith(".") ? value.slice(0, -1) : value;
  if (!trimmed) return false;
  return trimmed.split(".").every((label) => DNS_LABEL_PATTERN.test(label));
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
  "tun",
  "tap",
  "awdl",
  "llw",
  "bridge",
  "br-",
  "anpi",
  "docker",
  "veth",
  "virbr",
  "vmnet",
  "vmenet",
  "vboxnet",
  "cni",
  "podman",
  "tailscale",
  "wg",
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
  if (!isIpv6Ula(ip)) return false;
  return !isTailscaleIpv6(ip);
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
  return isIpv6Loopback(ip) || isIpv6LinkLocal(ip);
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

export function extractHostName(rawHost: string | undefined): string | null {
  if (!rawHost) return null;
  if (CONTROL_CHAR_PATTERN.test(rawHost)) return null;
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
    if (!hostPart) return null;
    return net.isIPv4(hostPart) || isValidDnsName(hostPart) ? hostPart : null;
  }

  const lower = trimmed.toLowerCase();
  return net.isIPv4(lower) || isValidDnsName(lower) ? lower : null;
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
  if (!raw || CONTROL_CHAR_PATTERN.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (net.isIPv6(trimmed)) {
    return trimmed.toLowerCase();
  }
  const extracted = extractHostName(trimmed);
  return extracted ?? undefined;
}

export function isLoopbackHost(host: string): boolean {
  const bare = host.toLowerCase().replace(/^\[|\]$|\.$/gu, "");
  return (
    bare === "localhost" ||
    (net.isIPv4(bare) && isIpv4Loopback(bare)) ||
    isIpv6Loopback(bare) ||
    (bare.startsWith("::ffff:") && isIpv4Loopback(bare.slice(7)))
  );
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  options: HostValidationOptions,
): boolean {
  const host = extractHostName(hostHeader);
  if (!host) return false;

  const bareHost = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!bareHost) return false;

  // A loopback address in the interface list or custom host configuration
  // must never make a loopback Host valid for a remote socket.
  if (isLoopbackHost(bareHost)) {
    return isLoopbackHost(options.peerAddress ?? "");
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

  if (options.tailscaleDnsNames) {
    for (const rawTsName of options.tailscaleDnsNames) {
      const normalized = rawTsName.trim().toLowerCase().replace(/\.$/u, "");
      if (
        normalized &&
        isTailscaleDnsName(normalized) &&
        bareHost === normalized
      ) {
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
