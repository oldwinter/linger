// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)
import net from "node:net";
import os from "node:os";

export const MAX_MANUAL_VIRTUAL_NET_HOSTS = 8;

export type DirectAddrBucket = "excluded" | "lan" | "tailscale" | "vpn";

export interface InterfaceAddrEntry {
  readonly name: string;
  readonly address: string;
  readonly prefixBits: number;
  readonly internal?: boolean;
}

export interface DirectAddressClassification {
  readonly lan: readonly string[];
  readonly tailscale: readonly string[];
  readonly vpn: readonly string[];
  readonly excluded: readonly string[];
}

export interface DiscoveredAddresses {
  readonly lan: readonly string[];
  readonly lanCidrs?: readonly string[];
  readonly tailscale: readonly string[];
  readonly autoTailscale?: readonly string[];
  readonly vpn?: readonly string[];
  readonly autoVpn?: readonly string[];
  readonly vpnCidrs?: readonly string[];
  readonly allIps: readonly string[];
}

export interface DiscoveredAddressesResult extends DiscoveredAddresses {
  readonly lanCidrs: readonly string[];
  readonly autoTailscale: readonly string[];
  readonly vpn: readonly string[];
  readonly autoVpn: readonly string[];
  readonly vpnCidrs: readonly string[];
}

export interface DiscoverAddressesOptions {
  readonly manualVirtualNetHosts?: readonly string[];
}

