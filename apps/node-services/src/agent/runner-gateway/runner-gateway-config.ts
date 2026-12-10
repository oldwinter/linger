import { isIP } from "node:net";

import { serviceCredential } from "@linger/service-kit/node";

export interface RunnerGatewayConfiguration {
  /** The Gateway's HTTP origin, shared by the Local MCP Relay and Local Context. */
  readonly publicOrigin: string;
}

/** Setting AGENT_RUNNER_PUBLIC_GATEWAY_URL turns the Runner Gateway on. */
export const parseRunnerGatewayConfiguration = (
  environment: NodeJS.ProcessEnv,
): RunnerGatewayConfiguration | undefined => {
  const gatewayUrl = environment.AGENT_RUNNER_PUBLIC_GATEWAY_URL?.trim();
  if (!gatewayUrl) return undefined;
  const url = new URL(gatewayUrl);
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  else
    throw new TypeError("AGENT_RUNNER_PUBLIC_GATEWAY_URL must use ws or wss");
  return { publicOrigin: `${url.origin}/` };
};

export interface LocalContextRuntimeConfiguration {
  readonly publicOrigin: string;
  /** Signs the per-connection Context View content URL handed to Computers. */
  readonly contentSigningKey: string;
}

export const parseLocalContextRuntimeConfiguration = (
  configuration: RunnerGatewayConfiguration,
  environment: NodeJS.ProcessEnv,
): LocalContextRuntimeConfiguration => {
  const contentSigningKey = serviceCredential(
    "local-context-file-signing",
    environment,
  );
  if (!contentSigningKey) {
    throw new TypeError("LINGER_SECRET_SEED must be set");
  }
  return {
    publicOrigin: configuration.publicOrigin,
    contentSigningKey,
  };
};

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const FORBIDDEN_HOST_CHAR_RE = /[\s/@\\?#,']/u;

export const isLoopbackOrigin = (value: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  const hostname = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "");
  if (
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }
  if (isIP(hostname) === 4 && hostname.startsWith("127.")) {
    return true;
  }
  // IPv4-mapped IPv6 loopback (Node URL normalizes ::ffff:127.0.0.1 to ::ffff:7f00:1).
  if (
    hostname.startsWith("::ffff:127.") ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/u.test(hostname)
  ) {
    return true;
  }
  return false;
};

const normalizePeerIp = (raw: string | undefined): string => {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  const unwrapped = trimmed.startsWith("::ffff:")
    ? trimmed.slice("::ffff:".length)
    : trimmed;
  const zoneIdx = unwrapped.indexOf("%");
  return zoneIdx === -1 ? unwrapped : unwrapped.slice(0, zoneIdx);
};

const isRfc1918Ipv4 = (ip: string): boolean => {
  if (isIP(ip) !== 4) return false;
  const parts = ip.split(".");
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return (
    first === 10 ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31)
  );
};

const isPrivateNonTailscaleIpv6 = (ip: string): boolean => {
  if (isIP(ip) !== 6) return false;
  if (ip.startsWith("fd7a:115c:a1e0:")) return false;
  const colonIdx = ip.indexOf(":");
  if (colonIdx <= 0) return false;
  const firstGroup = Number.parseInt(ip.slice(0, colonIdx), 16);
  return Number.isFinite(firstGroup) && (firstGroup & 0xfe00) === 0xfc00;
};

const isTrustedProxyPeerAddress = (rawAddress: string | undefined): boolean => {
  const ip = normalizePeerIp(rawAddress);
  if (!ip) return false;
  if (ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."))) return true;
  return isRfc1918Ipv4(ip) || isPrivateNonTailscaleIpv6(ip);
};

const firstHeaderToken = (
  header: string | readonly string[] | undefined,
): string | undefined => {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return undefined;
  const first = raw.split(",", 1)[0]?.trim();
  return first || undefined;
};

export interface ConnectionPublicOriginInput {
  readonly configuredPublicOrigin: string | undefined;
  readonly remoteAddress?: string;
  readonly hostHeader?: string | readonly string[];
  readonly forwardedHostHeader?: string | readonly string[];
  readonly forwardedProtoHeader?: string | readonly string[];
}

/**
 * Resolves a per-connection Hub HTTP(S) origin for a Runner WebSocket upgrade
 * when the Agent Service itself is configured with a loopback origin (Desktop
 * Multi-Device / Tailscale Mesh Hub or local dev behind `tailscale serve`).
 *
 * Non-loopback deployments (cloud / explicit public origin) always keep their
 * configured origin and ignore request headers.
 */
export const resolveConnectionPublicOrigin = (
  input: ConnectionPublicOriginInput,
): string | undefined => {
  if (
    !input.configuredPublicOrigin ||
    !isLoopbackOrigin(input.configuredPublicOrigin)
  ) {
    return undefined;
  }
  const trustedProxy = isTrustedProxyPeerAddress(input.remoteAddress);
  const candidateHost = trustedProxy
    ? (firstHeaderToken(input.forwardedHostHeader) ??
      firstHeaderToken(input.hostHeader))
    : firstHeaderToken(input.hostHeader);
  if (
    !candidateHost ||
    candidateHost.length > 260 ||
    CONTROL_CHAR_RE.test(candidateHost) ||
    FORBIDDEN_HOST_CHAR_RE.test(candidateHost)
  ) {
    return undefined;
  }

  let scheme: "http" | "https" = "http";
  if (trustedProxy) {
    const forwardedProto = firstHeaderToken(
      input.forwardedProtoHeader,
    )?.toLowerCase();
    if (forwardedProto === "https") {
      scheme = "https";
    } else if (forwardedProto !== undefined && forwardedProto !== "http") {
      return undefined;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(`${scheme}://${candidateHost}`);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    isLoopbackOrigin(parsed.origin)
  ) {
    return undefined;
  }
  return parsed.origin;
};
