import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { posix } from "node:path";
import type { Duplex } from "node:stream";

import {
  discoverAddresses,
  extractHostName,
  ipv4CidrsOverlap,
  ipv4Subnet24Cidr,
  isAllowedHostHeader,
  isIpv4InCidr,
  isLoopbackHost,
  isPrivateLanIpv6,
  isRfc1918Ipv4,
  isTailscaleIpv4,
  isTailscaleIpv6,
  validateManualVirtualNetHost,
  type DiscoveredAddresses,
} from "../companion/network.js";
import type { Logger } from "../log.js";
import type { MeshInviteManager } from "./invite.js";

// Client correlation and Local MCP Relay routing fields carry no phone identity.
const clientLingerHeaders = new Set([
  "x-linger-latency-id",
  "x-linger-operation-id",
  "x-linger-execution-lease-id",
]);

const ADDRESS_CACHE_TTL_MS = 10_000;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const MAX_ENROLLMENT_EXCHANGE_BYTES = 128 * 1024;
const MAX_INSTALL_SCRIPT_BYTES = 512 * 1024;
const DEFAULT_STOP_TIMEOUT_MS = 2_000;
const DEFAULT_REDEEM_RATE_LIMIT_MAX = 10;
const DEFAULT_REDEEM_RATE_LIMIT_WINDOW_MS = 60_000;

export interface TailscaleMeshGatewayOptions {
  readonly bindHost?: string;
  readonly port: number;
  readonly hostName: () => string;
  readonly customHost?: string;
  readonly getCustomHost?: () => string | undefined;
  readonly hostname?: string;
  readonly getUpstreamOrigin: () => string | undefined;
  readonly getAddresses?: () => DiscoveredAddresses;
  readonly getTailscaleDnsName?: () => string | undefined;
  readonly getManualVirtualNetHosts?: () => readonly string[];
  readonly invites: MeshInviteManager;
  readonly mintSession: () => Promise<string | undefined>;
  readonly onConnectionsChanged?: () => void;
  readonly log?: Logger;
  readonly allowLoopbackPeers?: boolean;
  readonly allowLanPeers?: boolean;
  readonly allowVpnPeers?: boolean;
  readonly getPeerAddress?: (req: IncomingMessage) => string | undefined;
  readonly redeemRateLimitMax?: number;
  readonly redeemRateLimitWindowMs?: number;
  readonly stopTimeoutMs?: number;
}

export function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice("::ffff:".length);
  }
  const zoneIdx = trimmed.indexOf("%");
  return zoneIdx === -1 ? trimmed : trimmed.slice(0, zoneIdx);
}

export interface MeshPeerIpPolicy {
  readonly allowLoopback?: boolean;
  readonly allowLan?: boolean;
  readonly allowVpn?: boolean;
  readonly lanCidrs?: readonly string[];
  readonly allowedVpnCidrs?: readonly string[];
  readonly allowedVpnIps?: readonly string[];
}

/**
 * Permits Tailscale overlay peer addresses (`100.64.0.0/10` IPv4 or
 * `fd7a:115c:a1e0::/48` IPv6), optional private LAN peer addresses
 * (RFC 1918 IPv4 or IPv6 ULA `fc00::/7`), optional virtual LAN overlay peers
 * strictly scoped to discovered VPN interface CIDRs or exact host-configured
 * virtual LAN IPs, and optional loopback (`127.0.0.1` / `::1`) so
 * `tailscale serve` can reverse-proxy locally over HTTPS. Public internet IPs,
 * link-local, and 198.18.0.0/15 Fake-IP ranges are always rejected.
 */
