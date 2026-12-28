import net from "node:net";

// Canonical official GitHub Releases feed for Desktop Shell and V2 App Bundles.
export const DEFAULT_FEED_URL = "https://github.com/oldwinter/linger/releases";
export const RELEASE_TAG_PREFIX = "v";

export const VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

export function isValidVersion(version: string): boolean {
  return VERSION_PATTERN.test(version);
}

const TRUSTED_RELEASE_FEED = new URL(
  DEFAULT_FEED_URL.endsWith("/") ? DEFAULT_FEED_URL : `${DEFAULT_FEED_URL}/`,
);

const RESTRICTED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
]);

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function normalizeHostLiteral(hostname: string): string {
  return stripIpv6Brackets(hostname.trim().toLowerCase()).replace(/\.+$/, "");
}

function parseIpv4Octets(hostname: string): number[] | undefined {
  const parts = hostname.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    octets.push(n);
  }
  return octets;
}

export function isRestrictedIpv4Octets(
  a: number,
  b: number,
  c: number,
  _d: number,
): boolean {
  // 0.0.0.0/8 (unspecified), 10.0.0.0/8 (RFC1918), 100.64.0.0/10 (CGNAT),
  // 127.0.0.0/8 (loopback), 169.254.0.0/16 (link-local / cloud metadata),
  // 172.16.0.0/12 (RFC1918), 192.0.0.0/24 (IETF protocol assignments),
  // 192.0.2.0/24 (RFC 5737 TEST-NET-1), 192.168.0.0/16 (RFC1918),
  // 198.18.0.0/15 (RFC 2544 benchmarking / TUN fake-IP),
  // 198.51.100.0/24 (RFC 5737 TEST-NET-2), 203.0.113.0/24 (RFC 5737 TEST-NET-3),
  // 224.0.0.0/4+ (multicast/reserved).
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

export function parseIpv6Bytes(address: string): Buffer | undefined {
  let text = stripIpv6Brackets(address.trim()).toLowerCase();
  const zoneIndex = text.indexOf("%");
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex);
  const lastColon = text.lastIndexOf(":");
  if (lastColon !== -1 && text.slice(lastColon + 1).includes(".")) {
    const v4 = text.slice(lastColon + 1).split(".");
    if (v4.length !== 4) return undefined;
    const octets = v4.map((part) => Number(part));
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return undefined;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    text = `${text.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing =
    halves.length === 2 ? 8 - (left.length + right.length) : 8 - left.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return undefined;
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return undefined;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    const group = groups[i]!;
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    out.writeUInt16BE(Number.parseInt(group, 16), i * 2);
  }
  return out;
}

function isRestrictedIpv6Bytes(bytes: Buffer): boolean {
  const zero12 = bytes.subarray(0, 12).every((v) => v === 0);
  // Unspecified (::), loopback (::1), or deprecated IPv4-compatible (::a.b.c.d).
  if (zero12) {
    if (
      bytes[12] === 0 &&
      bytes[13] === 0 &&
      bytes[14] === 0 &&
      (bytes[15] === 0 || bytes[15] === 1)
    ) {
      return true;
    }
    return isRestrictedIpv4Octets(
      bytes[12]!,
      bytes[13]!,
      bytes[14]!,
      bytes[15]!,
    );
  }
  // IPv4-mapped IPv6 (::ffff:a.b.c.d / ::ffff:7f00:1 / expanded hex).
  const isV4Mapped =
    bytes.subarray(0, 10).every((v) => v === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  if (isV4Mapped) {
    return isRestrictedIpv4Octets(
      bytes[12]!,
      bytes[13]!,
      bytes[14]!,
      bytes[15]!,
    );
  }
  // SIIT IPv4-translated IPv6 (::ffff:0:a.b.c.d).
  const isV4Translated =
    bytes.subarray(0, 8).every((v) => v === 0) &&
    bytes[8] === 0xff &&
    bytes[9] === 0xff &&
    bytes[10] === 0 &&
    bytes[11] === 0;
  if (isV4Translated) {
    return isRestrictedIpv4Octets(
      bytes[12]!,
      bytes[13]!,
      bytes[14]!,
      bytes[15]!,
    );
  }
  // NAT64 well-known prefix (64:ff9b::/96, RFC 6052).
  const isNat64 =
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes.subarray(4, 12).every((v) => v === 0);
  if (isNat64) {
    return isRestrictedIpv4Octets(
      bytes[12]!,
      bytes[13]!,
      bytes[14]!,
      bytes[15]!,
    );
  }
  // NAT64 local-use prefix (64:ff9b:1::/48, RFC 8215).
  const isLocalNat64 =
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    bytes[4] === 0x00 &&
    bytes[5] === 0x01;
  if (isLocalNat64) {
    return true;
  }
  // Discard-only prefix (100::/64, RFC 6666).
  const isDiscardOnly =
    bytes[0] === 0x01 &&
    bytes[1] === 0x00 &&
    bytes.subarray(2, 8).every((v) => v === 0);
  if (isDiscardOnly) {
    return true;
  }
  // Teredo IPv4-embedded tunneling prefix (2001::/32, RFC 4380).
  const isTeredo =
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x00 &&
    bytes[3] === 0x00;
  if (isTeredo) {
    return true;
  }
  // 6to4 IPv4-embedded prefix (2002::/16, RFC 3056 / deprecated RFC 7526).
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return true;
  }
  // Unique local (fc00::/7, includes fd00:ec2::254), link-local (fe80::/10),
  // deprecated site-local (fec0::/10), multicast (ff00::/8).
  const first = bytes[0]!;
  const second = bytes[1]!;
  return (
    (first & 0xfe) === 0xfc ||
    (first === 0xfe && (second & 0xc0) === 0x80) ||
    (first === 0xfe && (second & 0xc0) === 0xc0) ||
    first === 0xff
  );
}

/**
 * Returns true for loopback, unspecified, link-local, cloud-metadata, or
 * private-network host literals (including IPv4-mapped/translated/NAT64 IPv6
 * forms produced by WHATWG URL normalization).
 */
export function isRestrictedNetworkHost(hostname: string): boolean {
  const normalized = normalizeHostLiteral(hostname);
  if (!normalized) return true;
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    RESTRICTED_METADATA_HOSTS.has(normalized)
  ) {
    return true;
  }
  const v4 = parseIpv4Octets(normalized);
  if (v4) {
    return isRestrictedIpv4Octets(v4[0]!, v4[1]!, v4[2]!, v4[3]!);
  }
  if (normalized.includes(":")) {
    const bytes = parseIpv6Bytes(normalized);
    if (!bytes) return true;
    return isRestrictedIpv6Bytes(bytes);
  }
  return false;
}

/**
 * Returns true if a resolved IPv4 or IPv6 literal falls into loopback,
 * RFC1918 private, link-local (including cloud metadata 169.254.169.254),
 * CGNAT, multicast/reserved, ULA, or IPv4-mapped/compatible/NAT64 ranges.
 */
export function isRestrictedResolvedIp(address: string): boolean {
  const bare = stripIpv6Brackets(address.trim()).toLowerCase();
  if (!bare) return true;
  if (net.isIPv4(bare)) {
    const octets = parseIpv4Octets(bare);
    if (!octets) return true;
    return isRestrictedIpv4Octets(
      octets[0]!,
      octets[1]!,
      octets[2]!,
      octets[3]!,
    );
  }
  if (net.isIPv6(bare) || bare.includes(":")) {
    const bytes = parseIpv6Bytes(bare);
    if (!bytes) return true;
    return isRestrictedIpv6Bytes(bytes);
  }
  return true;
}

export function isLoopbackFeedHost(hostname: string): boolean {
  const normalized = normalizeHostLiteral(hostname);
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1"
  );
}

export interface AllowedUpdateFeedOptions {
  readonly allowLoopback?: boolean;
  readonly allowLocal?: boolean;
}

/**
 * Enforces public HTTPS for update manifests, bundle artifacts, and changelog
 * feeds. Rejects loopback, RFC1918, link-local, cloud-metadata, CGNAT, and
 * restricted IPv6 literals by default; permits explicit loopback test hosts
 * (`127.0.0.1`, `localhost`, `::1`) only when `allowLocal` or `allowLoopback`
 * is explicitly `true`.
 */
export function isAllowedUpdateFeedUrl(
  url: URL,
  options: AllowedUpdateFeedOptions = {},
): boolean {
  if (url.username || url.password) return false;
  const allowLoopback = options.allowLocal ?? options.allowLoopback ?? false;
  const loopbackHost = isLoopbackFeedHost(url.hostname);
  if (url.protocol === "https:") {
    if (isRestrictedNetworkHost(url.hostname)) {
      return allowLoopback && loopbackHost;
    }
    return true;
  }
  return url.protocol === "http:" && allowLoopback && loopbackHost;
}

export function isValidUpdateFeedUrlInput(
  raw: string,
  allowLocal: boolean,
): boolean {
  try {
    return isAllowedUpdateFeedUrl(new URL(raw), { allowLocal });
  } catch {
    return false;
  }
}

/**
 * Validates that an external release download page URL targets the official
 * Linger GitHub Releases page (`/oldwinter/linger/releases/latest` or
 * `/oldwinter/linger/releases/tag/v<semver>`) over HTTPS with no credentials,
 * query string, or fragment injection. Prevents replaying signed manifests on
 * an attacker-controlled feed to phish users via `shell.openExternal`.
 */
export function isTrustedDownloadPageUrl(url: URL): boolean {
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.origin !== TRUSTED_RELEASE_FEED.origin) return false;
  if (url.search || url.hash) return false;
  const basePath = TRUSTED_RELEASE_FEED.pathname;
  if (!url.pathname.startsWith(basePath)) return false;
  const suffix = url.pathname.slice(basePath.length);
  if (suffix === "latest") return true;
  const tagPrefix = `tag/${RELEASE_TAG_PREFIX}`;
  if (!suffix.startsWith(tagPrefix)) return false;
  const version = suffix.slice(tagPrefix.length);
  return isValidVersion(version);
}

export function parseTrustedDownloadPageUrl(rawUrl: string): URL | undefined {
  try {
    const parsed = new URL(rawUrl);
    return isTrustedDownloadPageUrl(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Restricts modifying custom update feed or mirror URLs over IPC to windows
 * served by the computer's own local server, preventing remote Spoke / Thin
 * Client origins from repointing desktop updates.
 */
export async function assertCanUpdateCustomSources(
  patch: {
    readonly updateFeedUrl?: unknown;
    readonly updateMirrorUrl?: unknown;
  },
  ownsLocalServer: () => Promise<boolean>,
): Promise<void> {
  if (
    patch.updateFeedUrl === undefined &&
    patch.updateMirrorUrl === undefined
  ) {
    return;
  }
  if (!(await ownsLocalServer())) {
    throw new Error("Custom update sources require local server mode");
  }
}
