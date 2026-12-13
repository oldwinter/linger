/**
 * Single source of truth for TypeScript SSRF IPv4/IPv6 classification and host
 * syntax validation, kept in exact parity with `packages/secguard-go/netaddr`
 * and verified against shared cross-language vectors.
 */

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.aws.internal",
]);

export function normalizeHost(host: string): string {
  let trimmed = host.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("[") && trimmed.endsWith("]")) {
    trimmed = trimmed.slice(1, -1);
  }
  return trimmed.toLowerCase().replace(/\.+$/u, "");
}

export function isMetadataHostname(host: string): boolean {
  return METADATA_HOSTNAMES.has(normalizeHost(host));
}

export function isLocalOrInternalHostname(host: string): boolean {
  const h = normalizeHost(host);
  if (h === "") return true;
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal") ||
    h.endsWith(".home.arpa") ||
    isMetadataHostname(h)
  );
}

function parseCanonicalIpv4Octets(
  raw: string,
): readonly [number, number, number, number] | undefined {
  const parts = raw.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return undefined;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Groups(raw: string): readonly number[] | undefined {
  if (raw.includes("%")) return undefined;
  let candidate = raw.toLowerCase();
  const lastColon = candidate.lastIndexOf(":");
  if (lastColon === -1) return undefined;

  if (candidate.includes(".")) {
    const tail = candidate.slice(lastColon + 1);
    const octets = parseCanonicalIpv4Octets(tail);
    if (!octets) return undefined;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    candidate = `${candidate.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = candidate.split("::");
  if (doubleColonParts.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (side === "") return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/u.test(token)) return undefined;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : undefined;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isIpv4DisallowedSpecial(
  a: number,
  b: number,
  c: number,
  d: number,
): boolean {
  // 0.0.0.0/8 ("this network" / unspecified)
  if (a === 0) return true;
  // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS)
  if (a === 169 && b === 254) return true;
  // 100.100.100.200 (Alibaba Cloud IMDS)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved + 255.255.255.255)
  if (a >= 224) return true;
  return false;
}

function isIpv4NonPublicOnly(
  a: number,
  b: number,
  c: number,
  _d: number,
): boolean {
  // 192.0.0.0/24 (IETF protocol assignments) & 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  // 192.88.99.0/24 (deprecated 6to4 relay anycast)
  if (a === 192 && b === 88 && c === 99) return true;
  // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && b === 51 && c === 100) return true;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function isIpv4PrivateOctets(
  a: number,
  b: number,
  c: number,
  d: number,
): boolean {
  if (isIpv4DisallowedSpecial(a, b, c, d)) return false;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isIpv4PublicOctets(
  a: number,
  b: number,
  c: number,
  d: number,
): boolean {
  if (isIpv4DisallowedSpecial(a, b, c, d)) return false;
  if (isIpv4NonPublicOnly(a, b, c, d)) return false;
  if (isIpv4PrivateOctets(a, b, c, d)) return false;
  return true;
}

function unmapIpv4FromIpv6(
  groups: readonly number[],
): readonly [number, number, number, number] | undefined {
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const g6 = groups[6]!;
    const g7 = groups[7]!;
    return [g6 >> 8, g6 & 0xff, g7 >> 8, g7 & 0xff];
  }
  return undefined;
}

function isIpv6Loopback(groups: readonly number[]): boolean {
  return (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 1
  );
}

function isIpv6Unspecified(groups: readonly number[]): boolean {
  return groups.every((group) => group === 0);
}

function isIpv6AwsImds(groups: readonly number[]): boolean {
  return (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  );
}

function isIpv6DisallowedSpecial(groups: readonly number[]): boolean {
  const mapped = unmapIpv4FromIpv6(groups);
  if (mapped) {
    return isIpv4DisallowedSpecial(mapped[0], mapped[1], mapped[2], mapped[3]);
  }
  if (isIpv6Loopback(groups)) return false;
  if (isIpv6Unspecified(groups)) return true;
  if (isIpv6AwsImds(groups)) return true;

  const g0 = groups[0]!;
  const g1 = groups[1]!;
  const g2 = groups[2]!;
  const g3 = groups[3]!;
  const g4 = groups[4]!;
  const g5 = groups[5]!;

  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true;
  // Link-local fe80::/10 & deprecated site-local fec0::/10
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
  // IPv4-compatible ::/96 (excluding ::1 handled above)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return true;
  }
  // SIIT ::ffff:0:0:0/96
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0xffff &&
    g5 === 0
  ) {
    return true;
  }
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
    if (g2 === 0x0001) return true;
  }
  // Discard 100::/64
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // 6to4 2002::/16
  if (g0 === 0x2002) return true;

  return false;
}

function isIpv6NonPublicOnly(groups: readonly number[]): boolean {
  const g0 = groups[0]!;
  const g1 = groups[1]!;
  const g2 = groups[2]!;
  // Benchmarking 2001:2::/48, ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28,
  // documentation 2001:db8::/32
  if (g0 === 0x2001) {
    if (g1 === 0x0db8) return true;
    if (g1 === 0x0002 && g2 === 0x0000) return true;
    if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return true;
  }
  // RFC 9637 documentation 3fff::/20
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return true;
  // RFC 9602 SRv6 SIDs 5f00::/16
  if (g0 === 0x5f00) return true;
  return false;
}

export function isDisallowedMetadataOrSpecialIp(address: string): boolean {
  const trimmed = address.trim();
  if (trimmed === "" || trimmed.includes("%")) return true;
  const normalized = normalizeHost(trimmed);
  const v4 = parseCanonicalIpv4Octets(normalized);
  if (v4) {
    return isIpv4DisallowedSpecial(v4[0], v4[1], v4[2], v4[3]);
  }
  const v6 = parseIpv6Groups(normalized);
  if (v6) {
    return isIpv6DisallowedSpecial(v6);
  }
  return true;
}

export function isPrivateIpAddress(address: string): boolean {
  if (isDisallowedMetadataOrSpecialIp(address)) return false;
  const normalized = normalizeHost(address);
  const v4 = parseCanonicalIpv4Octets(normalized);
  if (v4) {
    return isIpv4PrivateOctets(v4[0], v4[1], v4[2], v4[3]);
  }
  const v6 = parseIpv6Groups(normalized);
  if (!v6) return false;
  const mapped = unmapIpv4FromIpv6(v6);
  if (mapped) {
    return isIpv4PrivateOctets(mapped[0], mapped[1], mapped[2], mapped[3]);
  }
  if (isIpv6Loopback(v6)) return true;
  // ULA fc00::/7
  return (v6[0]! & 0xfe00) === 0xfc00;
}

export function isPublicIpAddress(address: string): boolean {
  if (isDisallowedMetadataOrSpecialIp(address)) return false;
  const normalized = normalizeHost(address);
  const v4 = parseCanonicalIpv4Octets(normalized);
  if (v4) {
    return isIpv4PublicOctets(v4[0], v4[1], v4[2], v4[3]);
  }
  const v6 = parseIpv6Groups(normalized);
  if (!v6) return false;
  const mapped = unmapIpv4FromIpv6(v6);
  if (mapped) {
    return isIpv4PublicOctets(mapped[0], mapped[1], mapped[2], mapped[3]);
  }
  if (isIpv6NonPublicOnly(v6)) return false;
  // Only global unicast 2000::/3 is publicly routable.
  return (v6[0]! & 0xe000) === 0x2000;
}

/**
 * Reports whether `address` is a strict loopback IP (127.0.0.0/8, ::1, or an
 * unmapped ::ffff:127.0.0.0/104 socket peer address), excluding zoned,
 * unspecified, link-local, metadata, and special-use addresses.
 */
export function isLoopbackIpAddress(address: string): boolean {
  if (isDisallowedMetadataOrSpecialIp(address)) return false;
  const normalized = normalizeHost(address);
  const v4 = parseCanonicalIpv4Octets(normalized);
  if (v4) {
    return v4[0] === 127;
  }
  const v6 = parseIpv6Groups(normalized);
  if (!v6) return false;
  const mapped = unmapIpv4FromIpv6(v6);
  if (mapped) {
    return mapped[0] === 127;
  }
  return isIpv6Loopback(v6);
}

export function isCanonicalIpLiteral(host: string): boolean {
  const normalized = normalizeHost(host);
  if (normalized === "" || normalized.includes("%")) return false;
  return (
    parseCanonicalIpv4Octets(normalized) !== undefined ||
    parseIpv6Groups(normalized) !== undefined
  );
}

export function isNonCanonicalNumericHost(host: string): boolean {
  const h = normalizeHost(host);
  if (h === "" || isCanonicalIpLiteral(h)) return false;
  const parts = h.split(".");
  if (parts.length < 1 || parts.length > 4) return false;
  return parts.every((part) => /^(?:0x[0-9a-f]+|[0-9]+)$/u.test(part));
}

export function validateHostSyntax(host: string): string | undefined {
  const trimmed = host.trim();
  if (trimmed === "") return "host is empty";
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return "host syntax is invalid";
  }
  if (trimmed.includes("%")) return "zoned IP addresses are not allowed";
  const normalized = normalizeHost(trimmed);
  if (normalized === "") return "host is empty";
  if (isMetadataHostname(normalized))
    return "cloud metadata host is not allowed";
  if (isCanonicalIpLiteral(normalized)) {
    if (isDisallowedMetadataOrSpecialIp(normalized)) {
      return "address is disallowed by SSRF policy";
    }
    return undefined;
  }
  if (isNonCanonicalNumericHost(normalized)) {
    return "non-canonical numeric IP host is not allowed";
  }
  return undefined;
}

export function validatePublicHostSyntax(host: string): string | undefined {
  const syntaxError = validateHostSyntax(host);
  if (syntaxError !== undefined) return syntaxError;
  const normalized = normalizeHost(host);
  if (isLocalOrInternalHostname(normalized)) {
    return "target is not publicly routable";
  }
  if (isCanonicalIpLiteral(normalized) && !isPublicIpAddress(normalized)) {
    return "target is not publicly routable";
  }
  return undefined;
}

/**
 * Enforces strict loopback-only host syntax matching Go's
 * `secguard-go/netaddr.ValidateLoopbackHostSyntax`: only exact `"localhost"`
 * (at most one trailing dot), canonical IPv4 `127.0.0.0/8`, or canonical IPv6
 * `::1` (optionally bracketed) are permitted. Rejects subdomains like
 * `api.localhost` or `127.0.0.1.evil.com`, IPv4-mapped IPv6 literals,
 * non-canonical numeric IPs, zoned IPs, and all non-loopback hosts.
 */
export function validateLoopbackHostSyntax(host: string): string | undefined {
  const trimmed = host.trim();
  const syntaxError = validateHostSyntax(trimmed);
  if (syntaxError !== undefined) return syntaxError;
  let unbracketed = trimmed;
  if (
    unbracketed.length >= 2 &&
    unbracketed.startsWith("[") &&
    unbracketed.endsWith("]")
  ) {
    unbracketed = unbracketed.slice(1, -1);
  }
  if (unbracketed.endsWith("..")) {
    return "target is not a loopback endpoint";
  }
  const normalized = normalizeHost(trimmed);
  if (normalized === "localhost") {
    if (trimmed.startsWith("[")) {
      return "target is not a loopback endpoint";
    }
    return undefined;
  }
  if (unbracketed.endsWith(".")) {
    return "target is not a loopback endpoint";
  }
  const v4 = parseCanonicalIpv4Octets(unbracketed);
  if (v4) {
    return v4[0] === 127 ? undefined : "target is not a loopback endpoint";
  }
  const v6 = parseIpv6Groups(unbracketed);
  if (v6) {
    if (unmapIpv4FromIpv6(v6)) {
      return "target is not a loopback endpoint";
    }
    return isIpv6Loopback(v6) ? undefined : "target is not a loopback endpoint";
  }
  return "target is not a loopback endpoint";
}

export function isStrictLoopbackHost(host: string): boolean {
  return validateLoopbackHostSyntax(host) === undefined;
}

/**
 * Reports whether `rawUrl` uses http/https/ws/wss with a strictly loopback
 * authority (`localhost`, `127.0.0.0/8`, or `[::1]`) and no non-canonical host.
 */
export function isStrictLoopbackUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (
    protocol !== "http:" &&
    protocol !== "https:" &&
    protocol !== "ws:" &&
    protocol !== "wss:"
  ) {
    return false;
  }
  // Also verify the raw authority hostname before WHATWG URL canonicalizes
  // non-canonical numeric hosts (such as 0177.0.0.1, 0x7f000001, 2130706433, 127.1).
  const authorityMatch =
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]+\]|[^/?#:]+)/iu.exec(
      trimmed,
    );
  const rawHost = authorityMatch?.[1];
  if (!rawHost || !isStrictLoopbackHost(rawHost)) {
    return false;
  }
  return isStrictLoopbackHost(parsed.hostname);
}