export function isAllowedMeshPeerIp(
  rawIp: string | undefined,
  policy: boolean | MeshPeerIpPolicy = true,
): boolean {
  const allowLoopback =
    typeof policy === "boolean" ? policy : (policy.allowLoopback ?? true);
  const allowLan =
    typeof policy === "boolean" ? false : (policy.allowLan ?? false);
  const allowVpn =
    typeof policy === "boolean" ? false : (policy.allowVpn ?? false);
  const lanCidrs = typeof policy === "boolean" ? undefined : policy.lanCidrs;
  const allowedVpnCidrs =
    typeof policy === "boolean" ? undefined : policy.allowedVpnCidrs;
  const allowedVpnIps =
    typeof policy === "boolean" ? undefined : policy.allowedVpnIps;
  const ip = normalizeRemoteIp(rawIp);
  if (!ip) return false;
  if (isTailscaleIpv4(ip) || isTailscaleIpv6(ip)) return true;
  if (allowLoopback && (ip === "127.0.0.1" || ip === "::1")) return true;
  if (allowLan && (isRfc1918Ipv4(ip) || isPrivateLanIpv6(ip))) {
    return true;
  }
  // Hard fail-closed boundary: when allowLan is false, NEVER admit any IPv4
  // peer inside a discovered physical LAN CIDR regardless of VPN rules.
  if (!allowLan && lanCidrs) {
    for (const lanCidr of lanCidrs) {
      if (isIpv4InCidr(ip, lanCidr)) return false;
    }
  }
  if (allowVpn && (isRfc1918Ipv4(ip) || isPrivateLanIpv6(ip))) {
    if (allowedVpnCidrs) {
      for (const cidr of allowedVpnCidrs) {
        if (isIpv4InCidr(ip, cidr)) return true;
      }
    }
    if (allowedVpnIps) {
      for (const rawAllowed of allowedVpnIps) {
        if (normalizeRemoteIp(rawAllowed) === ip) return true;
      }
    }
  }
  return false;
}

