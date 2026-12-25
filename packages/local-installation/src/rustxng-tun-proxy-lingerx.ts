import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { AIRGAP_STATE_FILENAME } from "@linger/service-kit/airgap";

const lookupAll = promisify(dnsLookup);

const DEFAULT_ALLOWED_PORTS = new Set([80, 443]);
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENT_CONNECTIONS = 128;
const DEFAULT_TUN_INTERFACE_CACHE_MS = 1_000;

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "metadata.aliyun.internal",
]);

const BLOCKED_LOCAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".localdomain",
];

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_IPV4_LABEL_RE = /^(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)$/i;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export type NetworkInterfacesProvider = () => NodeJS.Dict<
  os.NetworkInterfaceInfo[]
>;

export type HostLookupFn = (
  hostname: string,
) => Promise<readonly LookupAddress[]>;

export interface AirgapCheckOptions {
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly statePath?: string;
}

export interface TargetResolutionOptions extends AirgapCheckOptions {
  readonly lookup?: HostLookupFn;
  readonly hasTunFakeIpInterface?: () => boolean;
}

export type TargetResolutionResult =
  | { readonly ok: true; readonly ips: readonly string[] }
  | {
      readonly ok: false;
      readonly reason:
        | "airgap_blocked"
        | "invalid_host"
        | "dns_error"
        | "non_public_ip";
    };

export interface RustXNGTunProxyOptions {
  readonly authToken?: string;
  readonly airgapStatePath?: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly lookup?: HostLookupFn;
  readonly networkInterfaces?: NetworkInterfacesProvider;
  readonly tunInterfaceCacheMs?: number;
  readonly allowedPorts?: ReadonlySet<number>;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxConcurrentConnections?: number;
  readonly dial?: (options: {
    readonly host: string;
    readonly port: number;
    readonly family: 4 | 6;
    readonly timeoutMs: number;
  }) => Socket;
}

export interface RustXNGTunProxyHandle {
  readonly port: number;
  readonly authToken: string;
  readonly proxyUrl: string;
  readonly close: () => Promise<void>;
}

