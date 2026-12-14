import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { Readable } from "node:stream";
import tls from "node:tls";

import {
  noProxyEntries,
  parseProxyUrl,
} from "@linger/local-installation/service-proxy";

import { withUpdatePeer } from "./network-activity.js";
import {
  isRestrictedNetworkHost,
  isRestrictedResolvedIp,
  parseIpv6Bytes,
} from "./update-feed-policy.js";

export { isRestrictedResolvedIp };

// The same limit as fetch.
const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// A connection that sends nothing for this long fails the request.
export const DEFAULT_UPDATE_IDLE_TIMEOUT_MS = 90_000;
const PROXY_RESOLVE_TIMEOUT_MS = 1_500;
const FORWARDED_HEADERS = [
  "accept-ranges",
  "content-length",
  "content-range",
  "content-type",
  "etag",
  "last-modified",
] as const;
const ALLOWED_REQUEST_HEADERS = new Set(["range", "if-range"]);

export type NetworkInterfacesProvider = () => NodeJS.Dict<
  os.NetworkInterfaceInfo[]
>;

/**
 * Trusted official HTTPS release and download redirect hosts that may dial a
 * local transparent TUN Fake-IP (`198.18.0.0/15`) when an active non-internal
 * TUN interface holding `198.18.0.0/15` is present on this machine.
 * Never includes custom/user-controlled feeds or IP literals.
 */
export const TRUSTED_TUN_FAKE_IP_UPDATE_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "raw.githubusercontent.com",
  "releases.heylinger.com",
]);

const TUN_FAKE_IP_INTERFACE_RE =
  /(?:^|[\s._-])(?:u?tun\d*|tap\d*|wintun|tunnel|meta|mihomo|clash|flclash|surge|sing-?box|hiddify|karing|nekoray|nekobox|shadowrocket|v2rayn?|xray)(?:$|[\s._-])/i;

export interface SafeDirectLookupOptions {
  /**
   * Permits DNS-resolved RFC 2544 TUN Fake-IP IPv4 addresses (`198.18.0.0/15`)
   * only when `protocol === "https:"`, the looked-up hostname is a non-IP
   * domain in `TRUSTED_TUN_FAKE_IP_UPDATE_HOSTS`, and an active non-internal
   * local TUN interface holds an IPv4 address in `198.18.0.0/15`.
   */
  readonly allowTrustedTunFakeIp?: boolean;
  readonly protocol?: string;
  readonly networkInterfaces?: NetworkInterfacesProvider;
}

export interface UpdateFetchResponseInfo {
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly redirectCount: number;
}

export interface UpdateFetchOptions {
  readonly signal?: AbortSignal | null;
  readonly headers?: HeadersInit;
  readonly idleTimeoutMs?: number;
  readonly redirect?: "follow" | "manual";
  readonly resolveProxy?: (url: string) => Promise<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly onResponse?: (info: UpdateFetchResponseInfo) => void;
  readonly allowLocal?: boolean;
  readonly networkInterfaces?: NetworkInterfacesProvider;
}

type ProxyRoute =
  | { readonly kind: "direct" }
  | {
      readonly kind: "http" | "https";
      readonly host: string;
      readonly port: number;
      readonly authHeader?: string;
    }
  | {
      readonly kind: "socks5";
      readonly host: string;
      readonly port: number;
    };

class ProxyRouteError extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.cause = cause;
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeIdleTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_UPDATE_IDLE_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Invalid update fetch idleTimeoutMs");
  }
  return Math.max(1, Math.floor(value));
}

function sanitizeRequestHeaders(
  input: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "*/*",
    "user-agent": "Linger",
  };
  if (!input) return headers;
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.toLowerCase();
    if (!ALLOWED_REQUEST_HEADERS.has(name)) continue;
    const value = rawValue.trim();
    if (!value || hasControlChar(value)) {
      throw new Error(`Invalid update request header ${name}`);
    }
    headers[name] = value;
  }
  return headers;
}

function createCodedError(
  message: string,
  code: string,
): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

export function isTunFakeIpv4Address(address: string): boolean {
  const trimmed = address.trim();
  if (!net.isIPv4(trimmed)) return false;
  const parts = trimmed.split(".");
  if (parts.length !== 4) return false;
  const first = Number(parts[0]);
  const second = Number(parts[1]);
  return first === 198 && (second === 18 || second === 19);
}

export function isTunFakeIpInterfaceName(name: string): boolean {
  return TUN_FAKE_IP_INTERFACE_RE.test(name.trim());
}

