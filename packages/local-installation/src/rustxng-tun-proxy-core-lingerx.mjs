// Managed by LingerX. Single-source hardened loopback proxy and supervisor
// wrapper implementation for Native RustXNG TUN Fake-IP recovery.
// Pure Node ESM with zero external dependencies so source, dist, and bundled
// installer/desktop builds execute the exact same code path.
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";

export const RUSTXNG_PROXY_REALM = "Linger RustXNG";
const DEFAULT_ALLOWED_PORTS = new Set([80, 443]);
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENT_CONNECTIONS = 128;
const DEFAULT_TUN_INTERFACE_CACHE_MS = 1_000;
const CHILD_STDIO_DRAIN_AFTER_EXIT_MS = 1_000;
const PROCESS_STREAM_DRAIN_TIMEOUT_MS = 200;
const SIGNAL_RERAISE_FALLBACK_MS = 50;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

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

function parseIpv4Octets(address) {
  if (!net.isIPv4(address)) return undefined;
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  const octets = parts.map((part) => Number(part));
  if (
    octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)
  ) {
    return undefined;
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseIpv6Groups(address) {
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
      ? [...left, ...Array(missing).fill("0"), ...right]
      : left;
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
    const g6 = groups[6];
    const g7 = groups[7];
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }
  return undefined;
}

function isPublicIpv4Octets(octets) {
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
export function isTunFakeIpv4Address(rawIp) {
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
export function isPublicUnicastIp(rawIp) {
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
export function isValidPublicHostname(hostname) {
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
  getNetworkInterfaces = () => os.networkInterfaces(),
) {
  let interfaces;
  try {
    interfaces = getNetworkInterfaces();
  } catch {
    return false;
  }
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.internal) continue;
      if (info.family !== "IPv4" && info.family !== 4) continue;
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
export function isAirgapActiveForRustXNG(options = {}) {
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
  let raw;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return false;
    }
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

/**
 * Reports whether `proxyEnv` already contains a configured HTTP or HTTPS proxy.
 */
export function hasConfiguredHttpProxy(proxyEnv) {
  return Object.entries(proxyEnv).some(([key, value]) => {
    const upper = key.toUpperCase();
    return (
      (upper === "HTTP_PROXY" || upper === "HTTPS_PROXY") &&
      value.trim().length > 0
    );
  });
}

function defaultHostLookup(hostname) {
  return new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(Array.isArray(addresses) ? addresses : []);
    });
  });
}

/**
 * Validates `hostname` and resolves its allowed target IP addresses.
 * Permits native IPv4 `198.18.0.0/15` only for validated non-IP public
 * hostnames when Air-Gapped Mode is off and an active local TUN Fake-IP
 * interface exists. Fails closed if ANY DNS answer in a multi-answer set is
 * non-public / disallowed or uses IPv4-mapped IPv6 (`::ffff:...`).
 */
export async function resolveAllowedTargetIps(hostname, options = {}) {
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
  let records;
  try {
    records = await lookup(hostname);
  } catch {
    return { ok: false, reason: "dns_error" };
  }
  if (!records || !records.length) {
    return { ok: false, reason: "dns_error" };
  }

  let checkedTun = false;
  let tunActive = false;
  const isTunActive = () => {
    if (!checkedTun) {
      checkedTun = true;
      tunActive = options.hasTunFakeIpInterface
        ? options.hasTunFakeIpInterface()
        : hasActiveTunFakeIpInterface();
    }
    return tunActive;
  };

  const ipv4s = [];
  const ipv6s = [];
  const seen = new Set();
  for (const record of records) {
    const raw =
      typeof record?.address === "string" ? record.address.trim() : "";
    if (!raw) {
      return { ok: false, reason: "non_public_ip" };
    }
    // Reject IPv4-mapped IPv6 addresses in DNS answers (e.g. ::ffff:127.0.0.1, ::ffff:198.18.0.1).
    if (net.isIPv6(raw) && unmapIpv4Address(raw) !== undefined) {
      return { ok: false, reason: "non_public_ip" };
    }
    if (isPublicUnicastIp(raw)) {
      if (!seen.has(raw)) {
        seen.add(raw);
        if (net.isIPv4(raw)) ipv4s.push(raw);
        else ipv6s.push(raw);
      }
      continue;
    }
    if (net.isIPv4(raw) && isTunFakeIpv4Address(raw) && isTunActive()) {
      if (!seen.has(raw)) {
        seen.add(raw);
        ipv4s.push(raw);
      }
      continue;
    }
    // Fail closed whenever any returned address is non-public or disallowed.
    return { ok: false, reason: "non_public_ip" };
  }
  const ordered = [...ipv4s, ...ipv6s];
  if (ordered.length === 0) {
    return { ok: false, reason: "non_public_ip" };
  }
  return { ok: true, ips: ordered };
}

