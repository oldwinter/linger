import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ALLOWED_V0_ROUTE_SPECS,
  buildUpstreamHeaders,
  CompanionGateway,
  DEFAULT_ROUTE_UPSTREAM_HEADER_TIMEOUTS,
  DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
  isAllowedV0Route,
  isForbiddenV0Path,
  JURY_DEBATE_UPSTREAM_HEADER_TIMEOUT_MS,
  normalizeRequestPath,
  PACKAGE_PREVIEW_UPSTREAM_HEADER_TIMEOUT_MS,
  readJsonBody,
  resolveUpstreamHeaderTimeoutMs,
  type UpstreamHeaderTimeoutRule,
} from "./companion/gateway.js";
import {
  discoverAddresses,
  extractHostName,
  isAllowedHostHeader,
  isBenchmarkOrProxyTunIpv4,
  isValidDnsName,
  isVirtualOrNonLanInterface,
} from "./companion/network.js";
import { PairingManager } from "./companion/pairing.js";
import { ensureTlsMaterial } from "./companion/tls.js";
import {
  inspectWorkspaceGit,
  isSensitiveFilePath,
  listWorkspaceTree,
  readWorkspaceFile,
  resolveConfinedTargetAsync,
  summarizeWorkspace,
  workspaceIdForRealPath,
  type ResolvedWorkspaceRoot,
} from "./companion/workspace-inspector.js";
import { ConnectorOAuth } from "./connector-oauth.js";
import { silentLog } from "./test-support.js";

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-pbt-gw-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-pbt-gw-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

const safeSegmentArb = fc
  .stringMatching(/^[a-zA-Z0-9_-]{1,24}$/u)
  .filter((seg) => seg !== "." && seg !== ".." && !seg.includes(".."));

function materializePattern(pattern: string, ids: readonly string[]): string {
  let idx = 0;
  return pattern
    .split("/")
    .map((part) => {
      if (part === ":") {
        const value = ids[idx] ?? "id_fallback";
        idx += 1;
        return value;
      }
      return part;
    })
    .join("/");
}

function makeFakeIncomingMessage(
  headers: http.IncomingHttpHeaders = {},
  remoteAddress = "127.0.0.1",
): IncomingMessage &
  EventEmitter & {
    paused: boolean;
    aborted: boolean;
    destroyed: boolean;
    pause: () => void;
  } {
  const emitter = new EventEmitter();
  const fake = Object.assign(emitter, {
    headers,
    method: "POST",
    url: "/companion/v1/pair",
    aborted: false,
    destroyed: false,
    paused: false,
    socket: { remoteAddress, destroyed: false, destroy: () => {} },
    pause() {
      fake.paused = true;
      return fake;
    },
  });
  return fake as unknown as IncomingMessage &
    EventEmitter & {
      paused: boolean;
      aborted: boolean;
      destroyed: boolean;
      pause: () => void;
    };
}