export function hasActiveTunFakeIpInterface(
  getNetworkInterfaces: NetworkInterfacesProvider = os.networkInterfaces,
): boolean {
  let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  try {
    interfaces = getNetworkInterfaces();
  } catch {
    return false;
  }
  for (const [ifName, entries] of Object.entries(interfaces)) {
    if (!entries || !isTunFakeIpInterfaceName(ifName)) continue;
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

export function isTrustedTunFakeIpUpdateHost(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  if (!trimmed || trimmed.startsWith("[") || net.isIP(trimmed) !== 0) {
    return false;
  }
  return TRUSTED_TUN_FAKE_IP_UPDATE_HOSTS.has(trimmed);
}

export function isTrustedTunFakeIpUpdateUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.port !== "" && url.port !== "443") return false;
  return isTrustedTunFakeIpUpdateHost(url.hostname);
}

function assertAllowedUpdateUrl(
  url: URL,
  requireHttps: boolean,
  forbidRestrictedHost = false,
  isRedirect = false,
): void {
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported protocol ${url.protocol}`);
  }
  if (requireHttps && url.protocol !== "https:") {
    throw new Error(`Refusing HTTPS downgrade redirect to ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("Refusing update URL with embedded credentials");
  }
  if (
    forbidRestrictedHost &&
    (isRestrictedNetworkHost(url.hostname) ||
      (net.isIP(stripIpv6Brackets(url.hostname)) !== 0 &&
        isRestrictedResolvedIp(url.hostname)))
  ) {
    throw createCodedError(
      isRedirect
        ? "Refusing update redirect to restricted host"
        : "Refusing update request to restricted host",
      isRedirect ? "ERR_UPDATE_REDIRECT_BLOCKED" : "ERR_UPDATE_RESTRICTED_HOST",
    );
  }
}

function copySafeHeaders(
  incoming: http.IncomingHttpHeaders,
  includeLocation = false,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const raw = incoming[name];
    if (typeof raw === "string" && raw.length > 0) {
      headers[name] = raw;
    } else if (Array.isArray(raw) && raw.length > 0 && raw[0]) {
      headers[name] = raw.join(", ");
    }
  }
  if (includeLocation) {
    const rawLocation = incoming.location;
    if (typeof rawLocation === "string" && rawLocation.length > 0) {
      headers.location = rawLocation;
    }
  }
  return headers;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function defaultPortForProtocol(protocol: string): number {
  return protocol === "https:" ? 443 : 80;
}

function targetPort(url: URL): number {
  if (url.port) return Number(url.port);
  return defaultPortForProtocol(url.protocol);
}

function formatHostPort(hostname: string, port: number): string {
  const bare = stripIpv6Brackets(hostname);
  return bare.includes(":") ? `[${bare}]:${port}` : `${bare}:${port}`;
}

function tlsServername(hostname: string): string | undefined {
  const bare = stripIpv6Brackets(hostname);
  return net.isIP(bare) === 0 ? bare : undefined;
}

function httpsProxyTlsOptions(
  proxyHost: string,
): Pick<https.RequestOptions, "servername" | "checkServerIdentity"> {
  const bare = stripIpv6Brackets(proxyHost);
  const servername = tlsServername(bare);
  if (servername !== undefined) {
    return { servername };
  }
  return {
    // Prevent Node's https client from deriving SNI from `headers.host`
    // (which carries the target origin authority, not the proxy host) while
    // verifying the proxy certificate against the proxy IP literal instead of
    // falling back to "localhost".
    servername: "",
    checkServerIdentity: (_host, cert) => tls.checkServerIdentity(bare, cert),
  };
}

/**
 * Builds a Node `net.LookupFunction` that resolves all addresses for a
 * direct-connection hostname and rejects the connection if any resolved
 * address targets a loopback, private, link-local, or CGNAT network.
 * When `lookupOptions.allowTrustedTunFakeIp` is true for an `https:` trusted
 * release hostname and an active non-internal local TUN interface holds a
 * `198.18.0.0/15` address, plain IPv4 Fake-IP resolutions (`198.18.0.0/15`)
 * are permitted while all other restricted ranges remain strictly blocked.
 */