function parseIpv4Octets(
  address: string,
): [number, number, number, number] | undefined {
  if (!net.isIPv4(address)) return undefined;
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => Number(part));
  if (
    octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  ) {
    return undefined;
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Groups(address: string): number[] | undefined {
  if (!net.isIPv6(address) || address.includes("%")) return undefined;
  let normalized = address.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const ipv4Tail = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!ipv4Tail) return undefined;
    const high = ((ipv4Tail[0] << 8) | ipv4Tail[1]).toString(16);
    const low = ((ipv4Tail[2] << 8) | ipv4Tail[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;
  const rawGroups =
    halves.length === 2
      ? [...left, ...Array<string>(missing).fill("0"), ...right]
      : left;
  if (rawGroups.length !== 8) return undefined;
  const groups: number[] = [];
  for (const part of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function unmapIpv4Address(rawIp: string): string | undefined {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes("%")) return undefined;
  if (net.isIPv4(trimmed)) return trimmed;
  const groups = parseIpv6Groups(trimmed);
  if (!groups) return undefined;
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
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }
  return undefined;
}

function isPublicIpv4Octets(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8
  if (a === 10) return false; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 (CGNAT / Alibaba IMDS)
  if (a === 127) return false; // 127.0.0.0/8
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 (link-local / cloud IMDS)
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24
  if (a === 192 && b === 168) return false; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 (benchmarking / TUN Fake-IP)
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}

/**
 * Reports whether `rawIp` is an IPv4 address (or IPv4-mapped IPv6 address) in
 * the RFC 2544 TUN Fake-IP pool (`198.18.0.0/15`).
 */
export function isTunFakeIpv4Address(rawIp: string): boolean {
  const ipv4 = unmapIpv4Address(rawIp);
  if (!ipv4) return false;
  const octets = parseIpv4Octets(ipv4);
  return (
    octets !== undefined &&
    octets[0] === 198 &&
    (octets[1] === 18 || octets[1] === 19)
  );
}

/**
 * Reports whether `rawIp` is a globally routable public unicast IPv4 or IPv6
 * address. Never treats `198.18.0.0/15` as public; Fake-IP allowance is gated
 * separately behind hostname validation, Air-Gapped Mode, and active local TUN
 * interface detection.
 */
export function isPublicUnicastIp(rawIp: string): boolean {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes("%")) return false;
  const unmappedV4 = unmapIpv4Address(trimmed);
  if (unmappedV4 !== undefined) {
    const octets = parseIpv4Octets(unmappedV4);
    return octets !== undefined && isPublicIpv4Octets(octets);
  }
  const groups = parseIpv6Groups(trimmed);
  if (!groups) return false;
  const [g0, g1, g2] = groups as [number, number, number];
  // Only global unicast 2000::/3 can be public (excludes ::/8, ::1, fc00::/7,
  // fe80::/10, fec0::/10, ff00::/8, 64:ff9b::/96, 64:ff9b:1::/48, 100::/64, 5f00::/16).
  if (g0 < 0x2000 || g0 > 0x3fff) return false;
  // 2002::/16 (6to4 tunneling) is disallowed.
  if (g0 === 0x2002) return false;
  // 2001::/32 (Teredo), 2001:2::/48 (benchmarking), 2001:10::/28, 2001:20::/28, 2001:db8::/32.
  if (g0 === 0x2001) {
    if (g1 === 0x0000) return false;
    if (g1 === 0x0002 && g2 === 0x0000) return false;
    if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return false;
    if (g1 === 0x0db8) return false;
  }
  // 3fff::/20 (RFC 9637 documentation).
  if (g0 === 0x3fff && g1 < 0x1000) return false;
  return true;
}

/**
 * Reports whether `hostname` is a validated non-IP public DNS hostname.
 * Rejects IP literals (including non-canonical numeric/octal/hex IPv4),
 * single-label names, local/intranet suffixes, and cloud metadata hostnames.
 */
export function isValidPublicHostname(hostname: string): boolean {
  const trimmed = hostname.trim();
  if (!trimmed) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  const clean = trimmed.toLowerCase().replace(/\.$/, "");
  if (!clean || clean.length > 253 || !clean.includes(".")) return false;
  if (clean.startsWith("[") || clean.includes(":") || net.isIP(clean) !== 0) {
    return false;
  }
  if (clean === "localhost" || BLOCKED_METADATA_HOSTS.has(clean)) {
    return false;
  }
  for (const suffix of BLOCKED_LOCAL_SUFFIXES) {
    if (clean.endsWith(suffix)) return false;
  }
  const labels = clean.split(".");
  if (labels.some((label) => !DNS_LABEL_RE.test(label))) {
    return false;
  }
  // Reject non-canonical numeric/octal/hex IPv4 forms such as 0177.0.0.1, 127.1, 0x7f.0.0.1.
  if (labels.every((label) => NUMERIC_IPV4_LABEL_RE.test(label))) {
    return false;
  }
  return true;
}

/**
 * Reports whether this host currently has a non-internal IPv4 network interface
 * holding an address in `198.18.0.0/15` (Clash / FlClash / Mihomo / Surge TUN
 * Fake-IP virtual interface).
 */
export function hasActiveTunFakeIpInterface(
  getNetworkInterfaces: NetworkInterfacesProvider = os.networkInterfaces,
): boolean {
  let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  try {
    interfaces = getNetworkInterfaces();
  } catch {
    return false;
  }
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal) continue;
      const family = info.family as string | number;
      if (family !== "IPv4" && family !== 4) continue;
      if (isTunFakeIpv4Address(info.address)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Reports whether Air-Gapped Mode is enabled via `LINGER_AIRGAP_MODE` or
 * `<LINGER_HOME>/airgap-state.json`. Fails closed when the state file exists
 * but is unreadable or corrupt.
 */
export function isAirgapActiveForRustXNG(
  options: AirgapCheckOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const rawEnv = env.LINGER_AIRGAP_MODE?.trim().toLowerCase();
  if (
    rawEnv === "1" ||
    rawEnv === "true" ||
    rawEnv === "yes" ||
    rawEnv === "on"
  ) {
    return true;
  }
  const statePath = options.statePath?.trim();
  if (!statePath) return false;
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return false;
    return true;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.enabled !== "boolean"
    ) {
      return true;
    }
    return parsed.enabled;
  } catch {
    return true;
  }
}

/**
 * Resolves the `<LINGER_HOME>/airgap-state.json` path from an instance root
 * (`<LINGER_HOME>/instances/<name>`) or explicit `LINGER_HOME`.
 */
export function resolveAirgapStatePath(
  instanceRoot: string,
  env?: Readonly<NodeJS.ProcessEnv>,
): string {
  const configuredHome = env?.LINGER_HOME?.trim();
  if (configuredHome) {
    return path.join(path.resolve(configuredHome), AIRGAP_STATE_FILENAME);
  }
  const resolvedRoot = path.resolve(instanceRoot);
  const parentDir = path.dirname(resolvedRoot);
  const baseHome =
    path.basename(parentDir) === "instances"
      ? path.dirname(parentDir)
      : resolvedRoot;
  return path.join(baseHome, AIRGAP_STATE_FILENAME);
}

/**
 * Reports whether `proxyEnv` already contains a configured HTTP or HTTPS proxy.
 */
export function hasConfiguredHttpProxy(
  proxyEnv: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(proxyEnv).some(([key, value]) => {
    const upper = key.toUpperCase();
    return (
      (upper === "HTTP_PROXY" || upper === "HTTPS_PROXY") &&
      value.trim().length > 0
    );
  });
}

