export const MAX_MANUAL_VIRTUAL_NET_HOSTS = 8;

const MANUAL_VIRTUAL_NET_HOST_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u;
const NUMERIC_LABELS_ONLY_RE = /^[0-9.]+$/u;

export type ManualVirtualNetHostsParseResult =
  | { readonly ok: true; readonly hosts: readonly string[] }
  | {
      readonly ok: false;
      readonly code: "INVALID_HOST";
      readonly invalidValue: string;
    }
  | { readonly ok: false; readonly code: "TOO_MANY_HOSTS" };

function parseIpv4Octets(
  ip: string,
): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function isReservedManualIpv4(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b, c, d] = octets;
  // Loopback 127.0.0.0/8
  if (a === 127) return true;
  // Link-local 169.254.0.0/16
  if (a === 169 && b === 254) return true;
  // RFC 2544 / proxy TUN Fake-IP 198.18.0.0/15
  if (a === 198 && (b === 18 || b === 19)) return true;
  // Unspecified 0.0.0.0/8, multicast 224.0.0.0/4, broadcast 255.255.255.255
  if (a === 0 || (a >= 224 && a <= 239)) return true;
  if (a === 255 && b === 255 && c === 255 && d === 255) return true;
  return false;
}

export function validateManualVirtualNetHost(raw: string): string | null {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 253) return null;
  if (!MANUAL_VIRTUAL_NET_HOST_RE.test(trimmed)) return null;
  if (trimmed.includes("..")) return null;

  const lower = trimmed.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return null;

  if (NUMERIC_LABELS_ONLY_RE.test(lower)) {
    const octets = parseIpv4Octets(lower);
    if (!octets || isReservedManualIpv4(octets)) return null;
    return octets.join(".");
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

export function parseManualVirtualNetHostsInput(
  rawInput: string,
): ManualVirtualNetHostsParseResult {
  const tokens = rawInput
    .split(/[\s,\uff0c]+/u)
    .map((token) => token.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const token of tokens) {
    const validated = validateManualVirtualNetHost(token);
    if (!validated) {
      return { ok: false, code: "INVALID_HOST", invalidValue: token };
    }
    if (seen.has(validated)) continue;
    if (hosts.length >= MAX_MANUAL_VIRTUAL_NET_HOSTS) {
      return { ok: false, code: "TOO_MANY_HOSTS" };
    }
    seen.add(validated);
    hosts.push(validated);
  }

  return { ok: true, hosts };
}

export function formatManualVirtualNetHostsInput(
  hosts: readonly string[] | undefined,
): string {
  if (!Array.isArray(hosts) || hosts.length === 0) return "";
  return hosts.join(", ");
}
