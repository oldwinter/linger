import {
  decodeBase64Url,
  encodeBase64Url,
  encodeKey,
  hostIdOf,
  parseKey,
} from "./noise-xk";

export const PAIRING_PROTOCOL_VERSION = 1;
export const CANONICAL_PAIRING_SCHEME = "lingerx";
export const LEGACY_PAIRING_SCHEME = "linger";
export const PAIRING_HOST = "pair";

export type PairUriErrorCode =
  | "EMPTY"
  | "CONTROL_CHARS"
  | "INVALID_URI"
  | "UNSUPPORTED_SCHEME"
  | "INVALID_TARGET"
  | "MISSING_DATA"
  | "INVALID_ENCODING"
  | "INVALID_JSON"
  | "UNSUPPORTED_VERSION"
  | "INVALID_HOST_KEY"
  | "INVALID_INVITE"
  | "INVALID_ENDPOINT"
  | "NO_ENDPOINTS";

export class PairUriError extends Error {
  readonly code: PairUriErrorCode;

  constructor(code: PairUriErrorCode, message: string) {
    super(message);
    this.name = "PairUriError";
    this.code = code;
  }
}

export interface PairRelayEndpoint {
  id: string;
  url: string;
  label: string;
  spkiPins?: string[];
}

export interface ParsedPairUri {
  version: number;
  name: string;
  hostKey: string;
  hostPublicKey: Uint8Array;
  hostId: string;
  invite: string;
  expiresAt?: string;
  lan: string[];
  tailscale: string[];
  vpn: string[];
  relays: PairRelayEndpoint[];
}

interface RawPairRelay {
  id?: unknown;
  url?: unknown;
  label?: unknown;
  spki_pins?: unknown;
}

interface RawPairPayload {
  v?: unknown;
  name?: unknown;
  host_key?: unknown;
  invite?: unknown;
  expires_at?: unknown;
  relay?: unknown;
  relays?: unknown;
  lan?: unknown;
  vpn?: unknown;
}

const SAFE_TOKEN_RE = /^[A-Za-z0-9._~-]+$/u;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const STRICT_IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/u;
const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

function extractRawAuthorityHost(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const schemeSep = trimmed.indexOf("://");
  if (schemeSep <= 0) return null;
  let rest = trimmed.slice(schemeSep + 3);
  const endIdx = rest.search(/[/?#]/u);
  if (endIdx !== -1) rest = rest.slice(0, endIdx);
  const atIdx = rest.lastIndexOf("@");
  if (atIdx !== -1) rest = rest.slice(atIdx + 1);
  if (!rest) return null;
  if (rest.startsWith("[")) {
    const closeIdx = rest.indexOf("]");
    return closeIdx > 0 ? rest.slice(0, closeIdx + 1) : null;
  }
  const colonIdx = rest.indexOf(":");
  return colonIdx === -1 ? rest : rest.slice(0, colonIdx);
}

export function isTailscaleHostUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const rawHost = extractRawAuthorityHost(rawUrl);
  if (!rawHost) return false;
  const parsedHost = parsed.hostname.toLowerCase();

  // Tailscale IPv6 ULA prefix: fd7a:115c:a1e0::/48.
  if (parsedHost.startsWith("[") && parsedHost.endsWith("]")) {
    const ipv6 = parsedHost.slice(1, -1);
    return ipv6.startsWith("fd7a:115c:a1e0:");
  }

  // Strip at most one trailing DNS root dot before checking `.ts.net`.
  const rawLower = rawHost.toLowerCase();
  const hostname = rawLower.endsWith(".") ? rawLower.slice(0, -1) : rawLower;
  if (!hostname) return false;

  if (hostname.endsWith(".ts.net")) {
    const prefix = hostname.slice(0, -".ts.net".length);
    const labels = prefix.split(".");
    if (labels.length < 2) return false;
    return labels.every((label) => DNS_LABEL_RE.test(label));
  }

  // Strict RFC 6598 CGNAT IPv4 (100.64.0.0/10) without octal/leading-zero octets.
  const parts = rawLower.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => {
    if (!STRICT_IPV4_OCTET_RE.test(part)) return -1;
    const n = Number(part);
    return n >= 0 && n <= 255 ? n : -1;
  });
  if (octets.some((n) => n < 0)) return false;
  return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
}