function defaultHostLookup(
  hostname: string,
): Promise<readonly LookupAddress[]> {
  return lookupAll(hostname, { all: true, verbatim: true });
}

/**
 * Validates `hostname` and resolves its allowed target IP addresses.
 * Permits `198.18.0.0/15` only for validated non-IP public hostnames when
 * Air-Gapped Mode is off and an active local TUN Fake-IP interface exists.
 */
export async function resolveAllowedTargetIps(
  hostname: string,
  options: TargetResolutionOptions = {},
): Promise<TargetResolutionResult> {
  if (
    isAirgapActiveForRustXNG({
      env: options.env,
      statePath: options.statePath,
    })
  ) {
    return { ok: false, reason: "airgap_blocked" };
  }
  if (!isValidPublicHostname(hostname)) {
    return { ok: false, reason: "invalid_host" };
  }
  const lookup = options.lookup ?? defaultHostLookup;
  let records: readonly LookupAddress[];
  try {
    records = await lookup(hostname);
  } catch {
    return { ok: false, reason: "dns_error" };
  }
  if (!records.length) {
    return { ok: false, reason: "dns_error" };
  }

  let checkedTun = false;
  let tunActive = false;
  const isTunActive = (): boolean => {
    if (!checkedTun) {
      checkedTun = true;
      tunActive = options.hasTunFakeIpInterface
        ? options.hasTunFakeIpInterface()
        : hasActiveTunFakeIpInterface();
    }
    return tunActive;
  };

  const ipv4s: string[] = [];
  const ipv6s: string[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    const raw = record.address?.trim();
    if (!raw) continue;
    const unmapped = unmapIpv4Address(raw);
    if (isPublicUnicastIp(raw)) {
      const normalized = unmapped ?? raw;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        if (net.isIPv4(normalized)) ipv4s.push(normalized);
        else ipv6s.push(normalized);
      }
      continue;
    }
    if (unmapped && isTunFakeIpv4Address(unmapped) && isTunActive()) {
      if (!seen.has(unmapped)) {
        seen.add(unmapped);
        ipv4s.push(unmapped);
      }
    }
  }
  const ordered = [...ipv4s, ...ipv6s];
  if (ordered.length === 0) {
    return { ok: false, reason: "non_public_ip" };
  }
  return { ok: true, ips: ordered };
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseConnectAuthority(
  authority: string | undefined,
  allowedPorts: ReadonlySet<number>,
): { readonly host: string; readonly port: number } | undefined {
  if (!authority) return undefined;
  const trimmed = authority.trim();
  if (
    !trimmed ||
    trimmed.startsWith("[") ||
    trimmed.includes("@") ||
    trimmed.includes("/")
  ) {
    return undefined;
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon <= 0 || trimmed.indexOf(":") !== colon) return undefined;
  const host = trimmed.slice(0, colon);
  const portText = trimmed.slice(colon + 1);
  if (!/^\d{1,5}$/.test(portText)) return undefined;
  const port = Number(portText);
  if (!allowedPorts.has(port)) return undefined;
  return { host, port };
}

function sanitizeForwardHeaders(
  headers: http.IncomingHttpHeaders,
  hostHeader: string,
): Record<string, string | string[]> {
  const connectionTokens = new Set<string>();
  const rawConn = headers.connection;
  if (typeof rawConn === "string") {
    for (const token of rawConn.split(",")) {
      const clean = token.trim().toLowerCase();
      if (clean) connectionTokens.add(clean);
    }
  }
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    out[name] = value;
  }
  out.host = hostHeader;
  return out;
}

function dialPinnedAddress(
  ips: readonly string[],
  port: number,
  timeoutMs: number,
  dial: NonNullable<RustXNGTunProxyOptions["dial"]>,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let index = 0;
    let lastError: Error = new Error("No allowed target addresses.");

    const tryNext = (): void => {
      if (index >= ips.length) {
        reject(lastError);
        return;
      }
      const host = ips[index++]!;
      const family: 4 | 6 = net.isIPv4(host) ? 4 : 6;
      const socket = dial({ host, port, family, timeoutMs });
      let settled = false;

      const onConnect = (): void => {
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        socket.removeListener("error", onError);
        socket.removeListener("timeout", onTimeout);
        resolve(socket);
      };
      const failAttempt = (error: Error): void => {
        if (settled) return;
        settled = true;
        lastError = error;
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onError);
        socket.removeListener("timeout", onTimeout);
        socket.destroy();
        tryNext();
      };
      const onError = (error: Error): void => failAttempt(error);
      const onTimeout = (): void =>
        failAttempt(new Error("Upstream connection timed out."));

      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("timeout", onTimeout);
      socket.setTimeout(timeoutMs);
    };

    tryNext();
  });
}