export interface HostValidationOptions {
  readonly peerAddress?: string;
  readonly localIps: ReadonlySet<string>;
  readonly hostname: string;
  readonly customHost?: string;
  readonly tailscaleDnsNames?: readonly string[] | ReadonlySet<string>;
  readonly manualVirtualNetHosts?: readonly string[];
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

const EXCLUDED_VIRTUAL_ADAPTER_RE =
  /vmware|vmnet|vmenet|virtualbox|vboxnet|vethernet|hyper-v|wsl|docker|^br-|^veth|virbr|^lxc|^lxd|podman|cni|flannel|mihomo|clash|^bridge|parallels|vnic|npcap|^awdl|^llw|^anpi|^tailscale/iu;
const MESH_VIRTUAL_LAN_ADAPTER_RE =
  /easytier|^et_|zerotier|^zt|^feth\d|netbird|^wt\d|nebula/iu;
const TUNNEL_VIRTUAL_LAN_ADAPTER_RE = /wireguard|^wg\d|^tun|^tap|^utun/iu;
const MANUAL_VIRTUAL_NET_HOST_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u;
const NUMERIC_LABELS_ONLY_RE = /^[0-9.]+$/u;

export function isExcludedVirtualAdapter(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && EXCLUDED_VIRTUAL_ADAPTER_RE.test(trimmed);
}

export function isMeshVirtualLanAdapter(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && MESH_VIRTUAL_LAN_ADAPTER_RE.test(trimmed);
}

export function isTunnelVirtualLanAdapter(name: string): boolean {
  const trimmed = name.trim();
  return trimmed.length > 0 && TUNNEL_VIRTUAL_LAN_ADAPTER_RE.test(trimmed);
}

export function isVirtualOrNonLanInterface(name: string): boolean {
  return (
    isExcludedVirtualAdapter(name) ||
    isMeshVirtualLanAdapter(name) ||
    isTunnelVirtualLanAdapter(name)
  );
}

export function parseIpv4PrefixBits(
  cidr: string | null | undefined,
  netmask?: string,
): number {
  if (typeof cidr === "string") {
    const slashIdx = cidr.lastIndexOf("/");
    if (slashIdx !== -1) {
      const rawBits = cidr.slice(slashIdx + 1).trim();
      if (/^\d{1,2}$/u.test(rawBits)) {
        const bits = Number(rawBits);
        if (bits >= 0 && bits <= 32) return bits;
      }
    }
  }
  if (typeof netmask === "string" && net.isIPv4(netmask)) {
    const parts = netmask.split(".").map(Number);
    const mask =
      ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>>
      0;
    let bits = 0;
    let seenZero = false;
    for (let i = 31; i >= 0; i -= 1) {
      const one = ((mask >>> i) & 1) === 1;
      if (one) {
        if (seenZero) return 0;
        bits += 1;
      } else {
        seenZero = true;
      }
    }
    return bits;
  }
  return 0;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function classifyInterfaceEntry(entry: InterfaceAddrEntry): {
  readonly bucket: DirectAddrBucket;
  readonly isMesh: boolean;
  readonly canonicalIp: string;
} {
  const canonicalIp = entry.address.trim();
  if (!net.isIPv4(canonicalIp)) {
    return { bucket: "excluded", isMesh: false, canonicalIp: "" };
  }
  if (
    entry.internal === true ||
    isIpv4Loopback(canonicalIp) ||
    isIpv4LinkLocal(canonicalIp) ||
    isBenchmarkOrProxyTunIpv4(canonicalIp)
  ) {
    return { bucket: "excluded", isMesh: false, canonicalIp };
  }
  if (isTailscaleIpv4(canonicalIp)) {
    return { bucket: "tailscale", isMesh: false, canonicalIp };
  }
  if (!isRfc1918Ipv4(canonicalIp)) {
    return { bucket: "excluded", isMesh: false, canonicalIp };
  }
  if (isExcludedVirtualAdapter(entry.name)) {
    return { bucket: "excluded", isMesh: false, canonicalIp };
  }
  if (isMeshVirtualLanAdapter(entry.name)) {
    return { bucket: "vpn", isMesh: true, canonicalIp };
  }
  if (isTunnelVirtualLanAdapter(entry.name)) {
    if (entry.prefixBits >= 1 && entry.prefixBits <= 24) {
      return { bucket: "vpn", isMesh: false, canonicalIp };
    }
    return { bucket: "excluded", isMesh: false, canonicalIp };
  }
  return { bucket: "lan", isMesh: false, canonicalIp };
}

export function classifyInterfaceEntries(
  entries: readonly InterfaceAddrEntry[],
): DirectAddressClassification {
  const lanSet = new Set<string>();
  const tailscaleSet = new Set<string>();
  const vpnPriority = new Map<string, number>();
  const excludedSet = new Set<string>();

  for (const entry of entries) {
    const { bucket, isMesh, canonicalIp } = classifyInterfaceEntry(entry);
    if (!canonicalIp) continue;
    if (bucket === "lan") {
      lanSet.add(canonicalIp);
    } else if (bucket === "tailscale") {
      tailscaleSet.add(canonicalIp);
    } else if (bucket === "vpn") {
      const prio = isMesh ? 0 : 1;
      const prev = vpnPriority.get(canonicalIp);
      if (prev === undefined || prio < prev) {
        vpnPriority.set(canonicalIp, prio);
      }
    } else {
      excludedSet.add(canonicalIp);
    }
  }

  for (const ip of lanSet) {
    vpnPriority.delete(ip);
    excludedSet.delete(ip);
  }
  for (const ip of tailscaleSet) {
    vpnPriority.delete(ip);
    excludedSet.delete(ip);
  }
  for (const ip of vpnPriority.keys()) {
    excludedSet.delete(ip);
  }

  const lan = [...lanSet].sort(
    (a, b) => lanPriority(a) - lanPriority(b) || compareAscii(a, b),
  );
  const tailscale = [...tailscaleSet].sort(compareAscii);
  const vpn = [...vpnPriority.keys()].sort(
    (a, b) =>
      (vpnPriority.get(a) ?? 1) - (vpnPriority.get(b) ?? 1) ||
      compareAscii(a, b),
  );
  const excluded = [...excludedSet].sort(compareAscii);

  return { lan, tailscale, vpn, excluded };
}

function ipv4ToUint32(ip: string): number | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map(Number);
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return (
    ((octets[0]! << 24) |
      (octets[1]! << 16) |
      (octets[2]! << 8) |
      octets[3]!) >>>
    0
  );
}

function uint32ToIpv4(num: number): string {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join(".");
}

function parseIpv4Cidr(cidr: string): {
  readonly network: number;
  readonly mask: number;
  readonly prefixBits: number;
} | null {
  const slashIdx = cidr.lastIndexOf("/");
  if (slashIdx <= 0) return null;
  const baseIp = cidr.slice(0, slashIdx).trim();
  const rawBits = cidr.slice(slashIdx + 1).trim();
  if (!/^\d{1,2}$/u.test(rawBits)) return null;
  const prefixBits = Number(rawBits);
  if (prefixBits < 1 || prefixBits > 32) return null;
  const baseNum = ipv4ToUint32(baseIp);
  if (baseNum === null) return null;
  const mask = prefixBits === 32 ? 0xffffffff : (~0 << (32 - prefixBits)) >>> 0;
  return { network: (baseNum & mask) >>> 0, mask, prefixBits };
}

function normalizeIpv4Cidr(ip: string, prefixBits: number): string | null {
  if (!Number.isInteger(prefixBits) || prefixBits < 1 || prefixBits > 32) {
    return null;
  }
  const num = ipv4ToUint32(ip);
  if (num === null) return null;
  const mask = prefixBits === 32 ? 0xffffffff : (~0 << (32 - prefixBits)) >>> 0;
  return `${uint32ToIpv4((num & mask) >>> 0)}/${prefixBits}`;
}

export function isIpv4InCidr(ip: string, cidr: string): boolean {
  const parsed = parseIpv4Cidr(cidr);
  if (!parsed) return false;
  const ipNum = ipv4ToUint32(ip);
  if (ipNum === null) return false;
  return (ipNum & parsed.mask) >>> 0 === parsed.network;
}

// Reports whether two IPv4 CIDR networks intersect (either contains or equals
// the other). Rejects invalid or `/0` CIDRs as non-overlapping.
export function ipv4CidrsOverlap(cidrA: string, cidrB: string): boolean {
  const a = parseIpv4Cidr(cidrA);
  const b = parseIpv4Cidr(cidrB);
  if (!a || !b) return false;
  const broaderMask = a.prefixBits <= b.prefixBits ? a.mask : b.mask;
  return (a.network & broaderMask) >>> 0 === (b.network & broaderMask) >>> 0;
}

function isReservedManualIpv4(ip: string): boolean {
  if (
    isIpv4Loopback(ip) ||
    isIpv4LinkLocal(ip) ||
    isBenchmarkOrProxyTunIpv4(ip) ||
    ip === "0.0.0.0" ||
    ip === "255.255.255.255"
  ) {
    return true;
  }
  const first = Number(ip.split(".")[0]);
  return first === 0 || first >= 224;
}

export function validateManualVirtualNetHost(raw: string): string | null {
  if (CONTROL_CHAR_PATTERN.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 253) return null;
  if (!MANUAL_VIRTUAL_NET_HOST_RE.test(trimmed)) return null;
  if (trimmed.includes("..")) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return null;
  if (NUMERIC_LABELS_ONLY_RE.test(lower)) {
    if (!net.isIPv4(lower) || isReservedManualIpv4(lower)) return null;
    return lower;
  }
  const labels = lower.split(".");
  if (
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        label.startsWith("-") ||
        label.endsWith("-"),
    )
  ) {
    return null;
  }
  return lower;
}