function constantTimeEquals(left, right) {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function parseConnectAuthority(authority, allowedPorts) {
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

function sanitizeForwardHeaders(headers, hostHeader) {
  const connectionTokens = new Set();
  const rawConn = headers.connection;
  const connText = Array.isArray(rawConn) ? rawConn.join(",") : rawConn;
  if (typeof connText === "string") {
    for (const token of connText.split(",")) {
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

function dialPinnedAddress(ips, port, timeoutMs, dial) {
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
      const socket = dial({ host, port, family, timeoutMs });
      let settled = false;

      const onConnect = () => {
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        socket.removeListener("error", onError);
        socket.removeListener("timeout", onTimeout);
        resolve({ socket, host, family });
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
      const onTimeout = () =>
        failAttempt(new Error("Upstream connection timed out."));

      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("timeout", onTimeout);
      socket.setTimeout(timeoutMs);
    };

    tryNext();
  });
}

function writeConnectError(socket, statusLine, headers = "") {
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
export async function createRustXNGTunProxyServer(options = {}) {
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
  const getInterfaces =
    options.networkInterfaces ?? (() => os.networkInterfaces());
  const dialFn =
    options.dial ??
    (({ host, port, family }) =>
      net.connect({ host, port, family, autoSelectFamily: false }));

  let cachedTunValue = false;
  let cachedTunAt = -Infinity;
  const hasTunActive = () => {
    const now = Date.now();
    if (tunCacheMs <= 0 || now - cachedTunAt >= tunCacheMs) {
      cachedTunValue = hasActiveTunFakeIpInterface(getInterfaces);
      cachedTunAt = now;
    }
    return cachedTunValue;
  };

  let activeConnections = 0;
  const trackedSockets = new Set();

  const isAuthorized = (req) => {
    const header = req.headers["proxy-authorization"];
    return (
      typeof header === "string" && constantTimeEquals(header, expectedAuth)
    );
  };

  const server = http.createServer((req, res) => {
    if (!isAuthorized(req)) {
      res.writeHead(407, {
        "Proxy-Authenticate": `Basic realm="${RUSTXNG_PROXY_REALM}"`,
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
    let targetUrl;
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
    const release = () => {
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
      if (res.destroyed || req.destroyed) {
        release();
        return;
      }
      if (!resolved.ok) {
        const status = resolved.reason === "dns_error" ? 502 : 403;
        res.writeHead(status, { Connection: "close" });
        res.end();
        release();
        return;
      }
      let dialed;
      try {
        dialed = await dialPinnedAddress(
          resolved.ips,
          port,
          connectTimeoutMs,
          dialFn,
        );
      } catch {
        if (!res.headersSent) {
          res.writeHead(502, { Connection: "close" });
        }
        res.end();
        release();
        return;
      }
      const upstreamSocket = dialed.socket;
      if (res.destroyed || req.destroyed) {
        upstreamSocket.destroy();
        release();
        return;
      }
      trackedSockets.add(upstreamSocket);
      upstreamSocket.once("close", () => trackedSockets.delete(upstreamSocket));

      const headers = sanitizeForwardHeaders(req.headers, targetUrl.host);
      // Omit `agent` so Node invokes `createConnection` directly on this
      // pre-dialed pinned socket without pooling (`agent: false` would create
      // a fresh http.Agent that ignores `createConnection`).
      const upstreamReq = http.request(
        {
          host: dialed.host,
          port,
          family: dialed.family,
          method: req.method ?? "GET",
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers,
          createConnection: () => upstreamSocket,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
          upstreamRes.once("error", () => {
            if (!res.destroyed) res.destroy();
            release();
          });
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
      res.once("close", () => {
        if (!res.writableEnded) {
          upstreamReq.destroy();
        }
      });
      req.on("error", () => {
        upstreamReq.destroy();
        release();
      });
      req.pipe(upstreamReq);
    })();
  });

  server.on("clientError", (_error, socket) => {
    if (!socket.destroyed && socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
    socket.destroy();
  });

  server.on("connect", (req, clientSocket, head) => {
    trackedSockets.add(clientSocket);
    clientSocket.once("close", () => trackedSockets.delete(clientSocket));

    if (!isAuthorized(req)) {
      writeConnectError(
        clientSocket,
        "407 Proxy Authentication Required",
        `Proxy-Authenticate: Basic realm="${RUSTXNG_PROXY_REALM}"\r\n`,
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
    const release = () => {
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
      if (clientSocket.destroyed) {
        release();
        return;
      }
      if (!resolved.ok) {
        const status =
          resolved.reason === "dns_error" ? "502 Bad Gateway" : "403 Forbidden";
        writeConnectError(clientSocket, status);
        release();
        return;
      }
      let upstream;
      try {
        upstream = (
          await dialPinnedAddress(
            resolved.ips,
            target.port,
            connectTimeoutMs,
            dialFn,
          )
        ).socket;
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
    server.close();
    throw new Error("RustXNG TUN proxy failed to bind a loopback TCP port.");
  }

  return {
    port: address.port,
    authToken,
    proxyUrl: `http://linger:${authToken}@127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        for (const sock of trackedSockets) {
          sock.destroy();
        }
        trackedSockets.clear();
        server.close(() => resolve());
      }),
  };
}

export function mergeNoProxy(existing) {
  const entries = (existing || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const loopback of ["localhost", "127.0.0.1", "::1"]) {
    if (!entries.includes(loopback)) entries.push(loopback);
  }
  return entries.join(",");
}

export function parseWrapperArgs(argv) {
  let airgapStatePath = "";
  let stateFilePath = "";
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
    } else if (arg === "--state-file" && i + 1 < argv.length) {
      stateFilePath = argv[++i];
    } else if (arg === "--exec" && i + 1 < argv.length) {
      executable = argv[++i];
    }
  }
  if (!executable) {
    throw new Error("Missing --exec argument for RustXNG wrapper.");
  }
  return { airgapStatePath, stateFilePath, executable, childArgs };
}

export function signalExitCode(signal) {
  const num =
    typeof signal === "string" ? os.constants.signals[signal] : undefined;
  return typeof num === "number" && num > 0 ? 128 + num : 1;
}

function writeWrapperState(stateFilePath, state) {
  if (!stateFilePath) return;
  try {
    writeFileSync(stateFilePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  } catch {
    // Non-fatal: readiness probe will retry or surface startup failure.
  }
}

function drainStream(stream, isBroken) {
  if (
    isBroken ||
    !stream ||
    stream.destroyed ||
    stream.writableEnded ||
    !stream.writable
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.off("close", finish);
      stream.off("error", finish);
      resolve();
    };
    const timer = setTimeout(finish, PROCESS_STREAM_DRAIN_TIMEOUT_MS);
    timer.unref?.();
    stream.once("close", finish);
    stream.once("error", finish);
    try {
      // Zero-byte write callback fires only after all queued libuv pipe writes
      // have been flushed to the OS kernel, even when writableNeedDrain is false.
      stream.write("", finish);
    } catch {
      finish();
    }
  });
}

function relayChildStream(childStream, dest) {
  let discarding = false;
  const ignoreChildError = () => {};
  const discardData = () => {};
  const switchToDiscard = () => {
    if (discarding) return;
    discarding = true;
    childStream.unpipe(dest);
    if (!childStream.destroyed && !childStream.readableEnded) {
      childStream.on("data", discardData);
      childStream.resume();
    }
  };
  const onDestClosedOrError = () => {
    switchToDiscard();
  };
  childStream.on("error", ignoreChildError);
  dest.on("error", onDestClosedOrError);
  dest.on("close", onDestClosedOrError);
  if (dest.destroyed || dest.writableEnded || !dest.writable) {
    switchToDiscard();
  } else {
    childStream.pipe(dest, { end: false });
  }
  return {
    isBroken: () => discarding,
  };
}

/**
 * Runs the hardened loopback proxy supervisor wrapper:
 *  1. Starts `createRustXNGTunProxyServer` on `127.0.0.1:0` with ephemeral auth.
 *  2. Spawns the RustXNG child with piped stdout/stderr (relayed with
 *     backpressure and EPIPE protection so the grandchild never inherits the
 *     parent supervisor's stdout/stderr FDs directly).
 *  3. Forwards SIGINT/SIGTERM/SIGHUP to the child, removes forwarding listeners
 *     before re-raising the child's terminating signal, and falls back to a
 *     nonzero exit code where re-signalling is unsupported (e.g. Windows).
 */
export async function runRustXNGTunProxyWrapper(argv) {
  const { airgapStatePath, stateFilePath, executable, childArgs } =
    parseWrapperArgs(argv);

  const proxy = await createRustXNGTunProxyServer({
    airgapStatePath: airgapStatePath || undefined,
    env: process.env,
  });

  writeWrapperState(stateFilePath, {
    version: 1,
    wrapperPid: process.pid,
    proxyPort: proxy.port,
  });

  const childEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const upper = key.toUpperCase();
    if (
      value !== undefined &&
      upper !== "HTTP_PROXY" &&
      upper !== "HTTPS_PROXY" &&
      upper !== "NO_PROXY"
    ) {
      childEnv[key] = value;
    }
  }
  const existingNoProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? "";
  childEnv.HTTP_PROXY = proxy.proxyUrl;
  childEnv.HTTPS_PROXY = proxy.proxyUrl;
  childEnv.NO_PROXY = mergeNoProxy(existingNoProxy);

  // Never pass inherited stdout/stderr to the child: if this wrapper is killed
  // abruptly (e.g. SIGKILL), a reparented grandchild holding supervisor pipes
  // would otherwise keep the supervisor waiting on `close` instead of cleaning
  // up and restarting. If either parent log pipe breaks (EPIPE/close), detach
  // and drain-discard that child stream independently so the child never stalls
  // on a full OS pipe buffer.
  const child = spawn(executable, childArgs, {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  const stdoutRelay = relayChildStream(child.stdout, process.stdout);
  const stderrRelay = relayChildStream(child.stderr, process.stderr);

  child.once("spawn", () => {
    writeWrapperState(stateFilePath, {
      version: 1,
      wrapperPid: process.pid,
      childPid: child.pid,
      proxyPort: proxy.port,
    });
  });

  const signalHandlers = new Map();
  const removeSignalHandlers = () => {
    for (const [sig, handler] of signalHandlers) {
      process.off(sig, handler);
    }
    signalHandlers.clear();
  };

  let receivedShutdownSignal = null;
  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => {
      if (receivedShutdownSignal === null) {
        receivedShutdownSignal = signal;
      }
      try {
        child.kill(signal);
      } catch {
        // Child already exited.
      }
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  let finalized = false;
  let exitDrainTimer;
  const finalizeExit = async (code, signal) => {
    if (finalized) return;
    finalized = true;
    clearTimeout(exitDrainTimer);
    removeSignalHandlers();
    await proxy.close().catch(() => {});
    await Promise.all([
      drainStream(process.stdout, stdoutRelay.isBroken()),
      drainStream(process.stderr, stderrRelay.isBroken()),
    ]);

    // Real RustXNG traps SIGTERM/SIGINT and exits gracefully with code 0.
    // Preserve actual child terminating signals and explicit nonzero exit codes,
    // while propagating the wrapper-directed shutdown signal when the child
    // exited 0 in response to it.
    const effectiveSignal =
      signal ?? (code === 0 ? receivedShutdownSignal : null);

    if (effectiveSignal) {
      const fallbackCode = signalExitCode(effectiveSignal);
      if (process.platform === "win32") {
        process.exit(fallbackCode);
        return;
      }
      // Keep the fallback timer ref'd so an ignored signal (SIG_IGN) still
      // terminates with a nonzero code instead of exiting cleanly with code 0.
      const fallbackTimer = setTimeout(() => {
        process.exit(fallbackCode);
      }, SIGNAL_RERAISE_FALLBACK_MS);
      try {
        process.kill(process.pid, effectiveSignal);
      } catch {
        clearTimeout(fallbackTimer);
        process.exit(fallbackCode);
      }
      return;
    }

    process.exit(typeof code === "number" ? code : 1);
  };

  child.once("error", (error) => {
    try {
      process.stderr.write(
        `Failed to launch RustXNG under TUN proxy wrapper: ${error.message}\n`,
      );
    } catch {
      // Ignore broken stderr.
    }
    void finalizeExit(1, null);
  });

  child.once("exit", (code, signal) => {
    if (finalized || exitDrainTimer !== undefined) return;
    // Close the proxy immediately once the child has exited so no stale proxy
    // remains open during pipe draining.
    void proxy.close().catch(() => {});
    exitDrainTimer = setTimeout(() => {
      if (finalized) return;
      child.stdout.destroy();
      child.stderr.destroy();
      void finalizeExit(code, signal);
    }, CHILD_STDIO_DRAIN_AFTER_EXIT_MS);
    exitDrainTimer.unref?.();
  });

  child.once("close", (code, signal) => {
    void finalizeExit(code, signal);
  });
}