export function validateEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) {
    throw new PairUriError("INVALID_ENDPOINT", "Endpoint URL is empty");
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new PairUriError(
        "INVALID_ENDPOINT",
        "Endpoint URL contains control characters",
      );
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PairUriError("INVALID_ENDPOINT", "Invalid endpoint URL");
  }
  const scheme = parsed.protocol.toLowerCase();
  if (
    scheme !== "ws:" &&
    scheme !== "wss:" &&
    scheme !== "http:" &&
    scheme !== "https:"
  ) {
    throw new PairUriError(
      "INVALID_ENDPOINT",
      `Unsupported endpoint scheme: ${parsed.protocol}`,
    );
  }
  if (!parsed.host) {
    throw new PairUriError("INVALID_ENDPOINT", "Endpoint URL is missing host");
  }
  if (parsed.username || parsed.password) {
    throw new PairUriError(
      "INVALID_ENDPOINT",
      "Endpoint URL must not contain credentials",
    );
  }
  return trimmed;
}

export function isPairUriExpired(
  payload: Pick<ParsedPairUri, "expiresAt">,
  now: Date = new Date(),
): boolean {
  if (!payload.expiresAt) return false;
  const parsedMs = Date.parse(payload.expiresAt);
  if (Number.isNaN(parsedMs)) return false;
  return now.getTime() > parsedMs;
}

export function parsePairUri(rawInput: string): ParsedPairUri {
  const raw = rawInput.replace(/^[ \t]+|[ \t]+$/gu, "");
  if (!raw) {
    throw new PairUriError("EMPTY", "Pairing URI is empty");
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new PairUriError(
        "CONTROL_CHARS",
        "Pairing URI contains control characters",
      );
    }
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(raw);
  } catch {
    throw new PairUriError("INVALID_URI", "Invalid pairing URI syntax");
  }

  const scheme = parsedUrl.protocol.replace(/:$/u, "").toLowerCase();
  if (scheme !== CANONICAL_PAIRING_SCHEME && scheme !== LEGACY_PAIRING_SCHEME) {
    throw new PairUriError(
      "UNSUPPORTED_SCHEME",
      `Unsupported pairing scheme: ${scheme}`,
    );
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new PairUriError(
      "INVALID_TARGET",
      "Pairing URI must not contain userinfo",
    );
  }
  const host = parsedUrl.hostname.toLowerCase();
  const pathname = parsedUrl.pathname;
  if (host !== PAIRING_HOST || (pathname !== "" && pathname !== "/")) {
    throw new PairUriError(
      "INVALID_TARGET",
      `Invalid pairing target: ${parsedUrl.host}${pathname}`,
    );
  }

  const encodedData = parsedUrl.searchParams.get("d")?.trim() ?? "";
  if (!encodedData) {
    throw new PairUriError(
      "MISSING_DATA",
      "Pairing URI is missing required query parameter d",
    );
  }

  let jsonText: string;
  try {
    const bytes = decodeBase64Url(encodedData);
    jsonText = textDecoder.decode(bytes);
  } catch {
    throw new PairUriError(
      "INVALID_ENCODING",
      "Could not decode base64url pairing payload",
    );
  }

  let payload: RawPairPayload;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    payload = parsed;
  } catch {
    throw new PairUriError("INVALID_JSON", "Pairing payload is not valid JSON");
  }

  if (payload.v !== PAIRING_PROTOCOL_VERSION) {
    throw new PairUriError(
      "UNSUPPORTED_VERSION",
      `Unsupported pairing protocol version: ${String(payload.v)}`,
    );
  }

  if (typeof payload.host_key !== "string") {
    throw new PairUriError("INVALID_HOST_KEY", "Missing host_key");
  }
  let hostPublicKey: Uint8Array;
  try {
    hostPublicKey = parseKey(payload.host_key);
  } catch {
    throw new PairUriError(
      "INVALID_HOST_KEY",
      "host_key must decode to 32 bytes",
    );
  }

  const invite =
    typeof payload.invite === "string" ? payload.invite.trim() : "";
  if (!invite || invite.length > 256 || !SAFE_TOKEN_RE.test(invite)) {
    throw new PairUriError("INVALID_INVITE", "Invalid pairing invite token");
  }

  const rawName = typeof payload.name === "string" ? payload.name.trim() : "";
  const name = rawName ? rawName.slice(0, 128) : "Desktop";
  const expiresAt =
    typeof payload.expires_at === "string" && payload.expires_at.trim()
      ? payload.expires_at.trim()
      : undefined;

  const lan: string[] = [];
  const tailscale: string[] = [];
  const vpn: string[] = [];
  const seenDirect = new Set<string>();
  if (Array.isArray(payload.lan)) {
    for (const entry of payload.lan) {
      if (typeof entry !== "string" || !entry.trim()) continue;
      const cleanUrl = validateEndpointUrl(entry);
      if (seenDirect.has(cleanUrl)) continue;
      seenDirect.add(cleanUrl);
      if (isTailscaleHostUrl(cleanUrl)) {
        tailscale.push(cleanUrl);
      } else {
        lan.push(cleanUrl);
      }
    }
  }
  if (Array.isArray(payload.vpn)) {
    for (const entry of payload.vpn) {
      if (typeof entry !== "string" || !entry.trim()) continue;
      const cleanUrl = validateEndpointUrl(entry);
      if (seenDirect.has(cleanUrl)) continue;
      seenDirect.add(cleanUrl);
      if (isTailscaleHostUrl(cleanUrl)) {
        tailscale.push(cleanUrl);
      } else {
        vpn.push(cleanUrl);
      }
    }
  }

  const relays: PairRelayEndpoint[] = [];
  const seenRelay = new Set<string>();
  const addRelay = (
    rawUrl: string,
    id: string,
    label: string,
    spkiPins?: string[],
  ) => {
    const cleanUrl = validateEndpointUrl(rawUrl);
    if (seenRelay.has(cleanUrl)) return;
    seenRelay.add(cleanUrl);
    relays.push({
      id,
      url: cleanUrl,
      label,
      ...(spkiPins && spkiPins.length > 0 ? { spkiPins } : {}),
    });
  };

  if (Array.isArray(payload.relays)) {
    for (let i = 0; i < payload.relays.length; i += 1) {
      const item = payload.relays[i] as RawPairRelay | null | undefined;
      if (!item || typeof item !== "object") continue;
      if (typeof item.url !== "string" || !item.url.trim()) continue;
      const id =
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim()
          : `relay-${i + 1}`;
      const label =
        typeof item.label === "string" && item.label.trim()
          ? item.label.trim()
          : id;
      const spkiPins = Array.isArray(item.spki_pins)
        ? item.spki_pins.filter(
            (pin): pin is string =>
              typeof pin === "string" && pin.trim().length > 0,
          )
        : undefined;
      addRelay(item.url, id, label, spkiPins);
    }
  }

  if (typeof payload.relay === "string" && payload.relay.trim()) {
    addRelay(payload.relay, "default", "Relay");
  }

  if (
    relays.length === 0 &&
    lan.length === 0 &&
    tailscale.length === 0 &&
    vpn.length === 0
  ) {
    throw new PairUriError(
      "NO_ENDPOINTS",
      "Pairing URI contains no relay, LAN, or virtual LAN endpoints",
    );
  }

  return {
    version: PAIRING_PROTOCOL_VERSION,
    name,
    hostKey: encodeKey(hostPublicKey),
    hostPublicKey,
    hostId: hostIdOf(hostPublicKey),
    invite,
    ...(expiresAt ? { expiresAt } : {}),
    lan,
    tailscale,
    vpn,
    relays,
  };
}