export function createSafeDirectLookup(
  resolveDns?: typeof dns.lookup,
  lookupOptions?: SafeDirectLookupOptions,
): net.LookupFunction {
  return (hostname, options, callback) => {
    const normalizedOptions =
      typeof options === "number" ? { family: options } : options;
    const wantAll = Boolean(normalizedOptions?.all);
    const queryOptions: dns.LookupAllOptions = {
      ...(normalizedOptions?.family !== undefined
        ? { family: normalizedOptions.family }
        : {}),
      ...(normalizedOptions?.hints !== undefined
        ? { hints: normalizedOptions.hints }
        : {}),
      ...(normalizedOptions?.verbatim !== undefined
        ? { verbatim: normalizedOptions.verbatim }
        : {}),
      all: true,
    };
    const lookupFn = resolveDns ?? dns.lookup;
    lookupFn(hostname, queryOptions, (err, results) => {
      if (err) {
        callback(err, "", 0);
        return;
      }
      const rawResults = results as unknown;
      const list: readonly dns.LookupAddress[] = Array.isArray(rawResults)
        ? (rawResults as readonly dns.LookupAddress[])
        : typeof rawResults === "string"
          ? [{ address: rawResults, family: net.isIP(rawResults) || 4 }]
          : [];
      if (list.length === 0) {
        callback(
          new Error(`DNS lookup returned no addresses for ${hostname}`),
          "",
          0,
        );
        return;
      }
      const eligibleForTunFakeIp =
        lookupOptions?.allowTrustedTunFakeIp === true &&
        lookupOptions.protocol === "https:" &&
        isTrustedTunFakeIpUpdateHost(hostname);
      let activeTunFakeIp: boolean | undefined;
      for (const entry of list) {
        if (isRestrictedResolvedIp(entry.address)) {
          if (eligibleForTunFakeIp && isTunFakeIpv4Address(entry.address)) {
            activeTunFakeIp ??= hasActiveTunFakeIpInterface(
              lookupOptions?.networkInterfaces,
            );
            if (activeTunFakeIp) {
              continue;
            }
          }
          callback(
            createCodedError(
              "Refusing direct update connection to restricted IP address",
              "ERR_UPDATE_RESTRICTED_IP",
            ),
            "",
            0,
          );
          return;
        }
      }
      if (wantAll) {
        callback(null, [...list]);
        return;
      }
      const first = list[0]!;
      callback(null, first.address, first.family);
    });
  };
}

function parseHostPort(
  raw: string,
  defaultPort: number,
): { readonly host: string; readonly port: number } | undefined {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return undefined;
  let host: string;
  let portText: string | undefined;
  if (trimmed.startsWith("[")) {
    const closing = trimmed.indexOf("]");
    if (closing <= 1) return undefined;
    host = trimmed.slice(1, closing);
    const rest = trimmed.slice(closing + 1);
    if (rest.startsWith(":")) portText = rest.slice(1);
    else if (rest.length > 0) return undefined;
  } else {
    const firstColon = trimmed.indexOf(":");
    const lastColon = trimmed.lastIndexOf(":");
    if (firstColon !== -1 && firstColon === lastColon) {
      host = trimmed.slice(0, firstColon);
      portText = trimmed.slice(firstColon + 1);
    } else if (firstColon === -1) {
      host = trimmed;
    } else {
      // Bare IPv6 literal without port.
      host = trimmed;
    }
  }
  if (!host || /\s/.test(host) || host.includes("/")) return undefined;
  if (portText === undefined) return { host, port: defaultPort };
  if (!/^\d+$/.test(portText)) return undefined;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return { host, port };
}

function parsePacProxyList(resolution: string): ProxyRoute[] {
  const routes: ProxyRoute[] = [];
  for (const rawEntry of resolution.split(";")) {
    const entry = rawEntry.trim();
    if (!entry || hasControlChar(entry)) continue;
    const parts = entry.split(/\s+/);
    const scheme = (parts[0] ?? "").toUpperCase();
    const address = parts[1];
    if (scheme === "DIRECT" && parts.length === 1) {
      routes.push({ kind: "direct" });
      continue;
    }
    if (!address || parts.length !== 2) continue;
    if (scheme === "PROXY" || scheme === "HTTP") {
      const parsed = parseHostPort(address, 80);
      if (parsed) routes.push({ kind: "http", ...parsed });
    } else if (scheme === "HTTPS") {
      const parsed = parseHostPort(address, 443);
      if (parsed) routes.push({ kind: "https", ...parsed });
    } else if (scheme === "SOCKS5" || scheme === "SOCKS") {
      const parsed = parseHostPort(address, 1080);
      if (parsed) routes.push({ kind: "socks5", ...parsed });
    }
  }
  return routes;
}