export type ParseManualVirtualNetHostsResult =
  | { readonly ok: true; readonly hosts: readonly string[] }
  | {
      readonly ok: false;
      readonly code: "INVALID_HOST" | "TOO_MANY_HOSTS";
      readonly invalidValue?: string;
    };

export function validateManualVirtualNetHosts(
  rawHosts: readonly string[],
): ParseManualVirtualNetHostsResult {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawHosts) {
    if (CONTROL_CHAR_PATTERN.test(item)) {
      return { ok: false, code: "INVALID_HOST", invalidValue: item };
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    const valid = validateManualVirtualNetHost(trimmed);
    if (!valid) {
      return { ok: false, code: "INVALID_HOST", invalidValue: trimmed };
    }
    if (seen.has(valid)) continue;
    if (out.length >= MAX_MANUAL_VIRTUAL_NET_HOSTS) {
      return { ok: false, code: "TOO_MANY_HOSTS" };
    }
    seen.add(valid);
    out.push(valid);
  }
  return { ok: true, hosts: out };
}

export function parseManualVirtualNetHosts(
  rawInput: string,
): ParseManualVirtualNetHostsResult {
  const tokens = rawInput
    .split(/[\s,\uff0c]+/u)
    .map((token) => token.trim())
    .filter(Boolean);
  return validateManualVirtualNetHosts(tokens);
}