const LOCAL_ONLY_PATH_RE = /^\/v0\/local(?:\/|$)/iu;
const FORBIDDEN_MESH_PATH_ENCODINGS =
  /(?:%23|%3f|%2f|%5c|%2e|%0[0-9a-f]|%1[0-9a-f]|%7f)/iu;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_MESH_PATH_CHARS = /[\x00-\x1f\x7f\\?#]/u;
const PERCENT_SEQUENCE_RE = /(?:%[0-9a-f]{2})+/giu;
const HAS_PERCENT_PAIR_RE = /%[0-9a-f]{2}/iu;
const MAX_MESH_PATH_DECODE_PASSES = 4;

function isForbiddenMeshPathCandidate(candidate: string): boolean {
  if (
    !candidate.startsWith("/") ||
    candidate.startsWith("//") ||
    FORBIDDEN_MESH_PATH_CHARS.test(candidate)
  ) {
    return true;
  }
  const segments = candidate.split("/");
  if (segments.includes("..")) {
    return true;
  }
  return LOCAL_ONLY_PATH_RE.test(posix.normalize(candidate));
}

function isLocalOnlyPath(rawUrl = "/"): boolean {
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
    return true;
  }
  // Strip raw query and fragment before decoding so percent-encoded `#` (%23)
  // or `?` (%3f) inside the path can never truncate local-only route checks.
  const rawPath = rawUrl.split(/[?#]/u, 1)[0] ?? "/";
  if (
    FORBIDDEN_MESH_PATH_ENCODINGS.test(rawPath) ||
    isForbiddenMeshPathCandidate(rawPath)
  ) {
    return true;
  }
  let current = rawPath;
  for (let pass = 0; pass < MAX_MESH_PATH_DECODE_PASSES; pass += 1) {
    let next: string;
    try {
      if (pass === 0) {
        next = decodeURIComponent(current);
      } else {
        if (!HAS_PERCENT_PAIR_RE.test(current)) {
          return false;
        }
        next = current.replace(PERCENT_SEQUENCE_RE, (seq) =>
          decodeURIComponent(seq),
        );
      }
    } catch {
      return true;
    }
    if (
      FORBIDDEN_MESH_PATH_ENCODINGS.test(next) ||
      isForbiddenMeshPathCandidate(next)
    ) {
      return true;
    }
    if (next === current) {
      return false;
    }
    current = next;
  }
  return HAS_PERCENT_PAIR_RE.test(current);
}

function firstHeaderValue(
  header: string | readonly string[] | undefined,
): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return undefined;
  const first = raw.split(",", 1)[0]?.trim();
  return first || undefined;
}

export function incomingScheme(
  req: IncomingMessage,
  peerIp: string,
): "http" | "https" {
  // Only trust X-Forwarded-Proto from a local loopback reverse proxy (e.g.
  // `tailscale serve`). Direct LAN/Tailnet peers connect over plain HTTP.
  if (peerIp !== "127.0.0.1" && peerIp !== "::1") {
    return "http";
  }
  if (
    firstHeaderValue(req.headers["x-forwarded-proto"])?.toLowerCase() ===
    "https"
  ) {
    return "https";
  }
  return "http";
}

function canonicalOrigin(origin: string): string | undefined {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Rewrites a loopback `gateway_url` returned by a local TeamHub enrollment
 * exchange response so remote Tailscale Daemons connect back through the
 * Tailscale Hub Gateway's `/v1/runner-gateway` WebSocket route.
 */
export function rewriteEnrollmentGatewayUrl(
  bodyText: string,
  requestHost: string,
  scheme: "http" | "https",
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
  if (!parsed || typeof parsed !== "object") return bodyText;
  const record = parsed as Record<string, unknown>;
  if (typeof record.gateway_url !== "string") return bodyText;
  let gateway: URL;
  try {
    gateway = new URL(record.gateway_url);
  } catch {
    return bodyText;
  }
  if (!isLoopbackHost(gateway.hostname)) return bodyText;
  const wsScheme = scheme === "https" ? "wss" : "ws";
  const pathname = gateway.pathname || "/v1/runner-gateway";
  record.gateway_url = `${wsScheme}://${requestHost}${pathname}`;
  return JSON.stringify(record);
}

/**
 * Rewrites a loopback `preview_url` returned by TeamHub's document preview
 * session endpoint so remote Tailscale/LAN clients load previews through the
 * Hub origin instead of their own loopback address.
 */
export function rewriteDocumentPreviewUrl(
  bodyText: string,
  requestHost: string,
  scheme: "http" | "https",
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
  if (!parsed || typeof parsed !== "object") return bodyText;
  const record = parsed as Record<string, unknown>;
  if (typeof record.preview_url !== "string") return bodyText;
  let preview: URL;
  try {
    preview = new URL(record.preview_url);
  } catch {
    return bodyText;
  }
  if (!isLoopbackHost(preview.hostname)) return bodyText;
  record.preview_url = `${scheme}://${requestHost}${preview.pathname}${preview.search}${preview.hash}`;
  return JSON.stringify(record);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Rewrites loopback web origins inside `/install/linger-computer.{sh,ps1}`
 * scripts fetched over the Tailscale Mesh Gateway so headless CLI computers
 * also point at the Tailscale Hub origin.
 */
export function rewriteInstallScriptOrigin(
  scriptText: string,
  upstreamOrigin: string,
  publicOrigin: string,
): string {
  let parsed: URL;
  try {
    parsed = new URL(upstreamOrigin);
  } catch {
    return scriptText;
  }
  const portSuffix = parsed.port ? `:${parsed.port}` : "";
  const variants = new Set<string>([
    parsed.origin,
    `${parsed.protocol}//localhost${portSuffix}`,
    `${parsed.protocol}//127.0.0.1${portSuffix}`,
  ]);
  const boundaryGuard = parsed.port ? "(?!\\d)" : "(?![:\\dA-Za-z.-])";
  let rewritten = scriptText;
  for (const variant of variants) {
    if (variant) {
      const pattern = new RegExp(
        `${escapeRegExp(variant)}${boundaryGuard}`,
        "gu",
      );
      rewritten = rewritten.replace(pattern, () => publicOrigin);
    }
  }
  return rewritten;
}

const ENROLLMENT_EXCHANGE_RE =
  /^\/v0\/local-computer-enrollments\/[^/]+\/exchange$/u;
const DOCUMENT_PREVIEW_SESSION_RE =
  /^\/v0\/document-versions\/[^/]+\/preview-sessions$/u;
const INSTALL_SCRIPT_RE = /^\/install\/linger-computer\.(?:sh|ps1)$/u;

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

async function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Buffer | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        finish(undefined);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(Buffer.concat(chunks)));
    req.on("error", () => finish(undefined));
    req.on("close", () => finish(undefined));
  });
}

function readUpstreamBody(
  reply: IncomingMessage,
  maxBytes: number,
): Promise<Buffer | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Buffer | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    reply.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reply.destroy();
        finish(undefined);
        return;
      }
      chunks.push(chunk);
    });
    reply.on("end", () => finish(Buffer.concat(chunks)));
    reply.on("aborted", () => finish(undefined));
    reply.on("error", () => finish(undefined));
    reply.on("close", () => {
      if (!reply.complete) finish(undefined);
    });
  });
}