function matchesNoProxy(target: URL, rawNoProxy: string | undefined): boolean {
  const entries = noProxyEntries(rawNoProxy);
  if (entries.length === 0) return false;
  const host = stripIpv6Brackets(target.hostname).toLowerCase();
  const port = targetPort(target);
  for (const rawEntry of entries) {
    const entry = rawEntry.toLowerCase();
    if (entry === "*") return true;
    let patternHost = entry;
    let patternPort: number | undefined;
    if (entry.startsWith("[")) {
      const closing = entry.indexOf("]");
      if (closing <= 1) continue;
      patternHost = entry.slice(1, closing);
      const rest = entry.slice(closing + 1);
      if (rest.startsWith(":")) {
        const parsedPort = Number(rest.slice(1));
        if (!Number.isInteger(parsedPort)) continue;
        patternPort = parsedPort;
      } else if (rest.length > 0) {
        continue;
      }
    } else {
      const firstColon = entry.indexOf(":");
      const lastColon = entry.lastIndexOf(":");
      if (firstColon !== -1 && firstColon === lastColon) {
        const parsedPort = Number(entry.slice(firstColon + 1));
        if (!Number.isInteger(parsedPort)) continue;
        patternHost = entry.slice(0, firstColon);
        patternPort = parsedPort;
      }
    }
    if (patternPort !== undefined && patternPort !== port) continue;
    if (patternHost.startsWith(".")) {
      const suffix = patternHost.slice(1);
      if (suffix && (host === suffix || host.endsWith(patternHost))) {
        return true;
      }
      continue;
    }
    if (host === patternHost || host.endsWith(`.${patternHost}`)) {
      return true;
    }
  }
  return false;
}

function basicProxyAuthHeader(parsed: URL): string | undefined {
  if (!parsed.username && !parsed.password) return undefined;
  let user: string;
  let pass: string;
  try {
    user = decodeURIComponent(parsed.username);
    pass = decodeURIComponent(parsed.password);
  } catch {
    return undefined;
  }
  if (hasControlChar(user) || hasControlChar(pass)) return undefined;
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

function proxyRouteFromEnv(
  target: URL,
  env: Readonly<Record<string, string | undefined>>,
): ProxyRoute | undefined {
  const noProxy = env.NO_PROXY ?? env.no_proxy;
  if (matchesNoProxy(target, noProxy)) return undefined;
  const raw =
    target.protocol === "https:"
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy);
  const parsed = parseProxyUrl(raw);
  if (!parsed) return undefined;
  const host = stripIpv6Brackets(parsed.hostname);
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const port = parsed.port
      ? Number(parsed.port)
      : defaultPortForProtocol(parsed.protocol);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
    const authHeader = basicProxyAuthHeader(parsed);
    return {
      kind: parsed.protocol === "https:" ? "https" : "http",
      host,
      port,
      ...(authHeader ? { authHeader } : {}),
    };
  }
  if (parsed.protocol === "socks5:" || parsed.protocol === "socks5h:") {
    // Only unauthenticated SOCKS5 CONNECT is supported.
    if (parsed.username || parsed.password) return undefined;
    const port = parsed.port ? Number(parsed.port) : 1080;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
    return { kind: "socks5", host, port };
  }
  return undefined;
}

async function resolveProxyRoutes(
  target: URL,
  options: UpdateFetchOptions,
): Promise<readonly ProxyRoute[]> {
  if (options.resolveProxy) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const resolution = await Promise.race([
        options.resolveProxy(target.toString()).catch(() => ""),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve(""), PROXY_RESOLVE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      const parsed = parsePacProxyList(resolution);
      const hasNonDirect = parsed.some((route) => route.kind !== "direct");
      if (hasNonDirect) return parsed;
    } finally {
      clearTimeout(timer);
    }
  }
  const env = options.env ?? process.env;
  const envRoute = proxyRouteFromEnv(target, env);
  return envRoute ? [envRoute] : [{ kind: "direct" }];
}

function abortReasonError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

class SocketReader {
  readonly #socket: net.Socket;
  #buffer: Buffer = Buffer.alloc(0);
  #ended = false;
  #error: Error | undefined;
  #waiter:
    | {
        readonly needed: number;
        readonly resolve: (bytes: Buffer) => void;
        readonly reject: (error: Error) => void;
      }
    | undefined;