export function mergeManualVirtualNetHosts(
  buckets: {
    readonly lan: readonly string[];
    readonly tailscale: readonly string[];
    readonly vpn: readonly string[];
  },
  manualHosts: readonly string[],
): {
  readonly lan: readonly string[];
  readonly tailscale: readonly string[];
  readonly vpn: readonly string[];
} {
  const lanSet = new Set(buckets.lan);
  const manualTailscale: string[] = [];
  const manualVpn: string[] = [];
  for (const raw of manualHosts) {
    const valid = validateManualVirtualNetHost(raw);
    if (!valid) continue;
    if (isTailscaleIpv4(valid) || isTailscaleDnsName(valid)) {
      manualTailscale.push(valid);
    } else {
      manualVpn.push(valid);
    }
  }

  const tailscale: string[] = [];
  const seenTailscale = new Set<string>();
  for (const host of [...manualTailscale, ...buckets.tailscale]) {
    if (seenTailscale.has(host)) continue;
    seenTailscale.add(host);
    tailscale.push(host);
  }

  const vpn: string[] = [];
  const seenVpn = new Set<string>();
  for (const host of [...manualVpn, ...buckets.vpn]) {
    if (lanSet.has(host) || seenTailscale.has(host) || seenVpn.has(host)) {
      continue;
    }
    seenVpn.add(host);
    vpn.push(host);
  }

  return { lan: [...buckets.lan], tailscale, vpn };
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

// Returns the containing `/24` network CIDR (e.g. `10.126.126.0/24`) for a
// canonical IPv4 address, or null if invalid.
export function ipv4Subnet24Cidr(ip: string): string | null {
  const trimmed = ip.trim();
  if (!net.isIPv4(trimmed)) return null;
  const parts = trimmed.split(".");
  if (parts.length !== 4) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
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
  options?: DiscoverAddressesOptions,
): DiscoveredAddressesResult {
  const ipv4Entries: InterfaceAddrEntry[] = [];
  const tailscaleV6Set = new Set<string>();
  const allSet = new Set<string>(["127.0.0.1", "::1"]);

  for (const [ifName, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      const address = info.address.split("%", 1)[0] ?? "";
      if (!address) continue;
      const lower = address.toLowerCase();
      allSet.add(lower);
      if (info.internal) continue;

      if (info.family === "IPv4") {
        ipv4Entries.push({
          name: ifName,
          address,
          prefixBits: parseIpv4PrefixBits(info.cidr, info.netmask),
          internal: info.internal,
        });
      } else if (info.family === "IPv6") {
        if (isIpv6LinkLocalOrLoopback(lower)) continue;
        if (isTailscaleIpv6(lower)) {
          tailscaleV6Set.add(lower);
        }
      }
    }
  }

  const classified = classifyInterfaceEntries(ipv4Entries);
  const acceptedLanSet = new Set(classified.lan);
  const lanCidrSet = new Set<string>();
  for (const entry of ipv4Entries) {
    const { bucket, canonicalIp } = classifyInterfaceEntry(entry);
    if (bucket === "lan" && acceptedLanSet.has(canonicalIp)) {
      const bits =
        entry.prefixBits >= 1 && entry.prefixBits <= 32 ? entry.prefixBits : 24;
      const normalized = normalizeIpv4Cidr(canonicalIp, bits);
      if (normalized) lanCidrSet.add(normalized);
    }
  }
  const lanCidrs = [...lanCidrSet].sort(compareAscii);
  const acceptedVpnSet = new Set(classified.vpn);
  const vpnCidrSet = new Set<string>();
  for (const entry of ipv4Entries) {
    const { bucket, isMesh, canonicalIp } = classifyInterfaceEntry(entry);
    if (bucket === "vpn" && acceptedVpnSet.has(canonicalIp)) {
      const bits =
        entry.prefixBits >= 1 && entry.prefixBits <= 32 ? entry.prefixBits : 32;
      // Dedicated mesh adapters (EasyTier, ZeroTier, NetBird, Nebula) on
      // macOS/Windows frequently assign a host `/32` address on a shared `/24`
      // virtual overlay. Safely widen `/32` to its `/24` ONLY when that `/24`
      // does not overlap ANY discovered physical LAN CIDR (`/8`..`/32`).
      if (isMesh && bits === 32 && isRfc1918Ipv4(canonicalIp)) {
        const candidate24 = ipv4Subnet24Cidr(canonicalIp);
        if (
          candidate24 &&
          !lanCidrs.some((lanCidr) => ipv4CidrsOverlap(candidate24, lanCidr))
        ) {
          vpnCidrSet.add(candidate24);
          continue;
        }
      }
      vpnCidrSet.add(`${canonicalIp}/${bits}`);
    }
  }
  const vpnCidrs = [...vpnCidrSet].sort(compareAscii);
  const autoTailscale = [
    ...classified.tailscale,
    ...[...tailscaleV6Set].sort(compareAscii),
  ];
  const merged =
    options?.manualVirtualNetHosts && options.manualVirtualNetHosts.length > 0
      ? mergeManualVirtualNetHosts(
          {
            lan: classified.lan,
            tailscale: autoTailscale,
            vpn: classified.vpn,
          },
          options.manualVirtualNetHosts,
        )
      : {
          lan: classified.lan,
          tailscale: autoTailscale,
          vpn: classified.vpn,
        };
  const allIps = [...allSet].sort(compareAscii);

  return {
    lan: merged.lan,
    lanCidrs,
    tailscale: merged.tailscale,
    autoTailscale,
    vpn: merged.vpn,
    autoVpn: classified.vpn,
    vpnCidrs,
    allIps,
  };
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

  if (options.manualVirtualNetHosts) {
    for (const rawManual of options.manualVirtualNetHosts) {
      const validated = validateManualVirtualNetHost(rawManual);
      if (validated && bareHost === validated) {
        return true;
      }
    }
  }

  return false;
}

export type ListenerAddressFamily = "ipv4" | "ipv6" | "dual";

const IPV6_UNAVAILABLE_ERRNOS = new Set([
  "EAFNOSUPPORT",
  "EADDRNOTAVAIL",
  "EPROTONOSUPPORT",
  "EINVAL",
]);

function stripIpBrackets(host: string): string {
  const trimmed = host.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]")
    ? trimmed.slice(1, -1)
    : trimmed;
}