/**
 * Local-network / Tailscale reverse proxy that exposes a Desktop Hub's local
 * LingerX Web + TeamHub + Document Collaboration + Runner Gateway stack to
 * peer devices on the same LAN or Tailnet without restarting local services.
 */
export class TailscaleMeshGateway {
  readonly #options: TailscaleMeshGatewayOptions;
  readonly #hostname: string;
  readonly #allowLoopbackPeers: boolean;
  readonly #allowLanPeers: boolean;
  readonly #allowVpnPeers: boolean;
  readonly #redeemRateLimitMax: number;
  readonly #redeemRateLimitWindowMs: number;
  readonly #stopTimeoutMs: number;
  readonly #activeSockets = new Set<Duplex>();
  readonly #redeemAttempts = new Map<string, number[]>();
  #server: http.Server | undefined;
  #listenPort: number | undefined;
  #cachedDiscovered:
    | {
        readonly at: number;
        readonly discovered: DiscoveredAddresses;
      }
    | undefined;

  constructor(options: TailscaleMeshGatewayOptions) {
    this.#options = options;
    this.#hostname = options.hostname ?? os.hostname();
    this.#allowLoopbackPeers = options.allowLoopbackPeers ?? true;
    this.#allowLanPeers = options.allowLanPeers ?? false;
    this.#allowVpnPeers = options.allowVpnPeers ?? false;
    this.#redeemRateLimitMax =
      options.redeemRateLimitMax ?? DEFAULT_REDEEM_RATE_LIMIT_MAX;
    this.#redeemRateLimitWindowMs =
      options.redeemRateLimitWindowMs ?? DEFAULT_REDEEM_RATE_LIMIT_WINDOW_MS;
    this.#stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  }

  port(): number | undefined {
    return this.#listenPort;
  }

  activeConnections(): number {
    return this.#activeSockets.size;
  }

  invalidateAddressCache(): void {
    this.#cachedDiscovered = undefined;
  }

  async start(): Promise<number> {
    if (this.#server) {
      return this.#listenPort ?? this.#options.port;
    }
    const server = http.createServer((req, res) => {
      void this.#handleRequest(req, res);
    });
    server.on("upgrade", (req, socket, head) => {
      this.#handleUpgrade(req, socket, head);
    });
    server.on("connection", (socket) => {
      this.#trackSocket(socket);
    });

    const bindHost = this.#options.bindHost ?? "0.0.0.0";
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.#options.port, bindHost);
    });

    const address = server.address() as AddressInfo | null;
    this.#server = server;
    this.#listenPort = address?.port ?? this.#options.port;
    return this.#listenPort;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    this.#listenPort = undefined;
    if (!server) return;

    for (const socket of [...this.#activeSockets]) {
      socket.destroy();
    }
    this.#activeSockets.clear();
    this.#options.onConnectionsChanged?.();
    server.closeAllConnections?.();

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, this.#stopTimeoutMs);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  #trackSocket(socket: Duplex): void {
    this.#activeSockets.add(socket);
    this.#options.onConnectionsChanged?.();
    const cleanup = (): void => {
      if (this.#activeSockets.delete(socket)) {
        this.#options.onConnectionsChanged?.();
      }
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);
  }

  #discoveredAddresses(): DiscoveredAddresses {
    const now = Date.now();
    if (
      this.#cachedDiscovered &&
      now - this.#cachedDiscovered.at < ADDRESS_CACHE_TTL_MS
    ) {
      return this.#cachedDiscovered.discovered;
    }
    const discovered = (this.#options.getAddresses ?? discoverAddresses)();
    this.#cachedDiscovered = { at: now, discovered };
    return discovered;
  }