  readonly #onData = (chunk: Buffer): void => {
    this.#buffer =
      this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    this.#flush();
  };

  readonly #onEnd = (): void => {
    this.#ended = true;
    this.#flush();
  };

  readonly #onClose = (): void => {
    this.#ended = true;
    this.#flush();
  };

  readonly #onError = (error: Error): void => {
    this.#error = error;
    this.#flush();
  };

  constructor(socket: net.Socket) {
    this.#socket = socket;
    socket.on("data", this.#onData);
    socket.once("end", this.#onEnd);
    socket.once("close", this.#onClose);
    socket.once("error", this.#onError);
  }

  readExact(count: number): Promise<Buffer> {
    if (this.#buffer.length >= count) {
      const slice = this.#buffer.subarray(0, count);
      this.#buffer = this.#buffer.subarray(count);
      return Promise.resolve(slice);
    }
    if (this.#error) return Promise.reject(this.#error);
    if (this.#ended) {
      return Promise.reject(
        new Error("SOCKS5 proxy closed connection unexpectedly"),
      );
    }
    return new Promise((resolve, reject) => {
      this.#waiter = { needed: count, resolve, reject };
    });
  }

  detach(): void {
    this.#socket.off("data", this.#onData);
    this.#socket.off("end", this.#onEnd);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    if (this.#buffer.length > 0) {
      const remaining = this.#buffer;
      this.#buffer = Buffer.alloc(0);
      this.#socket.pause();
      this.#socket.unshift(remaining);
    }
  }

  #flush(): void {
    const waiter = this.#waiter;
    if (!waiter) return;
    if (this.#buffer.length >= waiter.needed) {
      this.#waiter = undefined;
      const slice = this.#buffer.subarray(0, waiter.needed);
      this.#buffer = this.#buffer.subarray(waiter.needed);
      waiter.resolve(slice);
      return;
    }
    if (this.#error) {
      this.#waiter = undefined;
      waiter.reject(this.#error);
      return;
    }
    if (this.#ended) {
      this.#waiter = undefined;
      waiter.reject(new Error("SOCKS5 proxy closed connection unexpectedly"));
    }
  }
}

async function openHttpConnectTunnel(
  proxy: Extract<ProxyRoute, { kind: "http" | "https" }>,
  target: URL,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) throw abortReasonError(signal);
  const authority = formatHostPort(target.hostname, targetPort(target));
  const headers: Record<string, string> = { host: authority };
  if (proxy.authHeader) headers["proxy-authorization"] = proxy.authHeader;
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | undefined, socket?: net.Socket): void => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      if (error) {
        reject(error);
      } else {
        resolve(socket!);
      }
    };
    const connectReq =
      proxy.kind === "https"
        ? https.request({
            host: proxy.host,
            port: proxy.port,
            method: "CONNECT",
            path: authority,
            headers,
            agent: false,
            rejectUnauthorized: true,
            ...httpsProxyTlsOptions(proxy.host),
          })
        : http.request({
            host: proxy.host,
            port: proxy.port,
            method: "CONNECT",
            path: authority,
            headers,
            agent: false,
          });
    const onAbort = signal
      ? () => {
          const reason = abortReasonError(signal);
          connectReq.destroy(reason);
          finish(reason);
        }
      : undefined;
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    connectReq.setTimeout(idleTimeoutMs, () => {
      const err = new Error(`Proxy CONNECT to ${authority} timed out`);
      connectReq.destroy(err);
      finish(new ProxyRouteError(err));
    });
    connectReq.once("error", (error) => {
      finish(
        signal?.aborted ? abortReasonError(signal) : new ProxyRouteError(error),
      );
    });
    connectReq.once("connect", (res, socket, head) => {
      connectReq.setTimeout(0);
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(
          new ProxyRouteError(
            new Error(`Proxy CONNECT failed with status ${res.statusCode}`),
          ),
        );
        return;
      }
      if (head.length > 0) {
        socket.pause();
        socket.unshift(head);
      }
      finish(undefined, socket);
    });
    connectReq.end();
  });
}