export function formatPairUri(
  input: {
    name?: string;
    hostKey: string;
    invite: string;
    expiresAt?: string;
    lan?: readonly string[];
    vpn?: readonly string[];
    relays?: readonly PairRelayEndpoint[];
  },
  scheme:
    | typeof CANONICAL_PAIRING_SCHEME
    | typeof LEGACY_PAIRING_SCHEME = CANONICAL_PAIRING_SCHEME,
): string {
  const hostPublicKey = parseKey(input.hostKey);
  const relays = (input.relays ?? []).map((relay) => ({
    id: relay.id,
    url: validateEndpointUrl(relay.url),
    label: relay.label,
    ...(relay.spkiPins && relay.spkiPins.length > 0
      ? { spki_pins: relay.spkiPins }
      : {}),
  }));
  const lan = (input.lan ?? []).map((url) => validateEndpointUrl(url));
  const vpn = (input.vpn ?? []).map((url) => validateEndpointUrl(url));
  if (relays.length === 0 && lan.length === 0 && vpn.length === 0) {
    throw new PairUriError(
      "NO_ENDPOINTS",
      "Pairing payload requires at least one endpoint",
    );
  }
  const payload = {
    v: PAIRING_PROTOCOL_VERSION,
    name: input.name?.trim() || "Desktop",
    host_key: encodeKey(hostPublicKey),
    invite: input.invite.trim(),
    ...(input.expiresAt ? { expires_at: input.expiresAt } : {}),
    ...(relays[0] ? { relay: relays[0].url } : {}),
    relays,
    lan,
    ...(vpn.length > 0 ? { vpn } : {}),
  };
  const encoded = encodeBase64Url(textEncoder.encode(JSON.stringify(payload)));
  return `${scheme}://${PAIRING_HOST}?d=${encoded}`;
}
