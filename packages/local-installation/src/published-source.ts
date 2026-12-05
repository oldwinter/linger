import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

const INTERNAL_PUBLIC_URL_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
]);

const INTERNAL_PUBLIC_URL_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".lan",
  ".internal",
  ".intranet",
  ".corp",
  ".home.arpa",
  ".localdomain",
  ".localnet",
  ".private",
];

function hasAsciiControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isPublicIpv4(host: string): boolean {
  const parts = host.split(".").map((part) => Number(part));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10
  if (a === 127) return false; // 127.0.0.0/8
  if (a === 169 && b === 254) return false; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return true;
}

function parseIpv6Groups(host: string): number[] | undefined {
  let normalized = host.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.includes(".")) {
    const v4Part = normalized.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return undefined;
    const octets = v4Part.split(".").map((n) => Number(n));
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;
  const parts =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;
  if (parts.length !== 8) return undefined;
  const groups: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function isPublicIpv6(host: string): boolean {
  const g = parseIpv6Groups(host);
  if (!g) return false;
  // IPv4-mapped ::ffff:0:0/96
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
    return isPublicIpv4(v4);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (
    g[0] === 0x0064 &&
    g[1] === 0xff9b &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0
  ) {
    const v4 = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
    return isPublicIpv4(v4);
  }
  // Unspecified :: or loopback ::1
  const allZeroPrefix =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0;
  if (allZeroPrefix && (g[7] === 0 || g[7] === 1)) return false;
  // Multicast ff00::/8
  if ((g[0]! & 0xff00) === 0xff00) return false;
  // Unique local fc00::/7
  if ((g[0]! & 0xfe00) === 0xfc00) return false;
  // Link-local fe80::/10 and site-local fec0::/10
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return false;
  // Special-use ranges inside 2000::/3 (documentation, Teredo, benchmarking, ORCHID, 6to4)
  if (g[0] === 0x2002) return false; // 2002::/16 6to4
  if (g[0] === 0x2001) {
    if (g[1] === 0x0000) return false; // 2001::/32 Teredo
    if (g[1] === 0x0002 && g[2] === 0x0000) return false; // 2001:2::/48 benchmarking
    if (g[1] === 0x0db8) return false; // 2001:db8::/32 documentation
    if ((g[1]! & 0xfff0) === 0x0010 || (g[1]! & 0xfff0) === 0x0020) {
      return false; // 2001:10::/28 ORCHID and 2001:20::/28 ORCHIDv2
    }
  }
  // Global unicast 2000::/3
  return (g[0]! & 0xe000) === 0x2000;
}

/**
 * Validates that raw is a credential-free, query/fragment-free public HTTPS URL
 * targeting a globally routable host. Returns a human-readable rejection reason
 * or undefined when valid.
 */
export function validatePublicHttpsUrlReason(raw: string): string | undefined {
  if (!raw || raw.trim() !== raw) {
    return "URL must not be empty or contain surrounding whitespace";
  }
  if (raw.includes("\\") || hasAsciiControlChar(raw)) {
    return "URL contains illegal backslash or control characters";
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "malformed URL";
  }
  if (parsed.protocol !== "https:") {
    return `scheme "${parsed.protocol}" is not https`;
  }
  const schemeSep = raw.indexOf("://");
  const afterScheme = schemeSep === -1 ? raw : raw.slice(schemeSep + 3);
  const slashIdx = afterScheme.indexOf("/");
  const authority =
    slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (parsed.username || parsed.password || authority.includes("@")) {
    return "embedded credentials are forbidden";
  }
  if (parsed.search || parsed.hash || raw.includes("?") || raw.includes("#")) {
    return "query strings and fragments are forbidden";
  }
  let host = parsed.hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (!host) {
    return "missing hostname";
  }
  if (host.includes("%")) {
    return `non-public IP host "${host}"`;
  }
  const ipKind = isIP(host);
  if (ipKind === 4) {
    return isPublicIpv4(host) ? undefined : `non-public IP host "${host}"`;
  }
  if (ipKind === 6) {
    return isPublicIpv6(host) ? undefined : `non-public IP host "${host}"`;
  }
  if (INTERNAL_PUBLIC_URL_HOSTS.has(host) || !host.includes(".")) {
    return `non-public host "${host}"`;
  }
  for (const suffix of INTERNAL_PUBLIC_URL_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return `non-public host "${host}"`;
    }
  }
  return undefined;
}

/** Publisher-owned metadata travels with the small CLI kit, never with user input. */
export async function readPublishedSource(
  file: string,
): Promise<PublishedServiceSource | undefined> {
  let value: {
    platform?: unknown;
    arch?: unknown;
    serviceRelease?: { url?: unknown; sha256?: unknown; bytes?: unknown };
  };
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(
      "The Linger distribution metadata is invalid. Download the installer again.",
      { cause: error },
    );
  }
  if (
    !value ||
    value.platform !== process.platform ||
    value.arch !== process.arch
  )
    throw new Error(
      "The Linger distribution target does not match this computer.",
    );
  if (value.serviceRelease === undefined) return;
  return validatePublishedServiceSource(value.serviceRelease);
}
export interface PublishedServiceSource {
  url: string;
  /** Other hosts serving the same bytes, tried in order after `url`. */
  mirrors?: string[];
  sha256: string;
  bytes: number;
  delivery?: "ghcr";
  /** Cold-cache, deduplicated compressed layer bytes, excluding HTTP overhead. */
  imageDownloadBytes?: number;
}
export function validatePublishedServiceSource(
  input: unknown,
): PublishedServiceSource {
  const source = input as {
    url?: unknown;
    mirrors?: unknown;
    sha256?: unknown;
    bytes?: unknown;
    delivery?: unknown;
    imageDownloadBytes?: unknown;
  };
  if (
    !source ||
    typeof source.url !== "string" ||
    typeof source.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(source.sha256) ||
    typeof source.bytes !== "number" ||
    !Number.isSafeInteger(source.bytes) ||
    source.bytes <= 0 ||
    source.bytes > 5 * 1024 ** 3
  )
    throw new Error("The published service source is incomplete.");
  if (
    source.mirrors !== undefined &&
    (!Array.isArray(source.mirrors) ||
      source.mirrors.length > 4 ||
      source.mirrors.some((mirror) => typeof mirror !== "string"))
  )
    throw new Error("The published service mirrors are invalid.");
  const mirrors = (source.mirrors ?? []) as string[];
  for (const value of [source.url, ...mirrors]) {
    const reason = validatePublicHttpsUrlReason(value);
    if (reason) {
      if (reason === "malformed URL") {
        throw new Error("The published service URL is invalid.");
      }
      throw new Error(
        "The published service source requires a credential-free public HTTPS URL.",
      );
    }
  }
  if (
    (source.delivery !== undefined && source.delivery !== "ghcr") ||
    (source.imageDownloadBytes !== undefined &&
      (source.delivery !== "ghcr" ||
        typeof source.imageDownloadBytes !== "number" ||
        !Number.isSafeInteger(source.imageDownloadBytes) ||
        source.imageDownloadBytes < 0 ||
        source.imageDownloadBytes > 50 * 1024 ** 3))
  )
    throw new Error("Invalid GHCR image download budget.");
  return {
    url: source.url,
    ...(mirrors.length ? { mirrors } : {}),
    sha256: source.sha256,
    bytes: source.bytes,
    ...(source.delivery === "ghcr"
      ? {
          delivery: "ghcr" as const,
          ...(typeof source.imageDownloadBytes === "number"
            ? { imageDownloadBytes: source.imageDownloadBytes }
            : {}),
        }
      : {}),
  };
}