async function openSocks5Tunnel(
  proxy: Extract<ProxyRoute, { kind: "socks5" }>,
  target: URL,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) throw abortReasonError(signal);
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  let timer: NodeJS.Timeout | undefined;
  const onAbort = signal
    ? () => {
        socket.destroy(abortReasonError(signal));
      }
    : undefined;
  if (signal && onAbort) {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const reader = new SocketReader(socket);
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Error("SOCKS5 proxy connection timed out");
        socket.destroy(err);
        reject(err);
      }, idleTimeoutMs);
      timer.unref?.();
      const onConnect = (): void => {
        socket.off("error", onError);
        resolve();
      };
      const onError = (error: Error): void => {
        socket.off("connect", onConnect);
        reject(error);
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
    });

    // RFC 1928 greeting: VER=5, NMETHODS=1, METHOD=0 (no authentication).
    socket.write(Buffer.from([0x05, 0x01, 0x00]));
    const greeting = await reader.readExact(2);
    if (greeting[0] !== 0x05 || greeting[1] !== 0x00) {
      throw new Error(
        `SOCKS5 proxy rejected authentication method (${greeting[1]})`,
      );
    }

    // RFC 1928 CONNECT request.
    const bareHost = stripIpv6Brackets(target.hostname);
    let addrHeader: Buffer;
    if (net.isIPv4(bareHost)) {
      addrHeader = Buffer.from([
        0x01,
        ...bareHost.split(".").map((octet) => Number(octet)),
      ]);
    } else if (net.isIPv6(bareHost)) {
      const ipv6 = parseIpv6Bytes(bareHost);
      if (!ipv6) throw new Error(`Invalid IPv6 host ${bareHost}`);
      addrHeader = Buffer.concat([Buffer.from([0x04]), ipv6]);
    } else {
      const domain = Buffer.from(bareHost, "utf8");
      if (domain.length === 0 || domain.length > 255) {
        throw new Error("Target hostname too long for SOCKS5");
      }
      addrHeader = Buffer.concat([Buffer.from([0x03, domain.length]), domain]);
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort(target), 0);
    socket.write(
      Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrHeader, portBuf]),
    );

    const head = await reader.readExact(4);
    if (head[0] !== 0x05) {
      throw new Error(`Unexpected SOCKS5 reply version ${head[0]}`);
    }
    if (head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed with reply code ${head[1]}`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await reader.readExact(4 + 2);
    } else if (atyp === 0x04) {
      await reader.readExact(16 + 2);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact(lenBuf[0]! + 2);
    } else {
      throw new Error(`Unsupported SOCKS5 address type ${atyp}`);
    }

    reader.detach();
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    return socket;
  } catch (error) {
    reader.detach();
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    socket.destroy();
    if (signal?.aborted) throw abortReasonError(signal);
    throw new ProxyRouteError(error);
  }
}

function requestViaClient(
  startRequest: (
    onResponse: (response: http.IncomingMessage) => void,
  ) => http.ClientRequest,
  pathname: string,
  idleTimeoutMs: number,
  signal?: AbortSignal,
  wrapPreResponseError = false,
): Promise<http.IncomingMessage> {
  if (signal?.aborted) {
    return Promise.reject(abortReasonError(signal));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeResponse: http.IncomingMessage | undefined;
    const removeAbort = (): void => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };
    const request = startRequest((response) => {
      activeResponse = response;
      if (signal && onAbort) {
        response.once("close", removeAbort);
        response.once("end", removeAbort);
        response.once("error", removeAbort);
      }
      settled = true;
      resolve(response);
    });
    const onAbort = signal
      ? () => {
          const reason = abortReasonError(signal);
          activeResponse?.destroy(reason);
          request.destroy(reason);
        }
      : undefined;
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    request.on("error", (error) => {
      removeAbort();
      if (!settled) {
        settled = true;
        if (signal?.aborted) {
          reject(abortReasonError(signal));
        } else {
          reject(wrapPreResponseError ? new ProxyRouteError(error) : error);
        }
      }
    });
    // Also bounds a stalled body: destroying the request ends its response
    // with an error.
    request.setTimeout(idleTimeoutMs, () =>
      request.destroy(new Error(`${pathname} timed out`)),
    );
  });
}

function requestOverTunnelSocket(
  url: URL,
  tunnel: net.Socket,
  headers: Readonly<Record<string, string>>,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<http.IncomingMessage> {
  if (signal?.aborted) {
    tunnel.destroy();
    return Promise.reject(abortReasonError(signal));
  }
  const bareTargetHost = stripIpv6Brackets(url.hostname);
  const servername =
    url.protocol === "https:" ? tlsServername(bareTargetHost) : undefined;
  const transport: net.Socket =
    url.protocol === "https:"
      ? tls.connect({
          socket: tunnel,
          ...(servername
            ? { servername }
            : {
                checkServerIdentity: (_host, cert) =>
                  tls.checkServerIdentity(bareTargetHost, cert),
              }),
          rejectUnauthorized: true,
        })
      : tunnel;
  // Omit `agent` so Node's ClientRequest invokes `createConnection` directly
  // instead of constructing a default Agent (which ignores `createConnection`).
  return requestViaClient(
    (onResponse) =>
      http.get(
        {
          hostname: stripIpv6Brackets(url.hostname),
          port: targetPort(url),
          path: `${url.pathname}${url.search}`,
          headers: { ...headers, host: url.host, connection: "close" },
          createConnection: () => transport,
        },
        onResponse,
      ),
    url.pathname,
    idleTimeoutMs,
    signal,
  ).catch((error) => {
    transport.destroy();
    tunnel.destroy();
    throw error;
  });
}

async function getOverRoute(
  url: URL,
  route: ProxyRoute,
  headers: Readonly<Record<string, string>>,
  idleTimeoutMs: number,
  allowLocalUpdateUrl: boolean,
  networkInterfaces?: NetworkInterfacesProvider,
  signal?: AbortSignal,
): Promise<http.IncomingMessage> {
  if (route.kind === "direct") {
    const client =
      url.protocol === "https:"
        ? https
        : url.protocol === "http:"
          ? http
          : null;
    if (!client) {
      throw new Error(`Unsupported protocol ${url.protocol}`);
    }
    const servername =
      url.protocol === "https:" ? tlsServername(url.hostname) : undefined;
    const requestOptions: https.RequestOptions = {
      headers,
      ...(url.protocol === "https:"
        ? {
            rejectUnauthorized: true,
            ...(servername !== undefined ? { servername } : {}),
          }
        : {}),
      ...(allowLocalUpdateUrl
        ? {}
        : {
            lookup: createSafeDirectLookup(undefined, {
              allowTrustedTunFakeIp: isTrustedTunFakeIpUpdateUrl(url),
              protocol: url.protocol,
              ...(networkInterfaces ? { networkInterfaces } : {}),
            }),
          }),
    };
    return requestViaClient(
      (onResponse) => client.get(url, requestOptions, onResponse),
      url.pathname,
      idleTimeoutMs,
      signal,
    );
  }

  if (route.kind === "http" || route.kind === "https") {
    if (url.protocol === "http:") {
      const proxyHeaders: Record<string, string> = {
        ...headers,
        host: url.host,
        connection: "close",
        ...(route.authHeader
          ? { "proxy-authorization": route.authHeader }
          : {}),
      };
      return requestViaClient(
        (onResponse) =>
          route.kind === "https"
            ? https.get(
                {
                  host: route.host,
                  port: route.port,
                  path: url.toString(),
                  headers: proxyHeaders,
                  agent: false,
                  rejectUnauthorized: true,
                  ...httpsProxyTlsOptions(route.host),
                },
                onResponse,
              )
            : http.get(
                {
                  host: route.host,
                  port: route.port,
                  path: url.toString(),
                  headers: proxyHeaders,
                  agent: false,
                },
                onResponse,
              ),
        url.pathname,
        idleTimeoutMs,
        signal,
        true,
      );
    }

    const tunnel = await openHttpConnectTunnel(
      route,
      url,
      idleTimeoutMs,
      signal,
    );
    return requestOverTunnelSocket(url, tunnel, headers, idleTimeoutMs, signal);
  }

  if (route.kind === "socks5") {
    const tunnel = await openSocks5Tunnel(route, url, idleTimeoutMs, signal);
    return requestOverTunnelSocket(url, tunnel, headers, idleTimeoutMs, signal);
  }
  const tunnel = await openHttpConnectTunnel(route, url, idleTimeoutMs, signal);
  return requestOverTunnelSocket(url, tunnel, headers, idleTimeoutMs, signal);
}

const directPeers = new WeakMap<http.IncomingMessage, string>();
async function getWithProxyFallback(
  url: URL,
  headers: Readonly<Record<string, string>>,
  idleTimeoutMs: number,
  options: UpdateFetchOptions,
  allowLocalUpdateUrl: boolean,
): Promise<http.IncomingMessage> {
  const signal = options.signal ?? undefined;
  const routes = await resolveProxyRoutes(url, options);
  let lastError: unknown;
  for (let i = 0; i < routes.length; i += 1) {
    if (signal?.aborted) throw abortReason(signal);
    const route = routes[i]!;
    try {
      const incoming = await getOverRoute(
        url,
        route,
        headers,
        idleTimeoutMs,
        allowLocalUpdateUrl,
        options.networkInterfaces,
        signal,
      );
      if (route.kind === "direct" && incoming.socket?.remoteAddress)
        directPeers.set(incoming, incoming.socket.remoteAddress);
      return incoming;
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal);
      const canFallback =
        error instanceof ProxyRouteError && i + 1 < routes.length;
      if (!canFallback) {
        throw error instanceof ProxyRouteError ? error.cause : error;
      }
      lastError = error.cause;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(
    typeof reason === "string" && reason
      ? reason
      : "The operation was aborted.",
  );
  error.name = "AbortError";
  return error;
}

/**
 * GETs an update feed file through Node's own HTTP client instead of the
 * global fetch, following redirects like fetch does while refusing HTTPS->HTTP
 * protocol downgrades, SSRF redirects to private/loopback hosts, and embedded
 * credentials. Supports optional PAC/system proxy resolution (`resolveProxy`)
 * and standard `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`
 * environment variables with HTTP `CONNECT` and RFC 1928 SOCKS5 tunneling.
 * The undici behind fetch in Electron's Node (7.x) throws an uncaught
 * `assert(!this.paused)` from the socket's 'end' event when a
 * `Connection: close` response ends while a slow consumer has paused its
 * parser, which Electron shows as a main-process crash dialog. node:http pauses
 * the socket instead and reports a dropped connection as an error on the body.
 * A non-2xx response has no body.
 */
export async function updateFetch(
  url: URL,
  options: UpdateFetchOptions = {},
): Promise<Response> {
  const signal = options.signal ?? undefined;
  if (signal?.aborted) throw abortReason(signal);
  const idleTimeoutMs = normalizeIdleTimeoutMs(options.idleTimeoutMs);
  const requestHeaders = sanitizeRequestHeaders(
    headerRecordFromInit(options.headers),
  );
  let target = url;
  let requireHttps = url.protocol === "https:";
  const allowLocalUpdateUrl = options.allowLocal === true;
  assertAllowedUpdateUrl(target, requireHttps, !allowLocalUpdateUrl, false);
  for (let redirects = 0; ; redirects += 1) {
    if (signal?.aborted) throw abortReason(signal);
    const response = await getWithProxyFallback(
      target,
      requestHeaders,
      idleTimeoutMs,
      options,
      allowLocalUpdateUrl,
    );
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (REDIRECTS.has(status) && location && options.redirect !== "manual") {
      response.destroy();
      if (redirects >= MAX_REDIRECTS)
        throw new Error(`${url.pathname} redirected too many times`);
      const next = new URL(location, target);
      if (target.protocol === "https:") requireHttps = true;
      assertAllowedUpdateUrl(next, requireHttps, !allowLocalUpdateUrl, true);
      target = next;
      continue;
    }
    if (status < 200 || status > 599) {
      response.destroy();
      throw new Error(`${target.pathname} returned ${status}`);
    }
    options.onResponse?.({
      url: url.toString(),
      finalUrl: target.toString(),
      status,
      redirectCount: redirects,
    });
    const hasBody = status < 300 && status !== 204 && status !== 205;
    if (!hasBody) response.destroy();
    return withUpdatePeer(
      new Response(
        hasBody ? (Readable.toWeb(response) as ReadableStream) : null,
        {
          status,
          statusText: response.statusMessage,
          headers: copySafeHeaders(
            response.headers,
            options.redirect === "manual" && REDIRECTS.has(status),
          ),
        },
      ),
      directPeers.get(response),
    );
  }
}

export interface UpdateTransportFetchOptions {
  readonly resolveProxy?: (url: string) => Promise<string>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly loginShellEnv?: Promise<
    Readonly<Record<string, string>> | undefined
  >;
  readonly loginShellTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly onResponse?: (info: UpdateFetchResponseInfo) => void;
  readonly allowLocal?: boolean | (() => boolean);
  readonly networkInterfaces?: NetworkInterfacesProvider;
}

function headerRecordFromInit(
  headers: HeadersInit | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const record: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      record[key] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      record[key] = value;
    }
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined) record[key] = value;
    }
  }
  return Object.keys(record).length > 0 ? record : undefined;
}

/**
 * Wraps `updateFetch` (Node `node:http`/`node:https` with hop-by-hop redirect
 * validation, anti-SSRF checks, and PAC/HTTP-CONNECT/SOCKS5 proxy support) as
 * a `typeof fetch` for callers such as `BundleUpdaterModule` that must not be
 * wired to Electron's `net.fetch` under `redirect: "manual"`.
 */
export function createUpdateTransportFetch(
  options: UpdateTransportFetchOptions = {},
): typeof fetch {
  const baseEnv = options.env ?? process.env;
  const shellTimeoutMs =
    options.loginShellTimeoutMs ?? PROXY_RESOLVE_TIMEOUT_MS;
  let resolvedShellEnv: Readonly<Record<string, string>> | undefined;
  let shellSettled = options.loginShellEnv === undefined;
  let initialShellWait: Promise<void> | undefined;

  const mergedEnv = async (): Promise<
    Readonly<Record<string, string | undefined>>
  > => {
    if (!shellSettled && options.loginShellEnv) {
      if (!initialShellWait) {
        const observed = options.loginShellEnv.then(
          (value) => {
            resolvedShellEnv = value;
            shellSettled = true;
          },
          () => {
            shellSettled = true;
          },
        );
        initialShellWait = new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, shellTimeoutMs);
          timer.unref?.();
          void observed.then(finish, finish);
        });
      }
      await initialShellWait;
    }
    if (!resolvedShellEnv) return baseEnv;
    return { ...resolvedShellEnv, ...baseEnv };
  };

  return async (input, init) => {
    const targetUrl =
      input instanceof URL
        ? input
        : new URL(typeof input === "string" ? input : input.url);
    const env = await mergedEnv();
    const headers = headerRecordFromInit(init?.headers);
    const allowLocal =
      typeof options.allowLocal === "function"
        ? options.allowLocal() === true
        : options.allowLocal === true;
    return updateFetch(targetUrl, {
      ...(init?.signal ? { signal: init.signal } : {}),
      ...(headers ? { headers } : {}),
      ...(init?.redirect === "manual" ? { redirect: "manual" } : {}),
      ...(options.idleTimeoutMs !== undefined
        ? { idleTimeoutMs: options.idleTimeoutMs }
        : {}),
      ...(options.resolveProxy ? { resolveProxy: options.resolveProxy } : {}),
      ...(options.onResponse ? { onResponse: options.onResponse } : {}),
      ...(options.networkInterfaces
        ? { networkInterfaces: options.networkInterfaces }
        : {}),
      allowLocal,
      env,
    });
  };
}