function writeConnectError(
  socket: Socket,
  statusLine: string,
  headers = "",
): void {
  if (!socket.destroyed && socket.writable) {
    socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n${headers}\r\n`);
  }
  socket.destroy();
}

/**
 * Starts a hardened, authenticated, loopback-only HTTP/HTTPS forward proxy for
 * RustXNG that enforces Air-Gapped Mode and SSRF checks while permitting DNS
 * answers in `198.18.0.0/15` when an active local TUN Fake-IP interface exists.
 */
export async function createRustXNGTunProxyServer(
  options: RustXNGTunProxyOptions = {},
): Promise<RustXNGTunProxyHandle> {
  const authToken = options.authToken ?? randomBytes(24).toString("hex");
  const expectedAuth = `Basic ${Buffer.from(`linger:${authToken}`).toString("base64")}`;
  const allowedPorts = options.allowedPorts ?? DEFAULT_ALLOWED_PORTS;
  const connectTimeoutMs =
    options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxConcurrentConnections =
    options.maxConcurrentConnections ?? DEFAULT_MAX_CONCURRENT_CONNECTIONS;
  const tunCacheMs =
    options.tunInterfaceCacheMs ?? DEFAULT_TUN_INTERFACE_CACHE_MS;
  const getInterfaces = options.networkInterfaces ?? os.networkInterfaces;
  const dialFn =
    options.dial ??
    (({ host, port, family }) =>
      net.connect({ host, port, family, autoSelectFamily: false }));

  let cachedTunValue = false;
  let cachedTunAt = -Infinity;
  const hasTunActive = (): boolean => {
    const now = Date.now();
    if (tunCacheMs <= 0 || now - cachedTunAt >= tunCacheMs) {
      cachedTunValue = hasActiveTunFakeIpInterface(getInterfaces);
      cachedTunAt = now;
    }
    return cachedTunValue;
  };

  let activeConnections = 0;
  const trackedSockets = new Set<Socket>();

  const isAuthorized = (req: IncomingMessage): boolean => {
    const header = req.headers["proxy-authorization"];
    return (
      typeof header === "string" && constantTimeEquals(header, expectedAuth)
    );
  };

  const server = http.createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      if (!isAuthorized(req)) {
        res.writeHead(407, {
          "Proxy-Authenticate": 'Basic realm="Linger RustXNG"',
          Connection: "close",
        });
        res.end();
        return;
      }
      if (activeConnections >= maxConcurrentConnections) {
        res.writeHead(503, { Connection: "close" });
        res.end();
        return;
      }
      let targetUrl: URL;
      try {
        targetUrl = new URL(req.url ?? "");
      } catch {
        res.writeHead(400, { Connection: "close" });
        res.end();
        return;
      }
      if (
        targetUrl.protocol !== "http:" ||
        targetUrl.username ||
        targetUrl.password
      ) {
        res.writeHead(403, { Connection: "close" });
        res.end();
        return;
      }
      const port = targetUrl.port ? Number(targetUrl.port) : 80;
      if (!allowedPorts.has(port)) {
        res.writeHead(403, { Connection: "close" });
        res.end();
        return;
      }
      activeConnections += 1;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        activeConnections = Math.max(0, activeConnections - 1);
      };
      res.once("close", release);

      void (async () => {
        const resolved = await resolveAllowedTargetIps(targetUrl.hostname, {
          env: options.env,
          statePath: options.airgapStatePath,
          lookup: options.lookup,
          hasTunFakeIpInterface: hasTunActive,
        });
        if (!resolved.ok) {
          const status = resolved.reason === "dns_error" ? 502 : 403;
          res.writeHead(status, { Connection: "close" });
          res.end();
          release();
          return;
        }
        const pinnedIp = resolved.ips[0]!;
        const family: 4 | 6 = net.isIPv4(pinnedIp) ? 4 : 6;
        const headers = sanitizeForwardHeaders(req.headers, targetUrl.host);
        const upstreamReq = http.request(
          {
            host: pinnedIp,
            port,
            family,
            method: req.method ?? "GET",
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers,
            timeout: connectTimeoutMs,
            createConnection: () =>
              dialFn({
                host: pinnedIp,
                port,
                family,
                timeoutMs: connectTimeoutMs,
              }),
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            upstreamRes.pipe(res);
          },
        );
        upstreamReq.setTimeout(idleTimeoutMs, () => {
          upstreamReq.destroy(new Error("Upstream HTTP request timed out."));
        });
        upstreamReq.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(502, { Connection: "close" });
          }
          res.end();
          release();
        });
        req.on("error", () => {
          upstreamReq.destroy();
          release();
        });
        req.pipe(upstreamReq);
      })();
    },
  );

  server.on(
    "connect",
    (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
      trackedSockets.add(clientSocket);
      clientSocket.once("close", () => trackedSockets.delete(clientSocket));

      if (!isAuthorized(req)) {
        writeConnectError(
          clientSocket,
          "407 Proxy Authentication Required",
          'Proxy-Authenticate: Basic realm="Linger RustXNG"\r\n',
        );
        return;
      }
      if (activeConnections >= maxConcurrentConnections) {
        writeConnectError(clientSocket, "503 Service Unavailable");
        return;
      }
      const target = parseConnectAuthority(req.url, allowedPorts);
      if (!target) {
        writeConnectError(clientSocket, "403 Forbidden");
        return;
      }

      activeConnections += 1;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        activeConnections = Math.max(0, activeConnections - 1);
      };
      clientSocket.once("close", release);

      void (async () => {
        const resolved = await resolveAllowedTargetIps(target.host, {
          env: options.env,
          statePath: options.airgapStatePath,
          lookup: options.lookup,
          hasTunFakeIpInterface: hasTunActive,
        });
        if (!resolved.ok) {
          const status =
            resolved.reason === "dns_error"
              ? "502 Bad Gateway"
              : "403 Forbidden";
          writeConnectError(clientSocket, status);
          release();
          return;
        }
        let upstream: Socket;
        try {
          upstream = await dialPinnedAddress(
            resolved.ips,
            target.port,
            connectTimeoutMs,
            dialFn,
          );
        } catch {
          writeConnectError(clientSocket, "502 Bad Gateway");
          release();
          return;
        }

        if (clientSocket.destroyed) {
          upstream.destroy();
          release();
          return;
        }
        trackedSockets.add(upstream);
        upstream.once("close", () => trackedSockets.delete(upstream));

        clientSocket.setTimeout(idleTimeoutMs, () => {
          clientSocket.destroy();
          upstream.destroy();
        });
        upstream.setTimeout(idleTimeoutMs, () => {
          upstream.destroy();
          clientSocket.destroy();
        });

        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);

        const teardown = (): void => {
          if (!upstream.destroyed) upstream.destroy();
          if (!clientSocket.destroyed) clientSocket.destroy();
          release();
        };
        upstream.on("error", teardown);
        clientSocket.on("error", teardown);
        upstream.once("close", () => {
          if (!clientSocket.destroyed) clientSocket.end();
          release();
        });
        clientSocket.once("close", () => {
          if (!upstream.destroyed) upstream.end();
          release();
        });
      })();
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("RustXNG TUN proxy failed to bind a loopback TCP port.");
  }

  return {
    port: address.port,
    authToken,
    proxyUrl: `http://linger:${authToken}@127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of trackedSockets) {
          sock.destroy();
        }
        trackedSockets.clear();
        server.close(() => resolve());
      }),
  };
}