  #localAddressSnapshot(): {
    readonly ips: ReadonlySet<string>;
    readonly lanCidrs: readonly string[];
    readonly vpnCidrs: readonly string[];
    readonly vpnIps: readonly string[];
  } {
    const discovered = this.#discoveredAddresses();
    const lanSet = new Set(discovered.lan);
    const lanCidrs =
      discovered.lanCidrs && discovered.lanCidrs.length > 0
        ? discovered.lanCidrs
        : discovered.lan
            .map((lanIp) => ipv4Subnet24Cidr(lanIp))
            .filter((cidr): cidr is string => cidr !== null);
    const inPhysicalLan = (ip: string): boolean =>
      lanSet.has(ip) || lanCidrs.some((lanCidr) => isIpv4InCidr(ip, lanCidr));
    const vpnIpsList = (discovered.vpn ?? []).filter(
      (ip) => this.#allowLanPeers || !inPhysicalLan(ip),
    );
    const vpnCidrs = (discovered.vpnCidrs ?? []).filter((cidr) => {
      if (this.#allowLanPeers) return true;
      const baseIp = cidr.split("/", 1)[0]?.trim() ?? "";
      if (inPhysicalLan(baseIp)) return false;
      return (
        !lanCidrs.some((lanCidr) => ipv4CidrsOverlap(cidr, lanCidr)) &&
        !discovered.lan.some((lanIp) => isIpv4InCidr(lanIp, cidr))
      );
    });
    const manualHosts = this.#options.getManualVirtualNetHosts?.() ?? [];
    const ips = new Set<string>([
      ...discovered.tailscale,
      ...vpnIpsList,
      ...(this.#allowLanPeers ? discovered.lan : []),
    ]);
    const vpnIpSet = new Set<string>(vpnIpsList);
    for (const raw of manualHosts) {
      const validated = validateManualVirtualNetHost(raw);
      if (!validated) continue;
      if (isTailscaleIpv4(validated)) {
        ips.add(validated);
      } else if (isRfc1918Ipv4(validated) || isPrivateLanIpv6(validated)) {
        const manualSlash24 = ipv4Subnet24Cidr(validated);
        const overlapsPhysicalLan =
          inPhysicalLan(validated) ||
          (manualSlash24 !== null &&
            lanCidrs.some((lanCidr) =>
              ipv4CidrsOverlap(manualSlash24, lanCidr),
            ));
        if (this.#allowLanPeers || !overlapsPhysicalLan) {
          ips.add(validated);
          vpnIpSet.add(validated);
        }
      }
    }
    return { ips, lanCidrs, vpnCidrs, vpnIps: [...vpnIpSet] };
  }

  #localIps(): ReadonlySet<string> {
    return this.#localAddressSnapshot().ips;
  }

  #isValidHost(hostHeader: string, peerAddress: string): boolean {
    const customHost =
      this.#options.getCustomHost?.() ?? this.#options.customHost;
    const dnsName = this.#options.getTailscaleDnsName?.();
    const manualVirtualNetHosts = this.#options.getManualVirtualNetHosts?.();
    return isAllowedHostHeader(hostHeader, {
      peerAddress,
      localIps: this.#localIps(),
      hostname: this.#hostname,
      ...(customHost ? { customHost } : {}),
      ...(dnsName ? { tailscaleDnsNames: [dnsName] } : {}),
      ...(manualVirtualNetHosts && manualVirtualNetHosts.length > 0
        ? { manualVirtualNetHosts }
        : {}),
    });
  }

  #checkPeerAndHost(req: IncomingMessage): {
    readonly ok: boolean;
    readonly status: number;
    readonly code: string;
    readonly peerIp: string;
    readonly requestHost: string;
  } {
    const rawPeer = this.#options.getPeerAddress
      ? this.#options.getPeerAddress(req)
      : req.socket.remoteAddress;
    const peerIp = normalizeRemoteIp(rawPeer);
    const snapshot = this.#localAddressSnapshot();
    if (
      !isAllowedMeshPeerIp(peerIp, {
        allowLoopback: this.#allowLoopbackPeers,
        allowLan: this.#allowLanPeers,
        allowVpn: this.#allowVpnPeers,
        lanCidrs: snapshot.lanCidrs,
        allowedVpnCidrs: snapshot.vpnCidrs,
        allowedVpnIps: snapshot.vpnIps,
      })
    ) {
      return {
        ok: false,
        status: 403,
        code: "MESH_PEER_FORBIDDEN",
        peerIp,
        requestHost: "",
      };
    }
    const rawHost = req.headers.host;
    if (!rawHost || !this.#isValidHost(rawHost, peerIp)) {
      return {
        ok: false,
        status: 403,
        code: "MESH_HOST_FORBIDDEN",
        peerIp,
        requestHost: "",
      };
    }
    let requestHost = rawHost.trim();
    // Trust X-Forwarded-Host only from a local loopback reverse proxy (e.g.
    // `tailscale serve` or local Caddy/nginx forwarding to 127.0.0.1:<port>).
    if (peerIp === "127.0.0.1" || peerIp === "::1") {
      const forwardedHost = firstHeaderValue(req.headers["x-forwarded-host"]);
      if (forwardedHost) {
        if (!this.#isValidHost(forwardedHost, peerIp)) {
          return {
            ok: false,
            status: 403,
            code: "MESH_HOST_FORBIDDEN",
            peerIp,
            requestHost: "",
          };
        }
        const rawHostName = extractHostName(rawHost) ?? "";
        const forwardedHostName = extractHostName(forwardedHost) ?? "";
        if (isLoopbackHost(rawHostName) || !isLoopbackHost(forwardedHostName)) {
          requestHost = forwardedHost;
        }
      }
    }
    return {
      ok: true,
      status: 200,
      code: "OK",
      peerIp,
      requestHost,
    };
  }

  #consumeRedeemRateLimit(peerIp: string): boolean {
    const now = Date.now();
    const cutoff = now - this.#redeemRateLimitWindowMs;
    const recent = (this.#redeemAttempts.get(peerIp) ?? []).filter(
      (timestamp) => timestamp > cutoff,
    );
    if (recent.length >= this.#redeemRateLimitMax) {
      this.#redeemAttempts.set(peerIp, recent);
      return false;
    }
    recent.push(now);
    this.#redeemAttempts.set(peerIp, recent);
    return true;
  }

  #buildUpstreamHeaders(
    req: IncomingMessage,
    upstream: URL,
    requestHost: string,
    scheme: "http" | "https",
    peerIp: string,
  ): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    for (const name of Object.keys(headers)) {
      if (name.startsWith("x-linger-") && !clientLingerHeaders.has(name)) {
        delete headers[name];
      }
    }
    delete headers.forwarded;
    delete headers["x-real-ip"];
    headers.host = upstream.host;
    headers["x-linger-mesh-forwarded"] = "1";
    const chain = isLoopbackHost(peerIp) && req.headers["x-forwarded-for"];
    headers["x-forwarded-for"] = chain
      ? [chain, peerIp].flat().join(", ")
      : peerIp;
    headers["x-forwarded-host"] = requestHost;
    headers["x-forwarded-proto"] = scheme;

    // Normalize strictly same-origin `Origin` headers to the local upstream
    // origin so TeamHub's internal WS/CSRF checks accept genuine same-origin
    // requests arriving over Tailscale while keeping cross-origin headers
    // untouched so TeamHub rejects foreign origins.
    const rawOrigin = req.headers.origin;
    if (typeof rawOrigin === "string" && rawOrigin.trim()) {
      const expectedOrigin = canonicalOrigin(`${scheme}://${requestHost}`);
      const actualOrigin = canonicalOrigin(rawOrigin);
      if (expectedOrigin && actualOrigin === expectedOrigin) {
        headers.origin = upstream.origin;
      }
    }
    return headers;
  }

  async #handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const gate = this.#checkPeerAndHost(req);
    if (!gate.ok) {
      this.#options.log?.warn("tailscale_mesh.request_rejected", {
        code: gate.code,
        peer_ip: gate.peerIp,
      });
      sendJson(res, gate.status, { ok: false, error: gate.code });
      return;
    }

    const rawUrl = req.url;
    if (
      typeof rawUrl !== "string" ||
      !rawUrl.startsWith("/") ||
      rawUrl.startsWith("//") ||
      /[\r\n\0\\]/u.test(rawUrl)
    ) {
      sendJson(res, 400, { ok: false, error: "INVALID_REQUEST_TARGET" });
      return;
    }

    const pathname = rawUrl.split("?", 1)[0] ?? "/";

    // Mesh is a remote display even via loopback Tailscale Serve.
    if (isLocalOnlyPath(rawUrl)) {
      sendJson(res, 403, { ok: false, error: "MESH_PATH_FORBIDDEN" });
      return;
    }
    if (pathname === "/__mesh/health" && req.method === "GET") {
      const upstreamOrigin = this.#options.getUpstreamOrigin();
      sendJson(res, upstreamOrigin ? 200 : 503, {
        ok: Boolean(upstreamOrigin),
        mesh_version: 1,
        hub_name: this.#options.hostName(),
      });
      return;
    }

    if (pathname === "/__mesh/redeem" && req.method === "POST") {
      await this.#handleRedeem(req, res, gate.peerIp);
      return;
    }

    const upstreamOrigin = this.#options.getUpstreamOrigin();
    if (!upstreamOrigin) {
      sendJson(res, 503, { ok: false, error: "HUB_UPSTREAM_UNAVAILABLE" });
      return;
    }

    let upstream: URL;
    try {
      upstream = new URL(upstreamOrigin);
    } catch {
      sendJson(res, 503, { ok: false, error: "HUB_UPSTREAM_INVALID" });
      return;
    }

    const scheme = incomingScheme(req, gate.peerIp);
    const publicOrigin = `${scheme}://${gate.requestHost}`;
    const shouldRewriteEnrollment =
      req.method === "POST" && ENROLLMENT_EXCHANGE_RE.test(pathname);
    const shouldRewriteDocumentPreview =
      req.method === "POST" && DOCUMENT_PREVIEW_SESSION_RE.test(pathname);
    const shouldRewriteInstallScript =
      req.method === "GET" && INSTALL_SCRIPT_RE.test(pathname);

    const headers = this.#buildUpstreamHeaders(
      req,
      upstream,
      gate.requestHost,
      scheme,
      gate.peerIp,
    );
    if (
      shouldRewriteEnrollment ||
      shouldRewriteDocumentPreview ||
      shouldRewriteInstallScript
    ) {
      // Request uncompressed text so JSON/script rewriting stays exact.
      headers["accept-encoding"] = "identity";
    }

    const proxyReq = http.request({
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: rawUrl,
      headers,
    });

    proxyReq.on("response", (reply) => {
      if (shouldRewriteEnrollment && reply.statusCode === 200) {
        void readUpstreamBody(reply, MAX_ENROLLMENT_EXCHANGE_BYTES).then(
          (buffer) => {
            if (!buffer) {
              if (!res.headersSent) {
                sendJson(res, 502, {
                  ok: false,
                  error: "UPSTREAM_RESPONSE_TOO_LARGE",
                });
              }
              return;
            }
            const rewritten = rewriteEnrollmentGatewayUrl(
              buffer.toString("utf8"),
              gate.requestHost,
              scheme,
            );
            const outHeaders: http.OutgoingHttpHeaders = { ...reply.headers };
            delete outHeaders["content-encoding"];
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = String(
              Buffer.byteLength(rewritten, "utf8"),
            );
            res.writeHead(reply.statusCode ?? 200, outHeaders);
            res.end(rewritten);
          },
        );
        return;
      }

      if (shouldRewriteDocumentPreview && reply.statusCode === 201) {
        void readUpstreamBody(reply, MAX_ENROLLMENT_EXCHANGE_BYTES).then(
          (buffer) => {
            if (!buffer) {
              if (!res.headersSent) {
                sendJson(res, 502, {
                  ok: false,
                  error: "UPSTREAM_RESPONSE_TOO_LARGE",
                });
              }
              return;
            }
            const rewritten = rewriteDocumentPreviewUrl(
              buffer.toString("utf8"),
              gate.requestHost,
              scheme,
            );
            const outHeaders: http.OutgoingHttpHeaders = { ...reply.headers };
            delete outHeaders["content-encoding"];
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = String(
              Buffer.byteLength(rewritten, "utf8"),
            );
            res.writeHead(reply.statusCode ?? 201, outHeaders);
            res.end(rewritten);
          },
        );
        return;
      }

      if (shouldRewriteInstallScript && reply.statusCode === 200) {
        void readUpstreamBody(reply, MAX_INSTALL_SCRIPT_BYTES).then(
          (buffer) => {
            if (!buffer) {
              if (!res.headersSent) {
                res.writeHead(502);
                res.end();
              }
              return;
            }
            const rewritten = rewriteInstallScriptOrigin(
              buffer.toString("utf8"),
              upstream.origin,
              publicOrigin,
            );
            const outHeaders: http.OutgoingHttpHeaders = { ...reply.headers };
            delete outHeaders["content-encoding"];
            delete outHeaders["transfer-encoding"];
            outHeaders["content-length"] = String(
              Buffer.byteLength(rewritten, "utf8"),
            );
            res.writeHead(reply.statusCode ?? 200, outHeaders);
            res.end(rewritten);
          },
        );
        return;
      }

      res.writeHead(
        reply.statusCode ?? 502,
        reply.statusMessage,
        reply.rawHeaders,
      );
      const abortDownstream = (): void => {
        if (!res.writableEnded && !res.destroyed) {
          res.destroy();
        }
      };
      reply.on("aborted", abortDownstream);
      reply.on("error", abortDownstream);
      reply.on("close", () => {
        if (!reply.complete) {
          abortDownstream();
        }
      });
      reply.pipe(res);
    });

    proxyReq.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 502, { ok: false, error: "HUB_UPSTREAM_UNREACHABLE" });
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });

    req.on("error", () => {
      proxyReq.destroy();
      if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
      }
    });

    req.pipe(proxyReq);
  }

  async #handleRedeem(
    req: IncomingMessage,
    res: ServerResponse,
    peerIp: string,
  ): Promise<void> {
    if (!this.#consumeRedeemRateLimit(peerIp)) {
      sendJson(res, 429, { ok: false, error: "RATE_LIMITED" });
      return;
    }

    const body = await readBoundedBody(req, MAX_JSON_BODY_BYTES);
    if (!body) {
      sendJson(res, 400, { ok: false, error: "INVALID_REQUEST" });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      sendJson(res, 400, { ok: false, error: "INVALID_JSON" });
      return;
    }
    const code =
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as Record<string, unknown>).code === "string"
        ? ((parsed as Record<string, unknown>).code as string).trim()
        : "";
    if (!code || !this.#options.invites.consume(code)) {
      sendJson(res, 401, { ok: false, error: "INVALID_OR_EXPIRED_INVITE" });
      return;
    }

    const sessionCookie = await this.#options
      .mintSession()
      .catch(() => undefined);
    if (!sessionCookie) {
      this.#options.log?.warn("tailscale_mesh.session_mint_failed", {});
      sendJson(res, 503, { ok: false, error: "HUB_SESSION_UNAVAILABLE" });
      return;
    }

    this.#options.log?.info("tailscale_mesh.invite_redeemed", {
      peer_ip: peerIp,
    });
    sendJson(res, 200, {
      ok: true,
      session_cookie: sessionCookie,
      hub_name: this.#options.hostName(),
    });
  }

  #handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const gate = this.#checkPeerAndHost(req);
    if (!gate.ok || isLocalOnlyPath(req.url)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      return;
    }
    const rawUrl = req.url;
    if (
      typeof rawUrl !== "string" ||
      !rawUrl.startsWith("/") ||
      rawUrl.startsWith("//") ||
      /[\r\n\0\\]/u.test(rawUrl)
    ) {
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
      return;
    }
    const upstreamOrigin = this.#options.getUpstreamOrigin();
    if (!upstreamOrigin) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n",
      );
      return;
    }
    let upstream: URL;
    try {
      upstream = new URL(upstreamOrigin);
    } catch {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n",
      );
      return;
    }

    const scheme = incomingScheme(req, gate.peerIp);
    const headers = this.#buildUpstreamHeaders(
      req,
      upstream,
      gate.requestHost,
      scheme,
      gate.peerIp,
    );

    const proxyReq = http.request({
      hostname: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: rawUrl,
      headers,
    });

    const onPreUpgradeClose = (): void => {
      proxyReq.destroy();
    };
    socket.once("close", onPreUpgradeClose);

    proxyReq.on("upgrade", (reply, upstreamSocket, upstreamHead) => {
      socket.off("close", onPreUpgradeClose);
      if (socket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      this.#trackSocket(upstreamSocket);
      const lines = [
        `HTTP/1.1 101 ${reply.statusMessage ?? "Switching Protocols"}`,
      ];
      for (let index = 0; index < reply.rawHeaders.length; index += 2) {
        lines.push(
          `${reply.rawHeaders[index]}: ${reply.rawHeaders[index + 1]}`,
        );
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket).pipe(upstreamSocket);
      upstreamSocket.on("error", () => socket.destroy());
      upstreamSocket.on("close", () => socket.destroy());
      socket.on("close", () => upstreamSocket.destroy());
    });

    proxyReq.on("response", (reply) => {
      socket.off("close", onPreUpgradeClose);
      reply.resume();
      socket.end(
        `HTTP/1.1 ${reply.statusCode ?? 502} ${reply.statusMessage ?? "Bad Gateway"}\r\nconnection: close\r\n\r\n`,
      );
    });

    proxyReq.on("error", () => {
      socket.off("close", onPreUpgradeClose);
      socket.destroy();
    });
    socket.on("error", () => proxyReq.destroy());
    proxyReq.end();
  }
}