export function isIpv6WildcardHost(host: string): boolean {
  const bare = stripIpBrackets(host).toLowerCase();
  if (!net.isIPv6(bare)) return false;
  if (bare === "::") return true;
  const parts = bare.split("::");
  if (parts.length === 2) {
    const left = parts[0] ? parts[0].split(":") : [];
    const right = parts[1] ? parts[1].split(":") : [];
    return [...left, ...right].every((group) => /^0{1,4}$/u.test(group));
  }
  const groups = bare.split(":");
  return (
    groups.length === 8 && groups.every((group) => /^0{1,4}$/u.test(group))
  );
}

export function isIpv6UnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && IPV6_UNAVAILABLE_ERRNOS.has(code);
}

/**
 * Resolves the effective listener address family for a bound (or configured)
 * bind host. An omitted bind host uses dual-stack `::` (falling back to
 * `0.0.0.0` only when IPv6 is unavailable on the host).
 */
export function resolveListenerAddressFamily(
  bindHost: string | undefined,
  boundAddress?: { readonly address?: string; readonly family?: string } | null,
  ipv6Only = false,
): ListenerAddressFamily {
  const address = boundAddress?.address ?? bindHost?.trim();
  if (!address) return "dual";
  const bare = stripIpBrackets(address);
  if (isIpv6WildcardHost(bare)) {
    return ipv6Only ? "ipv6" : "dual";
  }
  if (net.isIPv6(bare) || boundAddress?.family === "IPv6") {
    return "ipv6";
  }
  if (net.isIPv4(bare) || boundAddress?.family === "IPv4") {
    return "ipv4";
  }
  return "dual";
}