describe("CompanionGateway per-route header timeouts [72990fdca]", () => {
  it("obeys baseOverride precedence, invalid-timeout fallbacks, and strict wildcard matching", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...HTTP_METHODS),
        fc.array(safeSegmentArb, { minLength: 1, maxLength: 6 }),
        fc.oneof(
          fc.constant(undefined),
          fc.constant(0),
          fc.integer({ min: 1, max: 600_000 }),
          fc.integer({ min: -100_000, max: -1 }),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.constant(Number.NEGATIVE_INFINITY),
        ),
        (method, segments, baseOverride) => {
          const pathname = `/${segments.join("/")}`;
          const res = resolveUpstreamHeaderTimeoutMs(
            method,
            pathname,
            baseOverride === undefined
              ? undefined
              : { upstreamHeaderTimeoutMs: baseOverride },
          );
          if (baseOverride === 0) {
            expect(res).toBe(0);
          } else if (
            baseOverride !== undefined &&
            Number.isFinite(baseOverride) &&
            baseOverride > 0
          ) {
            expect(res).toBe(baseOverride);
          } else {
            expect(res).toBeGreaterThan(0);
            expect(Number.isFinite(res)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        safeSegmentArb,
        fc.constantFrom("POST", "post", " Post "),
        fc.constantFrom("", "/"),
        (tenantId, postMethod, trailingSlash) => {
          expect(
            resolveUpstreamHeaderTimeoutMs(
              postMethod,
              `/v0/local-arena/debates${trailingSlash}`,
            ),
          ).toBe(JURY_DEBATE_UPSTREAM_HEADER_TIMEOUT_MS);

          expect(
            resolveUpstreamHeaderTimeoutMs(
              postMethod,
              `/v0/tenants/${tenantId}/agents/package-preview-chat${trailingSlash}`,
            ),
          ).toBe(PACKAGE_PREVIEW_UPSTREAM_HEADER_TIMEOUT_MS);

          // Wrong method or extra segments fall back to the default timeout.
          expect(
            resolveUpstreamHeaderTimeoutMs("GET", "/v0/local-arena/debates"),
          ).toBe(DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS);
          expect(
            resolveUpstreamHeaderTimeoutMs(
              "POST",
              `/v0/tenants/${tenantId}/agents/package-preview-chat/extra`,
            ),
          ).toBe(DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS);
        },
      ),
      { numRuns: 80 },
    );

    // Explicit positive baseOverride without custom route rules suppresses defaults.
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 90_000 }),
        safeSegmentArb,
        (baseOverride, tenantId) => {
          for (const rule of DEFAULT_ROUTE_UPSTREAM_HEADER_TIMEOUTS) {
            const pathStr = materializePattern(rule.pattern, [tenantId]);
            expect(
              resolveUpstreamHeaderTimeoutMs(rule.method, pathStr, {
                upstreamHeaderTimeoutMs: baseOverride,
              }),
            ).toBe(baseOverride);
          }
        },
      ),
      { numRuns: 60 },
    );

    // Custom route overrides match strictly on method and segment count and validate timeout values.
    fc.assert(
      fc.property(
        fc.constantFrom(...HTTP_METHODS),
        safeSegmentArb,
        safeSegmentArb,
        fc.oneof(
          fc.constant(0),
          fc.integer({ min: 1, max: 300_000 }),
          fc.integer({ min: -10_000, max: -1 }),
          fc.constant(Number.NaN),
        ),
        fc.integer({ min: 500, max: 50_000 }),
        (method, prefix, id, ruleTimeout, baseOverride) => {
          const rules: readonly UpstreamHeaderTimeoutRule[] = [
            {
              method,
              pattern: `/v0/${prefix}/:/run`,
              timeoutMs: ruleTimeout,
            },
          ];
          const matched = resolveUpstreamHeaderTimeoutMs(
            method,
            `/v0/${prefix}/${id}/run`,
            {
              upstreamHeaderTimeoutMs: baseOverride,
              routeUpstreamHeaderTimeouts: rules,
            },
          );
          if (ruleTimeout === 0) {
            expect(matched).toBe(0);
          } else if (Number.isFinite(ruleTimeout) && ruleTimeout > 0) {
            expect(matched).toBe(ruleTimeout);
          } else {
            expect(matched).toBe(baseOverride);
          }

          const wrongCount = resolveUpstreamHeaderTimeoutMs(
            method,
            `/v0/${prefix}/${id}/run/more`,
            {
              upstreamHeaderTimeoutMs: baseOverride,
              routeUpstreamHeaderTimeouts: rules,
            },
          );
          expect(wrongCount).toBe(baseOverride);
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("CompanionGateway readJsonBody caps and single settlement [ad100a0b6]", () => {
  it("parses valid chunked JSON <= maxBytes and rejects oversized/aborted streams with zero leaked listeners", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          key: fc.string({ maxLength: 32 }),
          num: fc.integer({ min: -10_000, max: 10_000 }),
          flag: fc.boolean(),
        }),
        fc.integer({ min: 1, max: 8 }),
        async (payload, chunkCount) => {
          const raw = Buffer.from(JSON.stringify(payload), "utf8");
          const req = makeFakeIncomingMessage({
            "content-length": String(raw.length),
          });
          const promise = readJsonBody(req, raw.length + 16, 5_000);
          const step = Math.max(1, Math.ceil(raw.length / chunkCount));
          for (let i = 0; i < raw.length; i += step) {
            req.emit("data", raw.subarray(i, i + step));
          }
          req.emit("end");
          const result = await promise;
          expect(result).toEqual({ ok: true, data: payload });
          for (const ev of ["data", "end", "error", "aborted", "close"]) {
            expect(req.listenerCount(ev)).toBe(0);
          }
        },
      ),
      { numRuns: 40 },
    );

    // Oversized via Content-Length or streamed chunks always yields 413 + closeConnection + clean listeners.
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 8, max: 256 }),
        fc.integer({ min: 1, max: 128 }),
        fc.boolean(),
        async (maxBytes, excess, declareOversizeHeader) => {
          const totalBytes = maxBytes + excess;
          const headers: http.IncomingHttpHeaders = declareOversizeHeader
            ? { "content-length": String(totalBytes) }
            : {};
          const req = makeFakeIncomingMessage(headers);
          const promise = readJsonBody(req, maxBytes, 5_000);

          if (!declareOversizeHeader) {
            const payload = Buffer.alloc(totalBytes, 0x61);
            const split = Math.max(1, Math.floor(maxBytes / 2));
            for (let i = 0; i < payload.length; i += split) {
              req.emit("data", payload.subarray(i, i + split));
            }
            req.emit("end");
            req.emit("close");
          }

          const result = await promise;
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.status).toBe(413);
            expect(result.closeConnection).toBe(true);
          }
          expect(req.paused).toBe(true);
          for (const ev of ["data", "end", "error", "aborted", "close"]) {
            expect(req.listenerCount(ev)).toBe(0);
          }
        },
      ),
      { numRuns: 40 },
    );

    // Interleaved stream error/abort/close sequences settle once and detach all listeners.
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("error", "aborted", "close", "end"), {
          minLength: 1,
          maxLength: 5,
        }),
        async (events) => {
          const req = makeFakeIncomingMessage({});
          const promise = readJsonBody(req, 1024, 5_000);
          req.emit("data", Buffer.from('{"partial":', "utf8"));
          for (const ev of events) {
            if (ev === "error") {
              if (req.listenerCount("error") > 0) {
                req.emit("error", new Error("boom"));
              }
            } else {
              req.emit(ev);
            }
          }
          const result = await promise;
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.status).toBe(400);
          }
          for (const ev of ["data", "end", "error", "aborted", "close"]) {
            expect(req.listenerCount(ev)).toBe(0);
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("CompanionGateway route allowlist, path normalization, and header stripping [91808b7f8, 445c88135, b43871516]", () => {
  it("matches every ALLOWED_V0_ROUTE_SPECS entry and excludes all privileged control-plane paths", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: ALLOWED_V0_ROUTE_SPECS.length - 1 }),
        fc.array(safeSegmentArb, { minLength: 4, maxLength: 4 }),
        fc.constantFrom("", " ", "\t"),
        (specIdx, ids, pad) => {
          const [method, pattern] = ALLOWED_V0_ROUTE_SPECS[specIdx]!;
          const concretePath = materializePattern(pattern, ids);
          expect(
            isAllowedV0Route(
              `${pad}${method.toLowerCase()}${pad}`,
              concretePath,
            ),
          ).toBe(true);
          expect(isForbiddenV0Path(concretePath, method)).toBe(false);
          // Two arbitrary extra segments can never match any allowlisted route.
          const extraPath = `${concretePath}/unexpected_extra_1/unexpected_extra_2`;
          expect(isAllowedV0Route(method, extraPath)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );

    // Privileged control-plane paths are always rejected for all methods.
    const privilegedArb = fc.oneof(
      safeSegmentArb.map((s) => `/v0/auth/${s}`),
      safeSegmentArb.map((s) => `/v0/account/${s}`),
      safeSegmentArb.map((s) => `/v0/local/${s}`),
      fc.constant("/v0/me/phone-pairings"),
      fc.constant("/v0/mobile/relays"),
      safeSegmentArb.map(
        (id) => `/v0/tenants/${id}/local-computer-enrollments`,
      ),
      safeSegmentArb.map((id) => `/v0/tenants/${id}/mcp-servers`),
    );

    fc.assert(
      fc.property(
        privilegedArb,
        fc.constantFrom(...HTTP_METHODS),
        fc.constantFrom("", "?foo=bar", "#frag"),
        (privPath, method, suffix) => {
          expect(isAllowedV0Route(method, `${privPath}${suffix}`)).toBe(false);
          expect(isForbiddenV0Path(`${privPath}${suffix}`, method)).toBe(true);
          expect(isForbiddenV0Path(`${privPath}${suffix}`)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces universal complement and rejects traversal/encoded/control paths in isAllowedV0Route and normalizeRequestPath", () => {
    const adversarialPathArb = fc.oneof(
      fc.string({ maxLength: 80 }),
      fc
        .tuple(
          safeSegmentArb,
          fc.constantFrom(
            "%2e",
            "%2E",
            "%2f",
            "%2F",
            "%5c",
            "%5C",
            "%3f",
            "%23",
            "%00",
            "%0a",
            "%1f",
            "%7f",
            "..",
            ".",
            "\\",
            "\x00",
            "\x0d",
            "?",
            "#",
          ),
          safeSegmentArb,
        )
        .map(([a, bad, b]) => `/v0/${a}/${bad}/${b}`),
    );

    fc.assert(
      fc.property(
        adversarialPathArb,
        fc.constantFrom(...HTTP_METHODS),
        (rawPath, method) => {
          expect(isForbiddenV0Path(rawPath, method)).toBe(
            !isAllowedV0Route(method, rawPath),
          );
        },
      ),
      { numRuns: 100 },
    );

    // Paths containing forbidden encodings or traversal segments fail closed.
    fc.assert(
      fc.property(
        safeSegmentArb,
        fc.constantFrom(
          "%2e",
          "%2E",
          "%2f",
          "%2F",
          "%5c",
          "%5C",
          "%3f",
          "%3F",
          "%23",
          "%00",
          "%0a",
          "%1f",
          "%7f",
          "..",
          ".",
          "\\",
          "\x01",
          "\x7f",
          " ",
          "#frag",
        ),
        safeSegmentArb,
        (a, bad, b) => {
          const url = `/v0/${a}/${bad}/${b}`;
          expect(normalizeRequestPath(url).ok).toBe(false);
          expect(isAllowedV0Route("GET", url)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );

    // Reject repeated separators. Canonical paths must round-trip unchanged.
    fc.assert(
      fc.property(
        fc.array(safeSegmentArb, { minLength: 1, maxLength: 5 }),
        fc.array(fc.constantFrom("/", "//", "///"), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.option(
          fc.stringMatching(/^[a-zA-Z0-9_=&.-]{1,24}$/u).map((q) => `?${q}`),
          { nil: "" },
        ),
        (segs, slashes, query) => {
          const raw =
            segs
              .map((s, i) => `${slashes[i % slashes.length] ?? "/"}${s}`)
              .join("") + query;
          const res = normalizeRequestPath(raw);
          if (raw.includes("//")) {
            expect(res.ok).toBe(false);
            return;
          }
          expect(res.ok).toBe(true);
          if (res.ok) {
            expect(res.pathname.startsWith("/")).toBe(true);
            expect(res.pathname).not.toContain("//");
            expect(res.encodedPath).not.toContain("//");
            expect(decodeURIComponent(res.encodedPath)).toBe(res.pathname);
            expect(res.search).toBe(query);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("strips static hop-by-hop, Connection-nominated, x-forwarded-*, and x-linger-* headers in buildUpstreamHeaders", () => {
    const safeCustomHeaderArb = fc
      .stringMatching(/^x-app-[a-z0-9]{1,12}$/u)
      .filter(
        (h) => !h.startsWith("x-forwarded-") && !h.startsWith("x-linger-"),
      );
    const nominatedHeaderArb = fc.stringMatching(/^x-hop-[a-z0-9]{1,10}$/u);

    fc.assert(
      fc.property(
        fc.array(nominatedHeaderArb, { minLength: 1, maxLength: 3 }),
        fc.array(safeCustomHeaderArb, { minLength: 1, maxLength: 3 }),
        fc.stringMatching(/^[a-z0-9-]{1,16}$/u),
        fc.stringMatching(/^[a-z0-9-]{1,16}$/u),
        (nominated, safeNames, fwdSuffix, lingerSuffix) => {
          const nominatedSet = new Set(nominated);
          const safeFiltered = safeNames.filter((n) => !nominatedSet.has(n));
          const incoming: http.IncomingHttpHeaders = {
            connection: nominated.join(", "),
            authorization: "Bearer secret",
            cookie: "teamhub_session=stolen",
            host: "evil.example",
            origin: "https://evil.example",
            referer: "https://evil.example/page",
            "x-real-ip": "1.2.3.4",
            [`x-forwarded-${fwdSuffix}`]: "spoof",
            [`x-linger-${lingerSuffix}`]: "spoof",
          };
          for (const h of nominated) incoming[h] = "hop-val";
          for (const h of safeFiltered) incoming[h] = `val-${h}`;

          const req = makeFakeIncomingMessage(incoming);
          const out = buildUpstreamHeaders(req, "127.0.0.1:4000", {
            cookie: "teamhub_session=legit",
            "x-extra-token": "ok",
          });

          expect(out.host).toBe("127.0.0.1:4000");
          expect(out.cookie).toBe("teamhub_session=legit");
          expect(out["x-extra-token"]).toBe("ok");
          expect(out.authorization).toBeUndefined();
          expect(out.origin).toBeUndefined();
          expect(out.referer).toBeUndefined();
          expect(out["x-real-ip"]).toBeUndefined();
          expect(out.connection).toBeUndefined();

          for (const h of nominated) {
            expect(out[h]).toBeUndefined();
          }
          expect(out[`x-forwarded-${fwdSuffix}`]).toBeUndefined();
          expect(out[`x-linger-${lingerSuffix}`]).toBeUndefined();
          for (const h of safeFiltered) {
            expect(out[h]).toBe(`val-${h}`);
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("CompanionGateway pair rate-limit bucket pruning [b43871516]", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prunes expired IP buckets across advancing clocks and enforces per-IP limits", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 50, max: 200 }),
        fc.array(
          fc.record({
            ip: fc.constantFrom(
              "10.0.0.1",
              "10.0.0.2",
              "10.0.0.3",
              "192.168.1.9",
              "2001:db8::1",
            ),
            dt: fc.integer({ min: 0, max: 250 }),
          }),
          { minLength: 3, maxLength: 18 },
        ),
        async (limitMax, windowMs, events) => {
          let nowMs = 10_000;
          const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
          let capturedHandler:
            | ((req: IncomingMessage, res: ServerResponse) => void)
            | undefined;

          const createServerSpy = vi
            .spyOn(http, "createServer")
            .mockImplementation(((
              handler: (req: IncomingMessage, res: ServerResponse) => void,
            ) => {
              capturedHandler = handler;
              const fakeServer = Object.assign(new EventEmitter(), {
                headersTimeout: 0,
                requestTimeout: 0,
                keepAliveTimeout: 0,
                maxHeadersCount: 0,
                maxConnections: 0,
                listen: (_p: number, _h: string, cb?: () => void) => {
                  cb?.();
                  return fakeServer;
                },
                address: () => ({
                  port: 19999,
                  address: "127.0.0.1",
                  family: "IPv4",
                }),
                close: (cb?: () => void) => {
                  cb?.();
                  return fakeServer;
                },
                closeAllConnections: () => {},
              });
              return fakeServer as unknown as http.Server;
            }) as unknown as typeof http.createServer);

          try {
            await withTempDirAsync(async (dir) => {
              const pairing = new PairingManager({
                directory: dir,
                hostId: "host_rate",
                getHostName: () => "RateHost",
                getTlsFingerprint: () => "",
                getTenantId: () => "t1",
                mintDeviceSession: async () => undefined,
                now: () => nowMs,
              });
              const gateway = new CompanionGateway({
                port: 0,
                tls: false,
                pairing,
                hostId: "host_rate",
                getHostName: () => "RateHost",
                desktopVersion: "1.0.0",
                hostname: "rate-host.local",
                getAddresses: () => ({
                  lan: ["192.168.1.25"],
                  tailscale: [],
                  allIps: ["127.0.0.1", "::1", "192.168.1.25"],
                }),
                getTeamHubBaseUrl: () => undefined,
                getDocumentRuntimeUrl: () => undefined,
                getStatusSnapshot: () => ({
                  computer_id: null,
                  daemon_connection: "offline",
                  runtime_state: "idle",
                  active_operations: 0,
                  prevent_sleep: false,
                  local_server_phase: "stopped",
                  local_models_degraded: false,
                  server_url_mode: "unconfigured",
                }),
                pairRateLimitMax: limitMax,
                pairRateLimitWindowMs: windowMs,
                log: silentLog,
              });
              await gateway.start();
              expect(capturedHandler).toBeDefined();

              // Reference model tracking timestamps per IP.
              const model = new Map<string, number[]>();

              for (const ev of events) {
                nowMs += ev.dt;
                const cutoff = nowMs - windowMs;
                for (const [k, list] of model) {
                  const active = list.filter((ts) => ts > cutoff);
                  if (active.length === 0) model.delete(k);
                  else model.set(k, active);
                }
                const currentBucket = model.get(ev.ip) ?? [];
                const expectedLimited = currentBucket.length >= limitMax;
                if (!expectedLimited) {
                  currentBucket.push(nowMs);
                  model.set(ev.ip, currentBucket);
                }

                // Remote peers must address the LAN interface to reach the limiter.
                const req = makeFakeIncomingMessage(
                  { host: "192.168.1.25:19999", "content-length": "2" },
                  ev.ip,
                );
                let statusCode = 0;
                let ended!: () => void;
                const done = new Promise<void>((resolve) => {
                  ended = resolve;
                });
                const resObj = Object.assign(new EventEmitter(), {
                  headersSent: false,
                  destroyed: false,
                  writableEnded: false,
                  writeHead(code: number) {
                    statusCode = code;
                    resObj.headersSent = true;
                    return resObj;
                  },
                  end() {
                    resObj.writableEnded = true;
                    ended();
                    return resObj;
                  },
                });
                const res = resObj as unknown as ServerResponse;

                capturedHandler!(req, res);
                if (!expectedLimited) {
                  req.emit("data", Buffer.from("{}", "utf8"));
                  req.emit("end");
                }
                await done;

                if (expectedLimited) {
                  expect(statusCode).toBe(429);
                } else {
                  expect(statusCode).not.toBe(429);
                }
                expect(gateway.pairRateBucketCount()).toBeLessThanOrEqual(
                  model.size,
                );
                expect(gateway.pairRateBucketCount()).toBe(model.size);
              }

              await gateway.stop();
            });
          } finally {
            createServerSpy.mockRestore();
            dateSpy.mockRestore();
          }
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("Companion network discovery and DNS rebinding guards [9b702999b, b43871516]", () => {
  it("filters RFC 2544 TUN fake-IPs and virtual interfaces while preserving Tailscale on utun", () => {
    const oct = fc.integer({ min: 0, max: 255 });
    fc.assert(
      fc.property(oct, oct, oct, oct, (a, b, c, d) => {
        const ip = `${a}.${b}.${c}.${d}`;
        expect(isBenchmarkOrProxyTunIpv4(ip)).toBe(
          a === 198 && (b === 18 || b === 19),
        );
      }),
      { numRuns: 100 },
    );

    const virtualPrefixes = [
      "utun",
      "awdl",
      "llw",
      "bridge",
      "anpi",
      "docker",
      "veth",
      "virbr",
      "vmnet",
    ] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...virtualPrefixes),
        fc.stringMatching(/^[0-9a-zA-Z_-]{0,8}$/u),
        fc.boolean(),
        (prefix, suffix, uppercase) => {
          const name = (uppercase ? prefix.toUpperCase() : prefix) + suffix;
          expect(isVirtualOrNonLanInterface(name)).toBe(true);
        },
      ),
      { numRuns: 80 },
    );

    const mkInfo = (
      address: string,
      family: "IPv4" | "IPv6",
      internal = false,
    ): os.NetworkInterfaceInfo =>
      family === "IPv4"
        ? {
            address,
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "00:00:00:00:00:00",
            internal,
            cidr: `${address}/24`,
          }
        : {
            address,
            netmask: "ffff:ffff:ffff::",
            family: "IPv6",
            mac: "00:00:00:00:00:00",
            internal,
            scopeid: 0,
            cidr: `${address}/48`,
          };

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 254 }),
        fc.integer({ min: 64, max: 127 }),
        fc.integer({ min: 1, max: 254 }),
        fc.constantFrom(...virtualPrefixes),
        fc.constantFrom(18, 19),
        (lanHost, tsSecond, tsHost, virtPrefix, tunSecond) => {
          const lanIp = `192.168.1.${lanHost}`;
          const tunIp = `198.${tunSecond}.0.${lanHost}`;
          const tsV4 = `100.${tsSecond}.0.${tsHost}`;
          const tsV6 = `fd7a:115c:a1e0::${tsHost.toString(16)}`;
          const virtLanIp = `10.99.0.${lanHost}`;

          const result = discoverAddresses({
            en0: [
              mkInfo(lanIp, "IPv4"),
              mkInfo(lanIp, "IPv4"),
              mkInfo(tunIp, "IPv4"),
            ],
            [`${virtPrefix}3`]: [
              mkInfo(virtLanIp, "IPv4"),
              mkInfo(tsV4, "IPv4"),
              mkInfo(tsV6, "IPv6"),
              mkInfo(tunIp, "IPv4"),
            ],
          });

          expect(result.lan).toContain(lanIp);
          expect(result.lan).not.toContain(tunIp);
          expect(result.lan).not.toContain(virtLanIp);
          expect(result.tailscale).toContain(tsV4);
          expect(result.tailscale).toContain(tsV6);
          // Disjoint and deduplicated.
          expect(new Set(result.lan).size).toBe(result.lan.length);
          expect(new Set(result.tailscale).size).toBe(result.tailscale.length);
          for (const ip of result.lan) {
            expect(result.tailscale).not.toContain(ip);
            expect(isBenchmarkOrProxyTunIpv4(ip)).toBe(false);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("enforces strict Host header DNS rebinding guards including machine-bound *.ts.net labels", () => {
    const labelArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,12}[a-z0-9]$/u);

    fc.assert(
      fc.property(
        labelArb,
        labelArb,
        labelArb,
        fc.integer({ min: 64, max: 127 }),
        fc.integer({ min: 1, max: 254 }),
        fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
        (machine, tailnet, otherMachine, tsB, tsD, port) => {
          fc.pre(otherMachine !== machine);
          const localIp = `100.${tsB}.1.${tsD}`;
          const foreignTsIp = `100.${tsB}.2.${tsD}`;
          const opts = {
            localIps: new Set<string>(["127.0.0.1", "::1", localIp]),
            hostname: `${machine}.local`,
          };
          const portSuffix = port !== undefined ? `:${port}` : "";

          // Own machine *.ts.net with >=2 labels before .ts.net is allowed.
          expect(
            isAllowedHostHeader(
              `${machine}.${tailnet}.ts.net${portSuffix}`,
              opts,
            ),
          ).toBe(true);
          // Single label before .ts.net is rejected.
          expect(
            isAllowedHostHeader(`${machine}.ts.net${portSuffix}`, opts),
          ).toBe(false);
          // Foreign machine on same tailnet is rejected.
          expect(
            isAllowedHostHeader(
              `${otherMachine}.${tailnet}.ts.net${portSuffix}`,
              opts,
            ),
          ).toBe(false);
          // Foreign Tailscale CGNAT IP not in localIps is rejected.
          expect(isAllowedHostHeader(`${foreignTsIp}${portSuffix}`, opts)).toBe(
            false,
          );
          // Local IP in localIps is allowed.
          expect(isAllowedHostHeader(`${localIp}${portSuffix}`, opts)).toBe(
            true,
          );
        },
      ),
      { numRuns: 80 },
    );

    // Malformed Host headers and invalid DNS names never throw and fail closed.
    fc.assert(
      fc.property(fc.string({ maxLength: 100 }), (rawHost) => {
        const extracted = extractHostName(rawHost);
        if (extracted !== null) {
          expect(extracted).toBe(extracted.toLowerCase());
          expect(/[\s/@\\?#,]/u.test(extracted)).toBe(false);
        }
        if (rawHost.length > 253) {
          expect(isValidDnsName(rawHost)).toBe(false);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("PairingManager PIN normalization, single-use, and lockout [57ad26e46]", () => {
  it("accepts whitespace/hyphen-formatted PINs, decrements remaining_attempts monotonically, locks at maxAttempts, and consumes window on success", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 0, max: 5 }),
        fc.array(fc.constantFrom(" ", "-", "  ", "- -"), {
          minLength: 1,
          maxLength: 5,
        }),
        async (maxAttempts, wrongBeforeRight, separators) => {
          await withTempDirAsync(async (dir) => {
            let nowMs = 1_000_000;
            const pm = new PairingManager({
              directory: dir,
              hostId: "host-pbt",
              getHostName: () => "Host",
              getTlsFingerprint: () => "fp",
              getTenantId: () => "tenant-1",
              mintDeviceSession: async () => ({
                sessionCookie: "sess_cookie_value",
                sessionMode: "dedicated",
              }),
              now: () => nowMs,
              maxAttempts,
              pairingTtlMs: 60_000,
            });
            const win = pm.openPairingWindow();
            const wrongPin = win.pin === "000000" ? "999999" : "000000";

            let prevRemaining = maxAttempts;
            let locked = false;
            for (let i = 0; i < wrongBeforeRight; i += 1) {
              const res = await pm.pair({
                pin: wrongPin,
                device_name: "Phone",
                platform: "ios",
              });
              expect(res.ok).toBe(false);
              if (!res.ok) {
                if (i + 1 >= maxAttempts) {
                  expect(res.code).toBe("PAIRING_LOCKED");
                  expect(pm.lastPairingOutcome()?.kind).toBe("locked");
                  expect(pm.isPairingOpen()).toBe(false);
                  locked = true;
                  break;
                }
                expect(res.code).toBe("INVALID_CODE");
                const rem = res.details?.remaining_attempts ?? -1;
                expect(rem).toBe(prevRemaining - 1);
                prevRemaining = rem;
              }
            }

            // Format the valid 6-digit PIN with random spaces and hyphens.
            const formattedPin =
              (separators[0] ?? "") +
              win.pin.slice(0, 3) +
              (separators[1] ?? " ") +
              win.pin.slice(3) +
              (separators[2] ?? "");

            const finalAttempt = await pm.pair({
              pin: formattedPin,
              device_name: "Phone",
              platform: "ios",
            });

            if (locked) {
              expect(finalAttempt.ok).toBe(false);
              if (!finalAttempt.ok) {
                expect(finalAttempt.code).toBe("PAIRING_CLOSED");
              }
            } else {
              expect(finalAttempt.ok).toBe(true);
              expect(pm.isPairingOpen()).toBe(false);
              expect(pm.isPairingCompleting()).toBe(false);
              expect(pm.lastPairingOutcome()?.kind).toBe("paired");
              // Replaying the same formatted PIN must fail because window was consumed.
              const replay = await pm.pair({
                pin: formattedPin,
                device_name: "Phone2",
                platform: "ios",
              });
              expect(replay.ok).toBe(false);
              if (!replay.ok) {
                expect(replay.code).toBe("PAIRING_CLOSED");
              }
            }
            nowMs += 1000;
            pm.flush();
          });
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("Companion TLS customHost SAN parsing [b43871516]", () => {
  it("preserves bare IPv6 customHost intact as an IP SAN and drops invalid customHost strings", () => {
    const ipv6Arb = fc
      .tuple(
        fc.integer({ min: 1, max: 0xfffe }),
        fc.integer({ min: 1, max: 0xfffe }),
        fc.integer({ min: 1, max: 0xfffe }),
      )
      .map(([a, b, c]) => ({
        compact: `fd12:3456:${a.toString(16)}:${b.toString(16)}::${c.toString(16)}`,
        expanded: `fd12:3456:${a.toString(16)}:${b.toString(16)}:0:0:0:${c.toString(16)}`,
      }));

    fc.assert(
      fc.property(ipv6Arb, ({ compact, expanded }) => {
        withTempDir((dir) => {
          const mat = ensureTlsMaterial(dir, {
            hostname: "pbt-host",
            customHost: compact,
            forceRegenerate: true,
          });
          const cert = new X509Certificate(mat.certPem);
          const alt = (cert.subjectAltName ?? "").toLowerCase();
          expect(net.isIPv6(compact)).toBe(true);
          expect(alt).toContain(`ip address:${expanded.toLowerCase()}`);
        });
      }),
      { numRuns: 10 },
    );

    const invalidCustomHostArb = fc.constantFrom(
      "bad host with spaces",
      "http://evil.example/path",
      "evil.example:99999",
      "not_valid_underscore.example",
      "-leading-dash.example",
      "has/slash.example",
    );

    fc.assert(
      fc.property(invalidCustomHostArb, (badHost) => {
        withTempDir((dir) => {
          const mat = ensureTlsMaterial(dir, {
            hostname: "pbt-host",
            customHost: badHost,
            forceRegenerate: true,
          });
          const cert = new X509Certificate(mat.certPem);
          const alt = cert.subjectAltName ?? "";
          expect(alt).not.toContain(badHost);
        });
      }),
      { numRuns: 6 },
    );
  });
});

describe("WorkspaceInspector async confinement and hardened git env [ad100a0b6, 3a97db9d0]", () => {
  it("confines resolveConfinedTargetAsync and readWorkspaceFile strictly inside workspace realpath and blocks escapes, .git, and secrets", async () => {
    await withTempDirAsync(async (baseDir) => {
      const repoDir = path.join(baseDir, "ws");
      const outsideDir = path.join(baseDir, "outside");
      mkdirSync(path.join(repoDir, "src"), { recursive: true });
      mkdirSync(path.join(repoDir, ".git"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const outsideFile = path.join(outsideDir, "secret.txt");
      writeFileSync(outsideFile, "OUTSIDE_SECRET");
      writeFileSync(
        path.join(repoDir, "src", "ok.ts"),
        "export const x = 1;\n",
      );
      writeFileSync(path.join(repoDir, ".env"), "API_KEY=supersecret\n");
      writeFileSync(path.join(repoDir, ".git", "config"), "[core]\n");
      symlinkSync(outsideFile, path.join(repoDir, "escape.txt"));
      symlinkSync(path.join(repoDir, ".git"), path.join(repoDir, "git-link"));

      const rootReal = realpathSync(repoDir);
      const ws: ResolvedWorkspaceRoot = {
        id: workspaceIdForRealPath(rootReal),
        name: "ws",
        rootReal,
        rootBasename: "ws",
        source: "configured",
      };

      const adversarialRelArb = fc.oneof(
        fc.constantFrom(
          "../outside/secret.txt",
          "src/../../outside/secret.txt",
          "/etc/passwd",
          "C:\\Windows\\win.ini",
          "src\\ok.ts",
          "src/ok.ts\x00.txt",
          "escape.txt",
          ".git/config",
          "git-link/config",
        ),
        fc
          .array(fc.constantFrom("..", "src", ".git", "a\\b"), {
            minLength: 1,
            maxLength: 4,
          })
          .filter((parts) => parts.some((p) => p !== "src"))
          .map((parts) => parts.join("/")),
      );

      await fc.assert(
        fc.asyncProperty(adversarialRelArb, async (relPath) => {
          const resolved = await resolveConfinedTargetAsync(rootReal, relPath);
          expect(resolved.ok).toBe(false);
          const readRes = await readWorkspaceFile(ws, relPath);
          expect(readRes.ok).toBe(false);
        }),
        { numRuns: 40 },
      );

      // Sensitive filenames are always blocked from readWorkspaceFile.
      const sensitiveNameArb = fc.constantFrom(
        ".env",
        ".env.local",
        ".env.production",
        "id_rsa",
        "server.key",
        "cert.pem",
        "credentials.json",
        "secrets.json",
      );
      await fc.assert(
        fc.asyncProperty(sensitiveNameArb, async (name) => {
          expect(isSensitiveFilePath(name)).toBe(true);
          const target = path.join(repoDir, name);
          writeFileSync(target, "SECRET_VAL=1");
          const readRes = await readWorkspaceFile(ws, name);
          expect(readRes.ok).toBe(false);
          if (!readRes.ok) {
            expect(readRes.status).toBe(403);
          }
        }),
        { numRuns: 16 },
      );

      // Tree listing hides .git and escaping symlinks.
      const tree = await listWorkspaceTree(ws, "", "");
      expect(tree.ok).toBe(true);
      if (tree.ok) {
        const names = tree.data.entries.map((e) => e.name);
        expect(names).not.toContain(".git");
        expect(names).not.toContain("escape.txt");
        expect(names).not.toContain("git-link");
      }
    });
  });

  it("strips poisoned GIT_* env vars and disables repo diff.external/fsmonitor during workspace git inspection", async () => {
    await withTempDirAsync(async (baseDir) => {
      const repoDir = path.join(baseDir, "git-ws");
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(path.join(repoDir, "hello.txt"), "initial\n");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Tester",
        GIT_AUTHOR_EMAIL: "tester@linger.dev",
        GIT_COMMITTER_NAME: "Tester",
        GIT_COMMITTER_EMAIL: "tester@linger.dev",
      };
      execFileSync("git", ["init", "-b", "main"], {
        cwd: repoDir,
        env: gitEnv,
      });
      execFileSync("git", ["add", "hello.txt"], { cwd: repoDir, env: gitEnv });
      execFileSync("git", ["commit", "-m", "init"], {
        cwd: repoDir,
        env: gitEnv,
      });
      // Inject malicious diff.external that would create a marker file if executed.
      const markerPath = path.join(baseDir, "pwned-marker");
      execFileSync("git", ["config", "diff.external", `touch ${markerPath}`], {
        cwd: repoDir,
        env: gitEnv,
      });
      writeFileSync(path.join(repoDir, "hello.txt"), "modified\n");

      const rootReal = realpathSync(repoDir);
      const ws: ResolvedWorkspaceRoot = {
        id: workspaceIdForRealPath(rootReal),
        name: "git-ws",
        rootReal,
        rootBasename: "git-ws",
        source: "configured",
      };

      const poisonedKeys = [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_SSH_COMMAND",
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
      ] as const;

      await fc.assert(
        fc.asyncProperty(
          fc.subarray([...poisonedKeys], { minLength: 1 }),
          fc.stringMatching(/^[a-z0-9/_-]{3,16}$/u),
          async (keysToPoison, bogusVal) => {
            const saved = new Map<string, string | undefined>();
            for (const k of keysToPoison) {
              saved.set(k, process.env[k]);
              process.env[k] = `/nonexistent/poison/${bogusVal}`;
            }
            try {
              const summary = await summarizeWorkspace(ws);
              expect(summary.is_git).toBe(true);
              expect(summary.branch).toBe("main");

              const gitRes = await inspectWorkspaceGit(ws, {
                diffPath: "hello.txt",
              });
              expect(gitRes.ok).toBe(true);
              if (gitRes.ok) {
                expect(gitRes.data.diff).toContain("modified");
              }
            } finally {
              for (const [k, prev] of saved) {
                if (prev === undefined) delete process.env[k];
                else process.env[k] = prev;
              }
            }
          },
        ),
        { numRuns: 6 },
      );
    });
  });
});

describe("ConnectorOAuth generation-fenced lifecycle [470eed7f0]", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("evicts expired callbacks, returns 404 with security headers for bad/malformed routes, and resets cleanly across stop()", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("POST", "PUT", "DELETE", "GET"),
        fc.constantFrom(
          "/other/path",
          "/oauth/connector/unknown-token",
          "/oauth/connector/%ZZ%invalid",
        ),
        fc.option(fc.stringMatching(/^[a-zA-Z0-9_-]{1,32}$/u), {
          nil: undefined,
        }),
        async (badMethod, badPath, accountId) => {
          let nowMs = 1_700_000_000_000;
          const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
          const oauth = new ConnectorOAuth();
          try {
            // Prepare and expire a callback past the 15-minute TTL.
            let expiredCalled = false;
            const expiredUrl = await oauth.prepare(() => {
              expiredCalled = true;
            });
            nowMs += 16 * 60_000;
            const expiredStatus = await new Promise<number>(
              (resolve, reject) => {
                http
                  .get(expiredUrl, (res) => {
                    res.resume();
                    res.on("end", () => resolve(res.statusCode ?? 0));
                  })
                  .on("error", reject);
              },
            );
            expect(expiredStatus).toBe(404);
            expect(expiredCalled).toBe(false);

            // Stop and prepare again to verify fresh generation resets cleanly.
            oauth.stop();
            let returned: string | undefined | null = null;
            const callbackUrl = await oauth.prepare((id) => {
              returned = id;
            });
            const parsed = new URL(callbackUrl);

            // Bad path or method returns 404 with security headers.
            const badRes = await new Promise<{
              status: number;
              headers: http.IncomingHttpHeaders;
            }>((resolve, reject) => {
              const req = http.request(
                {
                  hostname: "127.0.0.1",
                  port: Number(parsed.port),
                  method: badMethod,
                  path: badPath,
                },
                (res) => {
                  res.resume();
                  res.on("end", () =>
                    resolve({
                      status: res.statusCode ?? 0,
                      headers: res.headers,
                    }),
                  );
                },
              );
              req.on("error", reject);
              req.end();
            });
            expect(badRes.status).toBe(404);
            expect(badRes.headers["x-content-type-options"]).toBe("nosniff");
            expect(badRes.headers["x-frame-options"]).toBe("DENY");
            expect(badRes.headers["cache-control"]).toBe("no-store");

            // Valid callback succeeds once and replays return 404.
            const query = accountId
              ? `?connected_account_id=${encodeURIComponent(accountId)}`
              : "";
            const okRes = await new Promise<number>((resolve, reject) => {
              http
                .get(`${callbackUrl}${query}`, (res) => {
                  res.resume();
                  res.on("end", () => resolve(res.statusCode ?? 0));
                })
                .on("error", reject);
            });
            expect(okRes).toBe(200);
            expect(returned).toBe(accountId);

            const replayStatus = await new Promise<number>(
              (resolve, reject) => {
                http
                  .get(callbackUrl, (res) => {
                    res.resume();
                    res.on("end", () => resolve(res.statusCode ?? 0));
                  })
                  .on("error", reject);
              },
            );
            expect(replayStatus).toBe(404);
          } finally {
            oauth.stop();
            dateSpy.mockRestore();
          }
        },
      ),
      { numRuns: 10 },
    );
  });

  it("immediately rejects pending prepare() promises when stop() is called mid-listen and recovers cleanly on subsequent prepare()", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        async (concurrentPrepares) => {
          const oauth = new ConnectorOAuth();
          try {
            const pending = Array.from({ length: concurrentPrepares }, () =>
              oauth.prepare(() => undefined),
            );
            oauth.stop();
            const settled = await Promise.allSettled(pending);
            for (const outcome of settled) {
              expect(outcome.status).toBe("rejected");
              if (outcome.status === "rejected") {
                expect(String(outcome.reason)).toContain("stopped");
              }
            }

            // A fresh prepare() after aborting mid-listen must bind and succeed.
            const nextUrl = await oauth.prepare(() => undefined);
            expect(nextUrl).toMatch(
              /^http:\/\/127\.0\.0\.1:\d+\/oauth\/connector\/[0-9a-f]{48}$/,
            );
          } finally {
            oauth.stop();
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});