/**
 * Generates the self-contained, zero-dependency ESM supervisor wrapper written
 * into `<instanceRoot>/native/rustxng-tun-proxy.mjs` so bundled Desktop
 * installers and source runs share identical TUN Fake-IP proxy enforcement
 * without requiring separate bundler entrypoints.
 */
export function buildRustXNGTunProxyWrapperSource(): string {
  return `// Managed by LingerX. Hardened loopback proxy wrapper for Native RustXNG.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { promisify } from "node:util";

const lookupAll = promisify(dnsLookup);
const ALLOWED_PORTS = new Set([80, 443]);
const CONNECT_TIMEOUT_MS = 5000;
const IDLE_TIMEOUT_MS = 30000;
const MAX_CONCURRENT_CONNECTIONS = 128;
const TUN_CACHE_MS = 1000;
const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "metadata.aliyun.internal",
]);
const BLOCKED_LOCAL_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".localdomain",
];
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NUMERIC_IPV4_LABEL_RE = /^(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)$/i;
const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function parseArgs(argv) {
  let airgapStatePath = "";
  let executable = "";
  let childArgs = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      childArgs = argv.slice(i + 1);
      break;
    }
    if (arg === "--airgap-state" && i + 1 < argv.length) {
      airgapStatePath = argv[++i];
    } else if (arg === "--exec" && i + 1 < argv.length) {
      executable = argv[++i];
    }
  }
  if (!executable) {
    throw new Error("Missing --exec argument for RustXNG wrapper.");
  }
  return { airgapStatePath, executable, childArgs };
}

function parseIpv4Octets(address) {
  if (!net.isIPv4(address)) return undefined;
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => Number(part));
  if (octets.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return undefined;
  return octets;
}

function parseIpv6Groups(address) {
  if (!net.isIPv6(address) || address.includes("%")) return undefined;
  let normalized = address.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const tail = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!tail) return undefined;
    const high = ((tail[0] << 8) | tail[1]).toString(16);
    const low = ((tail[2] << 8) | tail[3]).toString(16);
    normalized = normalized.slice(0, lastColon + 1) + high + ":" + low;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;
  const rawGroups = halves.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (rawGroups.length !== 8) return undefined;
  const groups = [];
  for (const part of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
    groups.push(Number.parseInt(part, 16));
  }
  return groups;
}

function unmapIpv4Address(rawIp) {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes("%")) return undefined;
  if (net.isIPv4(trimmed)) return trimmed;
  const groups = parseIpv6Groups(trimmed);
  if (!groups) return undefined;
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return (
      (groups[6] >> 8) +
      "." +
      (groups[6] & 0xff) +
      "." +
      (groups[7] >> 8) +
      "." +
      (groups[7] & 0xff)
    );
  }
  return undefined;
}

function isPublicIpv4Octets(octets) {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function isTunFakeIpv4Address(rawIp) {
  const ipv4 = unmapIpv4Address(rawIp);
  if (!ipv4) return false;
  const octets = parseIpv4Octets(ipv4);
  return octets !== undefined && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

function isPublicUnicastIp(rawIp) {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed.includes("%")) return false;
  const unmappedV4 = unmapIpv4Address(trimmed);
  if (unmappedV4 !== undefined) {
    const octets = parseIpv4Octets(unmappedV4);
    return octets !== undefined && isPublicIpv4Octets(octets);
  }
  const groups = parseIpv6Groups(trimmed);
  if (!groups) return false;
  const [g0, g1, g2] = groups;
  if (g0 < 0x2000 || g0 > 0x3fff) return false;
  if (g0 === 0x2002) return false;
  if (g0 === 0x2001) {
    if (g1 === 0x0000) return false;
    if (g1 === 0x0002 && g2 === 0x0000) return false;
    if ((g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020) return false;
    if (g1 === 0x0db8) return false;
  }
  if (g0 === 0x3fff && g1 < 0x1000) return false;
  return true;
}

function isValidPublicHostname(hostname) {
  const trimmed = hostname.trim();
  if (!trimmed) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  const clean = trimmed.toLowerCase().replace(/\\.$/, "");
  if (!clean || clean.length > 253 || !clean.includes(".")) return false;
  if (clean.startsWith("[") || clean.includes(":") || net.isIP(clean) !== 0) return false;
  if (clean === "localhost" || BLOCKED_METADATA_HOSTS.has(clean)) return false;
  for (const suffix of BLOCKED_LOCAL_SUFFIXES) {
    if (clean.endsWith(suffix)) return false;
  }
  const labels = clean.split(".");
  if (labels.some((label) => !DNS_LABEL_RE.test(label))) return false;
  if (labels.every((label) => NUMERIC_IPV4_LABEL_RE.test(label))) return false;
  return true;
}

function hasActiveTunFakeIpInterface() {
  let interfaces;
  try {
    interfaces = os.networkInterfaces();
  } catch {
    return false;
  }
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal) continue;
      if (info.family !== "IPv4" && info.family !== 4) continue;
      if (isTunFakeIpv4Address(info.address)) return true;
    }
  }
  return false;
}

function isAirgapActive(airgapStatePath) {
  const rawEnv = process.env.LINGER_AIRGAP_MODE?.trim().toLowerCase();
  if (rawEnv === "1" || rawEnv === "true" || rawEnv === "yes" || rawEnv === "on") {
    return true;
  }
  if (!airgapStatePath) return false;
  let raw;
  try {
    raw = readFileSync(airgapStatePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    return true;
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.enabled !== "boolean"
    ) {
      return true;
    }
    return parsed.enabled;
  } catch {
    return true;
  }
}

function constantTimeEquals(left, right) {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseConnectAuthority(authority) {
  if (!authority) return undefined;
  const trimmed = authority.trim();
  if (!trimmed || trimmed.startsWith("[") || trimmed.includes("@") || trimmed.includes("/")) {
    return undefined;
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon <= 0 || trimmed.indexOf(":") !== colon) return undefined;
  const host = trimmed.slice(0, colon);
  const portText = trimmed.slice(colon + 1);
  if (!/^\\d{1,5}$/.test(portText)) return undefined;
  const port = Number(portText);
  if (!ALLOWED_PORTS.has(port)) return undefined;
  return { host, port };
}

function sanitizeForwardHeaders(headers, hostHeader) {
  const connectionTokens = new Set();
  if (typeof headers.connection === "string") {
    for (const token of headers.connection.split(",")) {
      const clean = token.trim().toLowerCase();
      if (clean) connectionTokens.add(clean);
    }
  }
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue;
    out[name] = value;
  }
  out.host = hostHeader;
  return out;
}

function dialPinnedAddress(ips, port) {
  return new Promise((resolve, reject) => {
    let index = 0;
    let lastError = new Error("No allowed target addresses.");
    const tryNext = () => {
      if (index >= ips.length) {
        reject(lastError);
        return;
      }
      const host = ips[index++];
      const family = net.isIPv4(host) ? 4 : 6;
      const socket = net.connect({ host, port, family, autoSelectFamily: false });
      let settled = false;
      const onConnect = () => {
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        socket.removeListener("error", onError);
        socket.removeListener("timeout", onTimeout);
        resolve(socket);
      };
      const failAttempt = (error) => {
        if (settled) return;
        settled = true;
        lastError = error;
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onError);
        socket.removeListener("timeout", onTimeout);
        socket.destroy();
        tryNext();
      };
      const onError = (error) => failAttempt(error);
      const onTimeout = () => failAttempt(new Error("Upstream connection timed out."));
      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("timeout", onTimeout);
      socket.setTimeout(CONNECT_TIMEOUT_MS);
    };
    tryNext();
  });
}

function writeConnectError(socket, statusLine, headers = "") {
  if (!socket.destroyed && socket.writable) {
    socket.end("HTTP/1.1 " + statusLine + "\\r\\nConnection: close\\r\\n" + headers + "\\r\\n");
  }
  socket.destroy();
}

function mergeNoProxy(existing) {
  const entries = (existing || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const loopback of ["localhost", "127.0.0.1", "::1"]) {
    if (!entries.includes(loopback)) entries.push(loopback);
  }
  return entries.join(",");
}

async function main() {
  const { airgapStatePath, executable, childArgs } = parseArgs(process.argv.slice(2));
  const authToken = randomBytes(24).toString("hex");
  const expectedAuth = "Basic " + Buffer.from("linger:" + authToken).toString("base64");
  let cachedTunValue = false;
  let cachedTunAt = -Infinity;
  const hasTunActive = () => {
    const now = Date.now();
    if (now - cachedTunAt >= TUN_CACHE_MS) {
      cachedTunValue = hasActiveTunFakeIpInterface();
      cachedTunAt = now;
    }
    return cachedTunValue;
  };
  const resolveAllowedIps = async (hostname) => {
    if (isAirgapActive(airgapStatePath)) return { ok: false, reason: "airgap_blocked" };
    if (!isValidPublicHostname(hostname)) return { ok: false, reason: "invalid_host" };
    let records;
    try {
      records = await lookupAll(hostname, { all: true, verbatim: true });
    } catch {
      return { ok: false, reason: "dns_error" };
    }
    if (!records.length) return { ok: false, reason: "dns_error" };
    const ipv4s = [];
    const ipv6s = [];
    const seen = new Set();
    let checkedTun = false;
    let tunActive = false;
    for (const record of records) {
      const raw = record.address && record.address.trim();
      if (!raw) continue;
      const unmapped = unmapIpv4Address(raw);
      if (isPublicUnicastIp(raw)) {
        const normalized = unmapped || raw;
        if (!seen.has(normalized)) {
          seen.add(normalized);
          if (net.isIPv4(normalized)) ipv4s.push(normalized);
          else ipv6s.push(normalized);
        }
        continue;
      }
      if (unmapped && isTunFakeIpv4Address(unmapped)) {
        if (!checkedTun) {
          checkedTun = true;
          tunActive = hasTunActive();
        }
        if (tunActive && !seen.has(unmapped)) {
          seen.add(unmapped);
          ipv4s.push(unmapped);
        }
      }
    }
    const ordered = [...ipv4s, ...ipv6s];
    return ordered.length > 0 ? { ok: true, ips: ordered } : { ok: false, reason: "non_public_ip" };
  };

  let activeConnections = 0;
  const trackedSockets = new Set();
  const isAuthorized = (req) => {
    const header = req.headers["proxy-authorization"];
    return typeof header === "string" && constantTimeEquals(header, expectedAuth);
  };

  const server = http.createServer((req, res) => {
    if (!isAuthorized(req)) {
      res.writeHead(407, {
        "Proxy-Authenticate": 'Basic realm="Linger RustXNG"',
        Connection: "close",
      });
      res.end();
      return;
    }
    if (activeConnections >= MAX_CONCURRENT_CONNECTIONS) {
      res.writeHead(503, { Connection: "close" });
      res.end();
      return;
    }
    let targetUrl;
    try {
      targetUrl = new URL(req.url || "");
    } catch {
      res.writeHead(400, { Connection: "close" });
      res.end();
      return;
    }
    if (targetUrl.protocol !== "http:" || targetUrl.username || targetUrl.password) {
      res.writeHead(403, { Connection: "close" });
      res.end();
      return;
    }
    const port = targetUrl.port ? Number(targetUrl.port) : 80;
    if (!ALLOWED_PORTS.has(port)) {
      res.writeHead(403, { Connection: "close" });
      res.end();
      return;
    }
    activeConnections += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeConnections = Math.max(0, activeConnections - 1);
    };
    res.once("close", release);

    void (async () => {
      const resolved = await resolveAllowedIps(targetUrl.hostname);
      if (!resolved.ok) {
        res.writeHead(resolved.reason === "dns_error" ? 502 : 403, { Connection: "close" });
        res.end();
        release();
        return;
      }
      const pinnedIp = resolved.ips[0];
      const family = net.isIPv4(pinnedIp) ? 4 : 6;
      const headers = sanitizeForwardHeaders(req.headers, targetUrl.host);
      const upstreamReq = http.request(
        {
          host: pinnedIp,
          port,
          family,
          method: req.method || "GET",
          path: targetUrl.pathname + targetUrl.search,
          headers,
          timeout: CONNECT_TIMEOUT_MS,
          createConnection: () => net.connect({ host: pinnedIp, port, family, autoSelectFamily: false }),
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );
      upstreamReq.setTimeout(IDLE_TIMEOUT_MS, () => {
        upstreamReq.destroy(new Error("Upstream HTTP request timed out."));
      });
      upstreamReq.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { Connection: "close" });
        res.end();
        release();
      });
      req.on("error", () => {
        upstreamReq.destroy();
        release();
      });
      req.pipe(upstreamReq);
    })();
  });

  server.on("connect", (req, clientSocket, head) => {
    trackedSockets.add(clientSocket);
    clientSocket.once("close", () => trackedSockets.delete(clientSocket));
    if (!isAuthorized(req)) {
      writeConnectError(
        clientSocket,
        "407 Proxy Authentication Required",
        'Proxy-Authenticate: Basic realm="Linger RustXNG"\\r\\n',
      );
      return;
    }
    if (activeConnections >= MAX_CONCURRENT_CONNECTIONS) {
      writeConnectError(clientSocket, "503 Service Unavailable");
      return;
    }
    const target = parseConnectAuthority(req.url);
    if (!target) {
      writeConnectError(clientSocket, "403 Forbidden");
      return;
    }
    activeConnections += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeConnections = Math.max(0, activeConnections - 1);
    };
    clientSocket.once("close", release);

    void (async () => {
      const resolved = await resolveAllowedIps(target.host);
      if (!resolved.ok) {
        writeConnectError(clientSocket, resolved.reason === "dns_error" ? "502 Bad Gateway" : "403 Forbidden");
        release();
        return;
      }
      let upstream;
      try {
        upstream = await dialPinnedAddress(resolved.ips, target.port);
      } catch {
        writeConnectError(clientSocket, "502 Bad Gateway");
        release();
        return;
      }
      if (clientSocket.destroyed) {
        upstream.destroy();
        release();
        return;
      }
      trackedSockets.add(upstream);
      upstream.once("close", () => trackedSockets.delete(upstream));
      clientSocket.setTimeout(IDLE_TIMEOUT_MS, () => {
        clientSocket.destroy();
        upstream.destroy();
      });
      upstream.setTimeout(IDLE_TIMEOUT_MS, () => {
        upstream.destroy();
        clientSocket.destroy();
      });
      clientSocket.write("HTTP/1.1 200 Connection Established\\r\\n\\r\\n");
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      const teardown = () => {
        if (!upstream.destroyed) upstream.destroy();
        if (!clientSocket.destroyed) clientSocket.destroy();
        release();
      };
      upstream.on("error", teardown);
      clientSocket.on("error", teardown);
      upstream.once("close", () => {
        if (!clientSocket.destroyed) clientSocket.end();
        release();
      });
      clientSocket.once("close", () => {
        if (!upstream.destroyed) upstream.end();
        release();
      });
    })();
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("RustXNG TUN proxy failed to bind a loopback TCP port.");
  }
  const proxyUrl = "http://linger:" + authToken + "@127.0.0.1:" + address.port;
  const childEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (value !== undefined && upper !== "HTTP_PROXY" && upper !== "HTTPS_PROXY" && upper !== "NO_PROXY") {
      childEnv[key] = value;
    }
  }
  const existingNoProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? "";
  childEnv.HTTP_PROXY = proxyUrl;
  childEnv.HTTPS_PROXY = proxyUrl;
  childEnv.NO_PROXY = mergeNoProxy(existingNoProxy);

  const child = spawn(executable, childArgs, {
    env: childEnv,
    stdio: "inherit",
    windowsHide: true,
  });

  const closeProxy = () => {
    for (const sock of trackedSockets) sock.destroy();
    trackedSockets.clear();
    server.close();
  };

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      try {
        child.kill(signal);
      } catch {
        // Child already exited.
      }
    });
  }

  child.once("error", (error) => {
    process.stderr.write("Failed to launch RustXNG under TUN proxy wrapper: " + error.message + "\\n");
    closeProxy();
    process.exit(1);
  });

  child.once("exit", (code, signal) => {
    closeProxy();
    if (signal) {
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(1);
      }
      return;
    }
    process.exit(code ?? 1);
  });
}

main().catch((error) => {
  process.stderr.write((error && error.message ? error.message : String(error)) + "\\n");
  process.exit(1);
});
`;
}

export function rustXNGTunProxyWrapperDigest(): string {
  return createHash("sha256")
    .update(buildRustXNGTunProxyWrapperSource())
    .digest("hex");
}