/**
 * Returns whether an advertised host (IPv4 literal, IPv6 literal, or DNS name)
 * is reachable on a listener bound to the given address family.
 */
export function isHostCompatibleWithListenerFamily(
  host: string,
  family: ListenerAddressFamily,
): boolean {
  if (family === "dual") return true;
  const bare = stripIpBrackets(host);
  if (!bare) return false;
  if (net.isIPv6(bare)) return family === "ipv6";
  if (net.isIPv4(bare)) return family === "ipv4";
  return true;
}

export interface DualStackListenServer {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "listening", listener: () => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  off(event: "listening", listener: () => void): unknown;
  listen(port: number, host: string, listeningListener?: () => void): unknown;
  address(): string | net.AddressInfo | null;
}

/**
 * Binds a TCP/HTTP(S) server with dual-stack IPv6+IPv4 (`::`, default
 * `ipv6Only: false`) when no explicit `bindHost` is requested, falling back
 * cleanly to `0.0.0.0` only if the host does not support IPv6 sockets.
 * Explicit `bindHost` values are honored verbatim without fallback.
 */
export async function listenWithDualStackFallback(
  server: DualStackListenServer,
  options: {
    readonly port: number;
    readonly bindHost?: string;
    readonly onIpv6Fallback?: (error: Error) => void;
  },
): Promise<{
  readonly port: number;
  readonly bindHost: string;
  readonly family: ListenerAddressFamily;
}> {
  const attempt = (
    port: number,
    host: string,
  ): Promise<net.AddressInfo | null> =>
    new Promise((resolve, reject) => {
      let settled = false;
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        if (settled) return;
        settled = true;
        server.off("error", onError);
        server.off("listening", onListening);
        const addr = server.address();
        resolve(addr && typeof addr === "object" ? addr : null);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host, onListening);
    });

  const explicitBindHost = options.bindHost?.trim() || undefined;
  if (explicitBindHost !== undefined) {
    const bare = stripIpBrackets(explicitBindHost);
    const addr = await attempt(options.port, bare);
    return {
      port: addr?.port ?? options.port,
      bindHost: addr?.address ?? bare,
      family: resolveListenerAddressFamily(bare, addr, false),
    };
  }

  try {
    const addr = await attempt(options.port, "::");
    return {
      port: addr?.port ?? options.port,
      bindHost: addr?.address ?? "::",
      family: resolveListenerAddressFamily("::", addr, false),
    };
  } catch (error) {
    if (!isIpv6UnavailableError(error)) {
      throw error;
    }
    options.onIpv6Fallback?.(
      error instanceof Error ? error : new Error(String(error)),
    );
    const addr = await attempt(options.port, "0.0.0.0");
    return {
      port: addr?.port ?? options.port,
      bindHost: addr?.address ?? "0.0.0.0",
      family: resolveListenerAddressFamily("0.0.0.0", addr, false),
    };
  }
}
