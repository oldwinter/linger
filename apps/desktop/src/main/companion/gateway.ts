import http, {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import type { Duplex } from "node:stream";

import type { Logger } from "../log.js";
import type { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import {
  discoverAddresses,
  isAllowedHostHeader,
  type DiscoveredAddresses,
} from "./network.js";
import { extractSessionFromSetCookie, type PairingManager } from "./pairing.js";
import type { TlsMaterial } from "./tls.js";
import {
  discoverWorkspaceRoots,
  inspectWorkspaceGit,
  listWorkspaceTree,
  readWorkspaceFile,
  summarizeWorkspace,
  type WorkspaceRootSpec,
} from "./workspace-inspector.js";

export interface CompanionRuntimeStatusSnapshot {
  readonly computer_id: string | null;
  readonly daemon_connection: string;
  readonly runtime_state: string;
  readonly active_operations: number;
  readonly prevent_sleep: boolean;
  readonly local_server_phase: string;
  readonly local_models_degraded: boolean;
  readonly server_url_mode: "local" | "remote" | "unconfigured";
}

export interface CompanionGatewayOptions {
  readonly bindHost?: string;
  readonly port: number;
  readonly tls: boolean;
  readonly tlsMaterial?: TlsMaterial;
  readonly pairing: PairingManager;
  readonly hostId: string;
  readonly getHostName: () => string;
  readonly desktopVersion: string;
  readonly customHost?: string;
  readonly hostname?: string;
  readonly getAddresses?: () => DiscoveredAddresses;
  readonly getTailscaleDnsNames?: () => readonly string[];
  readonly getLiveKitUpstreamUrl?: () => string | undefined;
  readonly getTeamHubBaseUrl: () => string | undefined;
  readonly getDocumentRuntimeUrl: () => string | undefined;
  readonly getStatusSnapshot: () => CompanionRuntimeStatusSnapshot;
  readonly getHerdrCoreBridge?: () => HerdrCoreLocalBridge | undefined;
  readonly getWorkspaceRoots?: () => readonly WorkspaceRootSpec[];
  readonly onConnectionsChanged?: () => void;
  readonly log?: Logger;
  readonly pairRateLimitMax?: number;
  readonly pairRateLimitWindowMs?: number;
  readonly maxSsePerDevice?: number;
  readonly maxSseTotal?: number;
  readonly maxConnections?: number;
  readonly headersTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly keepAliveTimeoutMs?: number;
  readonly bodyReadTimeoutMs?: number;
  readonly upstreamHeaderTimeoutMs?: number;
  /** Optional per-route upstream response-header timeout overrides. */
  readonly routeUpstreamHeaderTimeouts?: readonly UpstreamHeaderTimeoutRule[];
  readonly wsHandshakeTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

interface ActiveConnection {
  readonly id: number;
  readonly deviceId: string;
  kind: "http" | "sse" | "ws";
  readonly destroy: () => void;
}

const MAX_JSON_BODY_BYTES = 16 * 1024;
const ADDRESS_CACHE_TTL_MS = 10_000;
const DEFAULT_PAIR_RATE_LIMIT_MAX = 15;
const DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_MAX_SSE_PER_DEVICE = 4;
const DEFAULT_MAX_SSE_TOTAL = 16;
const DEFAULT_MAX_HTTP_CONNECTIONS = 256;
const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const DEFAULT_BODY_READ_TIMEOUT_MS = 15_000;
export interface UpstreamHeaderTimeoutRule {
  readonly method: string;
  readonly pattern: string;
  readonly timeoutMs: number;
}

export const DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS = 15_000;
export const JURY_DEBATE_UPSTREAM_HEADER_TIMEOUT_MS = 120_000;
export const PACKAGE_PREVIEW_UPSTREAM_HEADER_TIMEOUT_MS = 35_000;
const DEFAULT_WS_HANDSHAKE_TIMEOUT_MS = 15_000;

/**
 * Synchronous local-inference endpoints legitimately hold response headers
 * longer than the default 15s companion gateway timeout (matching TeamHub's
 * 120s local-arena proxy and 30s sandbox trial completer + margin).
 */
export const DEFAULT_ROUTE_UPSTREAM_HEADER_TIMEOUTS: readonly UpstreamHeaderTimeoutRule[] =
  [
    {
      method: "POST",
      pattern: "/v0/local-arena/debates",
      timeoutMs: JURY_DEBATE_UPSTREAM_HEADER_TIMEOUT_MS,
    },
    {
      method: "POST",
      pattern: "/v0/tenants/:/agents/package-preview-chat",
      timeoutMs: PACKAGE_PREVIEW_UPSTREAM_HEADER_TIMEOUT_MS,
    },
  ];
const DEFAULT_STOP_TIMEOUT_MS = 2_000;

const STRIPPED_UPSTREAM_HEADERS = new Set([
  "authorization",
  "connection",
  "cookie",
  "forwarded",
  "host",
  "keep-alive",
  "origin",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "referer",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-real-ip",
]);

const STRIPPED_UPSTREAM_HEADER_PREFIXES = [
  "x-forwarded-",
  "x-linger-",
] as const;

interface AllowedV0Route {
  readonly method: string;
  readonly segments: readonly string[];
}

// Strict method + path allowlist aligned with apps/teamhub/internal/mobilegateway/allowlist.go
// and the Desktop Companion mobile client routes in mobile/internal/api/**.
// High-risk control-plane routes (auth/account email/password, local identity/session,
// phone pairings/approvals, mobile relay management, local computer enrollments/removal,
// voice provider keys, collaboration credentials, Agent MCP & external channel/webhook
// configuration, and Local AI Lab admin routes) are intentionally excluded.
export const ALLOWED_V0_ROUTE_SPECS: readonly (readonly [string, string])[] = [
  ["GET", "/v0/me"],
  ["GET", "/v0/session"],
  ["POST", "/v0/session"],
  ["GET", "/v0/events"],
  ["GET", "/v0/tenants/:/rooms"],
  ["GET", "/v0/tenants/:/another-me"],
  ["GET", "/v0/tenants/:/agent-availability"],
  ["GET", "/v0/tenants/:/agents"],
  ["PATCH", "/v0/tenants/:/agents/:"],
  ["DELETE", "/v0/tenants/:/agents/:"],
  ["PUT", "/v0/tenants/:/agents/:/avatar"],
  ["GET", "/v0/tenants/:/agents/:/avatar-image"],
  ["GET", "/v0/tenants/:/agents/:/skill-bindings"],
  ["PUT", "/v0/tenants/:/agents/:/skill-bindings/:"],
  ["DELETE", "/v0/tenants/:/agents/:/skill-bindings/:"],
  ["GET", "/v0/rooms/:"],
  ["DELETE", "/v0/rooms/:"],
  ["GET", "/v0/rooms/:/events"],
  ["GET", "/v0/rooms/:/members"],
  ["PUT", "/v0/rooms/:/members/:"],
  ["DELETE", "/v0/rooms/:/members/:"],
  ["PUT", "/v0/rooms/:/participation"],
  ["GET", "/v0/rooms/:/messages"],
  ["GET", "/v0/rooms/:/messages/:"],
  ["GET", "/v0/rooms/:/messages/:/activities"],
  ["POST", "/v0/rooms/:/messages/:/forward"],
  ["POST", "/v0/rooms/:/messages"],
  ["PUT", "/v0/rooms/:/read-state"],
  ["POST", "/v0/rooms/:/message-attachment-uploads"],
  ["DELETE", "/v0/rooms/:/message-attachment-uploads/:"],
  ["GET", "/v0/rooms/:/run-statuses"],
  ["GET", "/v0/rooms/:/runtime-presentation-runs"],
  ["GET", "/v0/rooms/:/runs/:/runtime-presentation-events"],
  ["POST", "/v0/rooms/:/runs/:/cancel"],
  ["POST", "/v0/rooms/:/runs/:/redeliver-unconfirmed-inputs"],
  ["GET", "/v0/rooms/:/runs/:/activities"],
  ["GET", "/v0/rooms/:/documents"],
  ["GET", "/v0/rooms/:/team-md"],
  ["GET", "/v0/rooms/:/history-shares"],
  ["POST", "/v0/rooms/:/history-shares/create"],
  ["DELETE", "/v0/rooms/:/history-shares/:"],
  ["GET", "/v0/rooms/:/voice-sessions"],
  ["GET", "/v0/rooms/:/active-voice-capture"],
  ["POST", "/v0/decisions/:"],
  ["GET", "/v0/decisions/:/screenshot"],
  ["POST", "/v0/rooms/:/voice-sessions"],
  ["GET", "/v0/voice-sessions/:"],
  ["POST", "/v0/voice-sessions/:/connection-credentials"],
  ["POST", "/v0/voice-sessions/:/dictation-commit"],
  ["POST", "/v0/voice-sessions/:/captures"],
  ["POST", "/v0/voice-captures/:/stop"],
  ["GET", "/v0/voice-captures/:"],
  ["GET", "/v0/voice-captures/:/questions"],
  ["POST", "/v0/voice-captures/:/questions"],
  ["POST", "/v0/voice-captures/:/questions/:/task"],
  ["POST", "/v0/voice-captures/:/transcript-recovery/retry"],
  ["GET", "/v0/voice-sessions/:/events"],
  ["GET", "/v0/voice-sessions/:/events/stream"],
  ["GET", "/v0/voice-sessions/:/transcript-events"],
  ["DELETE", "/v0/voice-sessions/:"],
  ["GET", "/v0/tenants/:/voice-media-policy"],
  ["GET", "/v0/tenants/:/memory"],
  ["GET", "/v0/tenants/:/memory/:"],
  ["POST", "/v0/tenants/:/documents"],
  ["POST", "/v0/tenants/:/documents/uploads"],
  ["GET", "/v0/documents/:"],
  ["PATCH", "/v0/documents/:"],
  ["DELETE", "/v0/documents/:"],
  ["GET", "/v0/documents/:/downloads"],
  ["GET", "/v0/documents/:/versions"],
  ["POST", "/v0/documents/:/versions"],
  ["PATCH", "/v0/documents/:/draft-title"],
  ["GET", "/v0/documents/:/history"],
  ["POST", "/v0/documents/:/history/:/restore"],
  ["GET", "/v0/documents/:/comment-threads"],
  ["POST", "/v0/documents/:/comment-threads"],
  ["PATCH", "/v0/document-comment-threads/:"],
  ["POST", "/v0/document-comment-threads/:/comments"],
  ["GET", "/v0/document-versions/:"],
  ["GET", "/v0/document-versions/:/content"],
  ["POST", "/v0/document-versions/:/preview-sessions"],
  ["GET", "/v0/document-assets/:/content"],
  ["PUT", "/v0/document-comments/:/reactions/:"],
  ["DELETE", "/v0/document-comments/:/reactions/:"],
  ["GET", "/v0/tenants/:/me/document-tree"],
  ["GET", "/v0/tenants/:/me/shared-document-tree"],
  ["GET", "/v0/tenants/:/personal-wiki/documents"],
  ["GET", "/v0/tenants/:/personal-wiki/graph"],
  ["GET", "/v0/tenants/:/personal-wiki/preview"],
  ["POST", "/v0/tenants/:/personal-wiki/refresh"],
  ["GET", "/v0/library/documents"],
  ["PUT", "/v0/me/phone/push-grant"],
  ["DELETE", "/v0/me/phone/push-grant"],
  ["PUT", "/v0/me/phone/push-preferences"],
  ["POST", "/v0/rooms/:/presence"],
  ["GET", "/v0/rooms/:/routines"],
  ["GET", "/v0/external-apps"],
  ["GET", "/v0/external-connections"],
  ["GET", "/v0/external-connections/:/agent-grants"],
  ["PUT", "/v0/external-connections/:/agent-grants/:"],
  ["PUT", "/v0/external-connections/:/auto-reminders"],
  ["POST", "/v0/external-connections/:/disconnects"],
  ["GET", "/v0/tenants/:/local-computers"],
  ["POST", "/v0/tenants/:/agents"],
  ["POST", "/v0/tenants/:/direct-rooms"],
  ["PATCH", "/v0/routines/:"],
  ["GET", "/v0/external-connections/:"],
  ["POST", "/v0/external-connections"],
  ["POST", "/v0/external-connections/:/reauthorizations"],
  ["POST", "/v0/external-connections/:/status-checks"],
  ["PUT", "/v0/external-apps/provider-key"],
  ["GET", "/v0/web-search/backends"],
  ["PUT", "/v0/web-search/backends/:/key"],
  ["DELETE", "/v0/web-search/backends/:/key"],
  ["PUT", "/v0/web-search/default"],
  ["DELETE", "/v0/web-search/default"],
  ["GET", "/v0/rooms/:/background-tasks"],
  ["POST", "/v0/rooms/:/background-tasks/:/cancel"],
  ["GET", "/v0/tasks/:/execution"],
  ["GET", "/v0/tasks/:/conversation"],
  ["GET", "/v0/tasks/:/runtime-presentation-runs"],
  ["GET", "/v0/tenants/:/work-items"],
  ["POST", "/v0/tenants/:/work-items"],
  ["GET", "/v0/work-items/:"],
  ["PATCH", "/v0/work-items/:"],
  ["POST", "/v0/work-items/:/transitions"],
  ["POST", "/v0/work-items/:/archive"],
  ["POST", "/v0/work-items/:/unarchive"],
  ["PUT", "/v0/work-items/:/assignments/:"],
  ["DELETE", "/v0/work-items/:/assignments/:"],
  ["GET", "/v0/work-items/:/comments"],
  ["POST", "/v0/work-items/:/comments"],
  ["PATCH", "/v0/work-items/:/comments/:"],
  ["DELETE", "/v0/work-items/:/comments/:"],
  ["GET", "/v0/work-items/:/timeline"],
  ["GET", "/v0/tenants/:/inbox/needs-you"],
  ["POST", "/v0/tenants/:/inbox/needs-you/snooze"],
  ["POST", "/v0/tenants/:/inbox/needs-you/unsnooze"],
  ["GET", "/v0/tenants"],
  ["GET", "/v0/tenants/:"],
  ["GET", "/v0/tenants/:/room-activity"],
  ["GET", "/v0/tenants/:/sidebar-organization"],
  ["PUT", "/v0/tenants/:/sidebar-organization"],
  ["POST", "/v0/tenants/:/rooms"],
  ["PATCH", "/v0/rooms/:"],
  ["PUT", "/v0/rooms/:/archive"],
  ["PUT", "/v0/rooms/:/pin"],
  ["GET", "/v0/rooms/:/pins"],
  ["PUT", "/v0/rooms/:/messages/:/pin"],
  ["DELETE", "/v0/rooms/:/messages/:/pin"],
  ["PUT", "/v0/rooms/:/messages/:/reactions/:"],
  ["DELETE", "/v0/rooms/:/messages/:/reactions/:"],
  ["POST", "/v0/rooms/:/messages/:/thread"],
  ["POST", "/v0/rooms/:/routines"],
  ["DELETE", "/v0/routines/:"],
  ["POST", "/v0/routines/:/run"],
  ["GET", "/v0/tenants/:/actors"],
  ["GET", "/v0/tenants/:/skill-manifests"],
  ["GET", "/v0/tenants/:/skill-manifests/:/versions/:/content"],
  ["GET", "/v0/tenants/:/me/pocket-notes"],
  ["PUT", "/v0/tenants/:/me/pocket-notes/today"],
  ["DELETE", "/v0/tenants/:/me/pocket-notes/:"],
  ["GET", "/v0/tenants/:/me/proactive-rules"],
  ["PATCH", "/v0/tenants/:/me/proactive-rules/:"],
  ["DELETE", "/v0/tenants/:/me/proactive-rules/:"],
  ["PUT", "/v0/tenants/:/me/proactive-rules/:/pin"],
  ["PUT", "/v0/tenants/:/me/proactive-rules/:/mandate"],
  ["POST", "/v0/tenants/:/me/proactive-rules/:/promotion"],
  ["GET", "/v0/tenants/:/account-profile"],
  ["PATCH", "/v0/tenants/:/account-profile"],
  ["GET", "/v0/tenants/:/personal-profile"],
  ["POST", "/v0/tenants/:/personal-profile/revisions"],
  ["GET", "/v0/tenants/:/personal-insights"],
  ["DELETE", "/v0/tenants/:/personal-insights/:"],
  ["GET", "/v0/tenants/:/personal-wiki"],
  ["GET", "/v0/tenants/:/messages/search"],
  ["GET", "/v0/library/documents/search"],
  ["GET", "/v0/documents/:/mail"],
  ["POST", "/v0/documents/:/mail"],
  ["POST", "/v0/documents/:/mail/decline"],
  ["GET", "/v0/tenants/:/local-computers/:/local-models"],
  ["POST", "/v0/tenants/:/local-computers/:/local-models"],
  ["POST", "/v0/tenants/:/local-computers/:/local-models/:/actions"],
  ["GET", "/v0/tenants/:/local-computers/:/local-speech"],
  ["POST", "/v0/tenants/:/local-computers/:/local-speech"],
  ["POST", "/v0/tenants/:/local-computers/:/local-speech/actions"],
  ["GET", "/v0/tenants/:/local-computers/:/model-source"],
  ["POST", "/v0/tenants/:/local-computers/:/model-source"],
  ["POST", "/v0/tenants/:/local-computers/:/model-source/test"],
  ["POST", "/v0/tenants/:/local-computers/:/model-source/models"],
  ["GET", "/v0/tenants/:/local-computers/:/permissions"],
  ["POST", "/v0/tenants/:/local-computers/:/permissions"],
  ["GET", "/v0/tenants/:/local-computers/:/app-grants"],
  ["DELETE", "/v0/tenants/:/local-computers/:/app-grants/:"],
  ["GET", "/v0/tenants/:/local-computers/:/browser-connection"],
  ["PUT", "/v0/tenants/:/local-computers/:/browser-connection"],
  ["DELETE", "/v0/tenants/:/local-computers/:/browser-connection"],
  ["POST", "/v0/tenants/:/local-computers/:/browser-connection/pairing"],
  ["DELETE", "/v0/tenants/:/local-computers/:/browser-connection/pairing"],
  ["POST", "/v0/tenants/:/local-computers/:/skill-scans"],
  ["GET", "/v0/tenants/:/local-computers/:/system-telemetry"],
  ["GET", "/v0/tenants/:/local-computers/:/system-telemetry/stream"],
  // Top 3 experiences: Pocket Handoff, Bot FM commute briefings, and Live Studio snapshot.
  ["GET", "/v1/voice-companion/briefings/latest"],
  ["POST", "/v1/voice-companion/briefings/generate"],
  ["POST", "/v1/voice-companion/briefings/:/playback"],
  ["GET", "/v1/voice-companion/briefings/:/chapters/:/audio"],
  ["POST", "/v1/voice-companion/audio/transcribe"],
  ["GET", "/v0/tenants/:/voice-companion/briefing-context"],
  ["POST", "/v0/tenants/:/voice-companion/barge-in"],
  ["GET", "/v0/tenants/:/studio/snapshot"],
  ["GET", "/v0/tenants/:/studio/timelapse"],
  ["PUT", "/v0/me/phone/live-activity-grant"],
  ["DELETE", "/v0/me/phone/live-activity-grant"],
  ["POST", "/v0/tenants/:/quick-ask"],
  // Privacy Airlock mobile overview, policy toggle, and pending gate decisions.
  ["GET", "/v0/tenants/:/local-computers/:/privacy-router"],
  ["PATCH", "/v0/tenants/:/local-computers/:/privacy-router/policy"],
  ["POST", "/v0/tenants/:/local-computers/:/privacy-router/decisions/:"],
  // Personal Pinned Live Cards synced between Web, Desktop, and Mobile companion.
  ["GET", "/v0/tenants/:/pinned-widgets"],
  ["POST", "/v0/tenants/:/pinned-widgets"],
  ["PATCH", "/v0/tenants/:/pinned-widgets/:"],
  ["DELETE", "/v0/tenants/:/pinned-widgets/:"],
  // Stateless 3-turn Agent package blind-box trial (export/import remain blocked on mobile).
  ["POST", "/v0/tenants/:/agents/package-preview-chat"],
  // Personal Life Waste Alchemy (#05 light): monthly stubs, single slow flashback, and 14-day undercurrent actions.
  ["GET", "/v0/tenants/:/life-alchemy/overview"],
  ["POST", "/v0/tenants/:/life-alchemy/tickets/generate"],
  ["PATCH", "/v0/tenants/:/life-alchemy/tickets/:"],
  ["POST", "/v0/tenants/:/life-alchemy/flashback/action"],
  ["POST", "/v0/tenants/:/life-alchemy/undercurrents/:/action"],
  // Local Jury 24 GB guard, debate orchestration (sync + SSE stream), and single-card room verdict post.
  ["GET", "/v0/local-arena/guard"],
  ["POST", "/v0/local-arena/debates"],
  ["POST", "/v0/local-arena/debates/stream"],
  ["POST", "/v0/rooms/:/jury-verdicts"],
];

const ALLOWED_V0_ROUTES: readonly AllowedV0Route[] = ALLOWED_V0_ROUTE_SPECS.map(
  ([method, pattern]) => ({
    method,
    segments: pattern.replace(/^\/+|\/+$/gu, "").split("/"),
  }),
);

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function writeError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: OutgoingHttpHeaders = {},
  details?: object,
): void {
  writeJson(
    res,
    status,
    { error: { code, message, ...(details ? { details } : {}) } },
    extraHeaders,
  );
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
}

interface NormalizedUrlResult {
  readonly ok: true;
  readonly pathname: string;
  readonly encodedPath: string;
  readonly search: string;
}

type ParsePathResult =
  | NormalizedUrlResult
  | { readonly ok: false; readonly reason: string };

// Reject percent-encoded traversal/delimiter/control bytes before decoding.
const FORBIDDEN_RAW_PATH_ENCODINGS =
  /(?:%2e|%2f|%5c|%3f|%23|%0[0-9a-f]|%1[0-9a-f]|%7f)/iu;

// Reject ASCII control characters, whitespace, backslash, and query/fragment delimiters.
// eslint-disable-next-line no-control-regex
const FORBIDDEN_RAW_PATH_CHARS = /[\x00-\x20\x7f\\?#]/u;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_DECODED_PATH_CHARS = /[\x00-\x1f\x7f\\?#]/u;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_SEARCH_CHARS = /[\x00-\x20\x7f#]/u;

export function normalizeRequestPath(
  rawUrl: string | undefined,
): ParsePathResult {
  const value = rawUrl ?? "/";
  const qIndex = value.indexOf("?");
  const rawPath = qIndex === -1 ? value : value.slice(0, qIndex);
  const search = qIndex === -1 ? "" : value.slice(qIndex);

  if (
    !rawPath.startsWith("/") ||
    FORBIDDEN_RAW_PATH_CHARS.test(rawPath) ||
    FORBIDDEN_RAW_PATH_ENCODINGS.test(rawPath) ||
    FORBIDDEN_SEARCH_CHARS.test(search)
  ) {
    return { ok: false, reason: "invalid_path" };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { ok: false, reason: "malformed_encoding" };
  }

  if (FORBIDDEN_DECODED_PATH_CHARS.test(decoded)) {
    return { ok: false, reason: "invalid_path" };
  }

  const segments = decoded.split("/");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      return { ok: false, reason: "path_traversal" };
    }
  }

  const collapsed = decoded.replace(/\/{2,}/gu, "/");
  const encodedPath =
    collapsed === "/"
      ? "/"
      : collapsed
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/");

  return { ok: true, pathname: collapsed, encodedPath, search };
}

interface CompiledRouteTimeout extends AllowedV0Route {
  readonly timeoutMs: number;
}

const COMPILED_DEFAULT_ROUTE_TIMEOUTS: readonly CompiledRouteTimeout[] =
  DEFAULT_ROUTE_UPSTREAM_HEADER_TIMEOUTS.map((rule) => ({
    method: rule.method.trim().toUpperCase(),
    segments: rule.pattern.replace(/^\/+|\/+$/gu, "").split("/"),
    timeoutMs: rule.timeoutMs,
  }));

function matchesRouteSegments(
  normalizedMethod: string,
  segments: readonly string[],
  route: AllowedV0Route,
): boolean {
  if (route.method !== normalizedMethod) return false;
  if (route.segments.length !== segments.length) return false;
  for (let i = 0; i < route.segments.length; i += 1) {
    const part = route.segments[i]!;
    if (part === ":") {
      if (!segments[i]) return false;
      continue;
    }
    if (part !== segments[i]) return false;
  }
  return true;
}

/**
 * Resolves the upstream response-header timeout for a proxied request, applying
 * longer per-route limits for synchronous local inference routes (`/jury`
 * debates: 120s; agent package blind-box trial: 35s) unless explicitly disabled
 * or overridden via gateway options.
 */
export function resolveUpstreamHeaderTimeoutMs(
  method: string,
  pathname: string,
  options?: {
    readonly upstreamHeaderTimeoutMs?: number;
    readonly routeUpstreamHeaderTimeouts?: readonly UpstreamHeaderTimeoutRule[];
  },
): number {
  const baseOverride = options?.upstreamHeaderTimeoutMs;
  if (baseOverride === 0) return 0;

  const fallback =
    baseOverride !== undefined &&
    Number.isFinite(baseOverride) &&
    baseOverride > 0
      ? baseOverride
      : DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS;

  const trimmed = pathname.replace(/^\/+|\/+$/gu, "");
  if (!trimmed) return fallback;
  const normalizedMethod = method.trim().toUpperCase();
  const segments = trimmed.split("/");

  const rules: readonly CompiledRouteTimeout[] | undefined =
    options?.routeUpstreamHeaderTimeouts
      ? options.routeUpstreamHeaderTimeouts.map((rule) => ({
          method: rule.method.trim().toUpperCase(),
          segments: rule.pattern.replace(/^\/+|\/+$/gu, "").split("/"),
          timeoutMs: rule.timeoutMs,
        }))
      : baseOverride === undefined
        ? COMPILED_DEFAULT_ROUTE_TIMEOUTS
        : undefined;

  if (rules) {
    for (const rule of rules) {
      if (matchesRouteSegments(normalizedMethod, segments, rule)) {
        if (rule.timeoutMs === 0) return 0;
        if (Number.isFinite(rule.timeoutMs) && rule.timeoutMs > 0) {
          return rule.timeoutMs;
        }
      }
    }
  }
  return fallback;
}

export function isAllowedV0Route(method: string, pathname: string): boolean {
  if (
    (!pathname.startsWith("/v0/") &&
      !pathname.startsWith("/v1/voice-companion/")) ||
    FORBIDDEN_RAW_PATH_ENCODINGS.test(pathname) ||
    FORBIDDEN_DECODED_PATH_CHARS.test(pathname)
  ) {
    return false;
  }
  const normalizedMethod = method.trim().toUpperCase();
  const trimmed = pathname.replace(/^\/+|\/+$/gu, "");
  if (!trimmed) return false;
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("..")
    ) {
      return false;
    }
  }
  return ALLOWED_V0_ROUTES.some((route) =>
    matchesRouteSegments(normalizedMethod, segments, route),
  );
}

export function isForbiddenV0Path(pathname: string, method?: string): boolean {
  if (method !== undefined) {
    return !isAllowedV0Route(method, pathname);
  }
  for (const candidateMethod of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
    if (isAllowedV0Route(candidateMethod, pathname)) {
      return false;
    }
  }
  return true;
}

function parseBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth !== "string") return undefined;
  const match = /^Bearer\s+(\S+)$/iu.exec(auth.trim());
  return match?.[1];
}

export type ReadJsonBodyResult =
  | { readonly ok: true; readonly data: unknown }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly closeConnection?: boolean;
    };

function isDeclaredBodyOversized(
  req: IncomingMessage,
  maxBytes: number,
): boolean {
  const rawContentLength = req.headers["content-length"];
  const lengthHeader = Array.isArray(rawContentLength)
    ? rawContentLength[0]
    : rawContentLength;
  if (lengthHeader === undefined) {
    return false;
  }
  const trimmedLen = lengthHeader.trim();
  if (!/^\d+$/u.test(trimmedLen)) {
    return false;
  }
  const declared = Number(trimmedLen);
  return !Number.isSafeInteger(declared) || declared > maxBytes;
}

export function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<ReadJsonBodyResult> {
  if (isDeclaredBodyOversized(req, maxBytes)) {
    req.pause();
    return Promise.resolve({
      ok: false,
      status: 413,
      code: "INVALID_REQUEST",
      message: "Request body is too large.",
      closeConnection: true,
    });
  }

  if (req.aborted || req.destroyed) {
    return Promise.resolve({
      ok: false,
      status: 400,
      code: "INVALID_REQUEST",
      message: "Request body stream aborted.",
      closeConnection: true,
    });
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: ReadJsonBodyResult): void => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      chunks.length = 0;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      resolve(result);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        finish({
          ok: false,
          status: 413,
          code: "INVALID_REQUEST",
          message: "Request body is too large.",
          closeConnection: true,
        });
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) {
        finish({
          ok: false,
          status: 400,
          code: "INVALID_REQUEST",
          message: "Request body must be a JSON object.",
        });
        return;
      }
      try {
        finish({ ok: true, data: JSON.parse(text) as unknown });
      } catch {
        finish({
          ok: false,
          status: 400,
          code: "INVALID_REQUEST",
          message: "Request body must be valid JSON.",
        });
      }
    };

    const onError = (): void => {
      finish({
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "Failed to read request body.",
        closeConnection: true,
      });
    };

    const onAborted = (): void => {
      finish({
        ok: false,
        status: 400,
        code: "INVALID_REQUEST",
        message: "Request body stream aborted.",
        closeConnection: true,
      });
    };

    const onClose = (): void => {
      if (!settled) {
        finish({
          ok: false,
          status: 400,
          code: "INVALID_REQUEST",
          message: "Request connection closed before body completed.",
          closeConnection: true,
        });
      }
    };

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        req.pause();
        finish({
          ok: false,
          status: 408,
          code: "REQUEST_TIMEOUT",
          message: "Timed out reading request body.",
          closeConnection: true,
        });
      }, timeoutMs);
      timer.unref?.();
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

function parseConnectionHeaderTokens(
  header: string | string[] | undefined,
): ReadonlySet<string> {
  const tokens = new Set<string>();
  if (header === undefined) return tokens;
  const rawList = Array.isArray(header) ? header : [header];
  for (const entry of rawList) {
    for (const part of entry.split(",")) {
      const token = part.trim().toLowerCase();
      if (token) tokens.add(token);
    }
  }
  return tokens;
}

function isStrippedUpstreamHeader(
  lowerName: string,
  connectionTokens: ReadonlySet<string>,
): boolean {
  if (
    STRIPPED_UPSTREAM_HEADERS.has(lowerName) ||
    connectionTokens.has(lowerName)
  ) {
    return true;
  }
  for (const prefix of STRIPPED_UPSTREAM_HEADER_PREFIXES) {
    if (lowerName.startsWith(prefix)) return true;
  }
  return false;
}

export function buildUpstreamHeaders(
  req: IncomingMessage,
  targetHost: string,
  extra: Record<string, string | undefined>,
): OutgoingHttpHeaders {
  const connectionTokens = parseConnectionHeaderTokens(req.headers.connection);
  const headers: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (
      value === undefined ||
      isStrippedUpstreamHeader(lower, connectionTokens)
    ) {
      continue;
    }
    headers[lower] = value;
  }
  headers.host = targetHost;
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) headers[key] = value;
  }
  return headers;
}

function isSsePath(pathname: string): boolean {
  return (
    pathname === "/v0/events" ||
    /^\/v0\/voice-sessions\/[^/]+\/events\/stream$/u.test(pathname) ||
    /^\/v0\/tenants\/[^/]+\/local-computers\/[^/]+\/system-telemetry\/stream$/u.test(
      pathname,
    )
  );
}

export class CompanionGateway {
  readonly #options: CompanionGatewayOptions;
  readonly #hostname: string;
  readonly #getAddresses: () => DiscoveredAddresses;
  readonly #pairRateLimitMax: number;
  readonly #pairRateLimitWindowMs: number;
  readonly #pairRateBuckets = new Map<string, number[]>();
  readonly #connections = new Map<number, ActiveConnection>();
  readonly #sockets = new Set<Duplex>();
  #nextConnectionId = 1;
  #server: http.Server | https.Server | undefined;
  #listenPort: number | undefined;
  #startedAt = 0;
  #livekitUpstreamUrl: string | undefined;
  #cachedAddresses:
    | { readonly at: number; readonly value: DiscoveredAddresses }
    | undefined;

  constructor(options: CompanionGatewayOptions) {
    if (options.tls && !options.tlsMaterial) {
      throw new Error("CompanionGateway requires tlsMaterial when tls is true");
    }
    this.#options = options;
    this.#hostname = options.hostname ?? os.hostname();
    this.#getAddresses = options.getAddresses ?? (() => discoverAddresses());
    this.#pairRateLimitMax =
      options.pairRateLimitMax ?? DEFAULT_PAIR_RATE_LIMIT_MAX;
    this.#pairRateLimitWindowMs =
      options.pairRateLimitWindowMs ?? DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS;
  }

  running(): boolean {
    return this.#server !== undefined;
  }

  port(): number | undefined {
    return this.#listenPort;
  }

  tlsEnabled(): boolean {
    return this.#options.tls;
  }

  tlsFingerprint(): string {
    return this.#options.tlsMaterial?.fingerprint ?? "";
  }

  activeConnectionsCount(): number {
    return this.#connections.size;
  }

  activeConnectionsForDevice(deviceId: string): {
    readonly total: number;
    readonly sse: number;
    readonly ws: number;
  } {
    let total = 0;
    let sse = 0;
    let ws = 0;
    for (const conn of this.#connections.values()) {
      if (conn.deviceId !== deviceId) continue;
      total += 1;
      if (conn.kind === "sse") sse += 1;
      if (conn.kind === "ws") ws += 1;
    }
    return { total, sse, ws };
  }

  revokeDeviceConnections(deviceId: string): void {
    const victims: ActiveConnection[] = [];
    for (const conn of this.#connections.values()) {
      if (conn.deviceId === deviceId) victims.push(conn);
    }
    for (const conn of victims) {
      this.#connections.delete(conn.id);
      try {
        conn.destroy();
      } catch {
        // Ignore teardown errors on already closed sockets.
      }
    }
    if (victims.length > 0) {
      this.#options.onConnectionsChanged?.();
    }
  }

  async start(): Promise<number> {
    if (this.#server && this.#listenPort !== undefined) {
      return this.#listenPort;
    }

    const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
      void this.#handleHttpRequest(req, res).catch((error: unknown) => {
        this.#options.log?.warn("companion.request_error", {
          error: String(error),
        });
        writeError(res, 500, "INTERNAL_ERROR", "Internal gateway error.");
      });
    };

    const server = this.#options.tls
      ? https.createServer(
          {
            cert: this.#options.tlsMaterial!.certPem,
            key: this.#options.tlsMaterial!.keyPem,
            minVersion: "TLSv1.3",
          },
          onRequest,
        )
      : http.createServer(onRequest);

    server.headersTimeout =
      this.#options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
    server.requestTimeout =
      this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    server.keepAliveTimeout =
      this.#options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
    server.maxHeadersCount = 100;
    server.maxConnections =
      this.#options.maxConnections ?? DEFAULT_MAX_HTTP_CONNECTIONS;

    server.on("checkContinue", (req, res) => {
      const guard = this.#checkRequestGuards(req);
      if (!guard.ok) {
        writeError(res, guard.status, guard.code, guard.message, {
          connection: "close",
        });
        return;
      }
      const parsedPath = normalizeRequestPath(req.url);
      if (!parsedPath.ok) {
        writeError(res, 400, "INVALID_REQUEST", "Invalid request path.", {
          connection: "close",
        });
        return;
      }
      if (
        parsedPath.pathname === "/companion/v1/pair" &&
        (req.method ?? "GET").toUpperCase() === "POST" &&
        isDeclaredBodyOversized(req, MAX_JSON_BODY_BYTES)
      ) {
        // Reject oversized pairing payloads cleanly without emitting 100 Continue
        // so clients do not race uploading body bytes into a closing socket.
        onRequest(req, res);
        return;
      }
      res.writeContinue();
      onRequest(req, res);
    });

    server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });

    server.on("upgrade", (req, socket, head) => {
      this.#handleUpgrade(req, socket, head);
    });

    const bindHost = this.#options.bindHost ?? "0.0.0.0";
    const boundPort = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#options.port, bindHost, () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo | null;
        if (!addr) {
          reject(new Error("Gateway bound without address"));
          return;
        }
        resolve(addr.port);
      });
    });

    this.#server = server;
    this.#listenPort = boundPort;
    this.#startedAt = Date.now();
    this.#options.log?.info("companion.gateway_started", {
      bind_host: bindHost,
      port: boundPort,
      tls: this.#options.tls,
    });
    return boundPort;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    this.#listenPort = undefined;
    this.#pairRateBuckets.clear();

    const hadConnections = this.#connections.size > 0;
    for (const conn of [...this.#connections.values()]) {
      this.#connections.delete(conn.id);
      try {
        conn.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
    if (hadConnections) {
      this.#options.onConnectionsChanged?.();
    }

    if (!server) return;
    const stopTimeoutMs =
      this.#options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (timedOut: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (timedOut) {
          this.#options.log?.warn("companion.gateway_stop_timeout", {
            timeout_ms: stopTimeoutMs,
          });
        }
        resolve();
      };
      if (stopTimeoutMs > 0 && Number.isFinite(stopTimeoutMs)) {
        timer = setTimeout(() => finish(true), stopTimeoutMs);
        timer.unref?.();
      }
      try {
        server.close(() => finish(false));
      } catch {
        finish(false);
      }
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      for (const socket of this.#sockets) {
        if (!socket.destroyed) socket.destroy();
      }
      this.#sockets.clear();
    });
    this.#options.log?.info("companion.gateway_stopped", {});
  }

  #totalActiveConnections(): {
    readonly total: number;
    readonly sse: number;
    readonly ws: number;
  } {
    let total = 0;
    let sse = 0;
    let ws = 0;
    for (const conn of this.#connections.values()) {
      total += 1;
      if (conn.kind === "sse") sse += 1;
      if (conn.kind === "ws") ws += 1;
    }
    return { total, sse, ws };
  }

  #authenticateCompanion(
    req: IncomingMessage,
    res: ServerResponse,
  ): ReturnType<PairingManager["authenticateToken"]> {
    const token = parseBearerToken(req);
    const device = token
      ? this.#options.pairing.authenticateToken(token)
      : undefined;
    if (!device) {
      writeError(
        res,
        401,
        "UNAUTHORIZED",
        "Valid companion bearer token required.",
      );
      return undefined;
    }
    this.#options.pairing.touchDevice(device.device_id);
    return device;
  }

  async #handleWorkspaceRequest(
    pathname: string,
    search: string,
    method: string,
    res: ServerResponse,
  ): Promise<void> {
    if (method !== "GET") {
      writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
      return;
    }
    const roots = await discoverWorkspaceRoots({
      ...(this.#options.getWorkspaceRoots
        ? { getConfiguredRoots: this.#options.getWorkspaceRoots }
        : {}),
      ...(this.#options.getHerdrCoreBridge
        ? { getHerdrCoreBridge: this.#options.getHerdrCoreBridge }
        : {}),
    });

    if (pathname === "/companion/v1/workspaces") {
      const items = await Promise.all(
        roots.map((ws) => summarizeWorkspace(ws)),
      );
      writeJson(res, 200, { workspaces: items });
      return;
    }

    const match =
      /^\/companion\/v1\/workspaces\/([^/]+)\/(tree|file|git)$/u.exec(pathname);
    if (!match) {
      writeError(res, 404, "NOT_FOUND", "Workspace endpoint not found.");
      return;
    }
    const workspaceId = match[1]!;
    const subAction = match[2]!;
    const target = roots.find((ws) => ws.id === workspaceId);
    if (!target) {
      writeError(res, 404, "NOT_FOUND", "Workspace not found.");
      return;
    }

    const query = new URLSearchParams(search);
    if (subAction === "tree") {
      const result = await listWorkspaceTree(
        target,
        query.get("path"),
        query.get("q"),
      );
      if (!result.ok) {
        writeError(res, result.status, result.code, result.message);
        return;
      }
      writeJson(res, 200, result.data);
      return;
    }

    if (subAction === "file") {
      const rawMax = query.get("max_bytes");
      const maxBytes =
        rawMax !== null && rawMax !== ""
          ? Number.parseInt(rawMax, 10)
          : undefined;
      const result = await readWorkspaceFile(
        target,
        query.get("path"),
        maxBytes,
      );
      if (!result.ok) {
        writeError(res, result.status, result.code, result.message);
        return;
      }
      writeJson(res, 200, result.data);
      return;
    }

    const stagedParam = (query.get("staged") ?? "").trim().toLowerCase();
    const staged = stagedParam === "true" || stagedParam === "1";
    const result = await inspectWorkspaceGit(target, {
      diffPath: query.get("path"),
      staged,
    });
    if (!result.ok) {
      writeError(res, result.status, result.code, result.message);
      return;
    }
    writeJson(res, 200, result.data);
  }

  #addresses(): DiscoveredAddresses {
    const now = Date.now();
    if (
      !this.#cachedAddresses ||
      now - this.#cachedAddresses.at > ADDRESS_CACHE_TTL_MS
    ) {
      this.#cachedAddresses = { at: now, value: this.#getAddresses() };
    }
    return this.#cachedAddresses.value;
  }

  #checkRequestGuards(req: IncomingMessage):
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly status: number;
        readonly code: string;
        readonly message: string;
      } {
    // Reject browser-originated and cross-site requests (CSRF defense).
    if (req.headers.origin !== undefined) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_ORIGIN",
        message: "Browser Origin headers are not permitted.",
      };
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (
      typeof fetchSite === "string" &&
      fetchSite.trim().toLowerCase() === "cross-site"
    ) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_ORIGIN",
        message: "Cross-site requests are not permitted.",
      };
    }

    // Validate Host header against local interfaces, Tailscale, and customHost
    // (DNS rebinding defense).
    const addresses = this.#addresses();
    const localIps = new Set<string>(addresses.allIps);
    const tailscaleDnsNames = this.#options.getTailscaleDnsNames?.();
    if (
      !isAllowedHostHeader(req.headers.host, {
        localIps,
        hostname: this.#hostname,
        ...(this.#options.customHost
          ? { customHost: this.#options.customHost }
          : {}),
        ...(tailscaleDnsNames && tailscaleDnsNames.length > 0
          ? { tailscaleDnsNames }
          : {}),
      })
    ) {
      return {
        ok: false,
        status: 403,
        code: "INVALID_HOST",
        message: "Host header is not permitted.",
      };
    }

    return { ok: true };
  }

  pairRateBucketCount(): number {
    return this.#pairRateBuckets.size;
  }

  #checkPairRateLimit(ip: string): number {
    const now = Date.now();
    const cutoff = now - this.#pairRateLimitWindowMs;
    for (const [key, timestamps] of this.#pairRateBuckets) {
      if (key === ip) continue;
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.#pairRateBuckets.delete(key);
      } else if (active.length !== timestamps.length) {
        this.#pairRateBuckets.set(key, active);
      }
    }
    const bucket = (this.#pairRateBuckets.get(ip) ?? []).filter(
      (ts) => ts > cutoff,
    );
    if (bucket.length >= this.#pairRateLimitMax) {
      this.#pairRateBuckets.set(ip, bucket);
      const oldest = bucket[0] ?? now;
      return Math.max(
        1,
        Math.ceil((oldest + this.#pairRateLimitWindowMs - now) / 1000),
      );
    }
    bucket.push(now);
    this.#pairRateBuckets.set(ip, bucket);
    return 0;
  }

  #trackConnection(conn: Omit<ActiveConnection, "id">): number {
    const id = this.#nextConnectionId;
    this.#nextConnectionId += 1;
    this.#connections.set(id, { id, ...conn });
    this.#options.onConnectionsChanged?.();
    return id;
  }

  #untrackConnection(id: number): void {
    if (this.#connections.delete(id)) {
      this.#options.onConnectionsChanged?.();
    }
  }

  async #handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const guard = this.#checkRequestGuards(req);
    if (!guard.ok) {
      writeError(res, guard.status, guard.code, guard.message);
      return;
    }

    const parsedPath = normalizeRequestPath(req.url);
    if (!parsedPath.ok) {
      writeError(res, 400, "INVALID_REQUEST", "Invalid request path.");
      return;
    }

    const { pathname, encodedPath, search } = parsedPath;
    const method = (req.method ?? "GET").toUpperCase();

    // Companion control plane endpoints.
    if (pathname === "/companion/v1/info") {
      if (method !== "GET") {
        writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        return;
      }
      const addrs = this.#addresses();
      writeJson(res, 200, {
        protocol_version: 1,
        host_id: this.#options.hostId,
        host_name: this.#options.getHostName(),
        desktop_version: this.#options.desktopVersion,
        pairing_open: this.#options.pairing.isPairingOpen(),
        tls: this.#options.tls,
        tls_fingerprint: this.tlsFingerprint(),
        addresses: {
          lan: addrs.lan,
          tailscale: addrs.tailscale,
        },
      });
      return;
    }

    if (pathname === "/companion/v1/pair") {
      if (method !== "POST") {
        writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        return;
      }
      const clientIp = req.socket.remoteAddress ?? "unknown";
      const retryAfter = this.#checkPairRateLimit(clientIp);
      if (retryAfter > 0) {
        writeError(
          res,
          429,
          "RATE_LIMITED",
          "Too many pairing requests from this address; try again later.",
          { "retry-after": String(retryAfter) },
        );
        return;
      }
      const bodyResult = await readJsonBody(
        req,
        MAX_JSON_BODY_BYTES,
        this.#options.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS,
      );
      if (!bodyResult.ok) {
        if (bodyResult.closeConnection) {
          const socket = req.socket;
          if (!res.destroyed && !res.writableEnded) {
            res.once("finish", () => {
              if (!socket || socket.destroyed) return;
              // Allow Node's Connection: close shutdown (TLS close_notify +
              // TCP FIN) to flush cleanly instead of synchronously destroying
              // the socket on res.finish, which can race in-flight response
              // bytes and emit TCP RST before the peer reads 413/408.
              if (!socket.writableEnded) {
                socket.end();
              }
              const forceCloseTimer = setTimeout(() => {
                if (!socket.destroyed) socket.destroy();
              }, 250);
              forceCloseTimer.unref?.();
              socket.once("close", () => clearTimeout(forceCloseTimer));
            });
            writeError(
              res,
              bodyResult.status,
              bodyResult.code,
              bodyResult.message,
              { connection: "close" },
            );
          } else if (socket && !socket.destroyed) {
            socket.destroy();
          }
        } else {
          writeError(
            res,
            bodyResult.status,
            bodyResult.code,
            bodyResult.message,
          );
        }
        return;
      }
      const outcome = await this.#options.pairing.pair(bodyResult.data);
      if (!outcome.ok) {
        writeError(
          res,
          outcome.status,
          outcome.code,
          outcome.message,
          {},
          outcome.details,
        );
        return;
      }
      writeJson(res, 200, outcome.payload);
      return;
    }

    if (
      pathname === "/companion/v1/status" ||
      pathname === "/companion/v1/token/rotate" ||
      pathname === "/companion/v1/unpair"
    ) {
      const token = parseBearerToken(req);
      const device = token
        ? this.#options.pairing.authenticateToken(token)
        : undefined;
      if (!device) {
        writeError(
          res,
          401,
          "UNAUTHORIZED",
          "Valid companion bearer token required.",
        );
        return;
      }
      this.#options.pairing.touchDevice(device.device_id);

      if (pathname === "/companion/v1/status") {
        if (method !== "GET") {
          writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
          return;
        }
        const snap = this.#options.getStatusSnapshot();
        writeJson(res, 200, {
          host_id: this.#options.hostId,
          host_name: this.#options.getHostName(),
          desktop_version: this.#options.desktopVersion,
          computer_id: snap.computer_id,
          daemon_connection: snap.daemon_connection,
          runtime_state: snap.runtime_state,
          active_operations: snap.active_operations,
          prevent_sleep: snap.prevent_sleep,
          local_server_phase: snap.local_server_phase,
          local_models_degraded: snap.local_models_degraded,
          server_url_mode: snap.server_url_mode,
          device_id: device.device_id,
          paired_devices_count: this.#options.pairing.deviceCount(),
        });
        return;
      }

      if (pathname === "/companion/v1/token/rotate") {
        if (method !== "POST") {
          writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
          return;
        }
        const rotated = this.#options.pairing.rotateToken(device.device_id);
        if (!rotated) {
          writeError(res, 401, "UNAUTHORIZED", "Device is no longer paired.");
          return;
        }
        writeJson(res, 200, rotated);
        return;
      }

      if (method !== "POST") {
        writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        return;
      }
      this.#options.pairing.revokeDevice(device.device_id);
      this.revokeDeviceConnections(device.device_id);
      writeJson(res, 200, { unpaired: true });
      return;
    }

    if (pathname === "/companion/v1/health") {
      const device = this.#authenticateCompanion(req, res);
      if (!device) return;
      if (method !== "GET") {
        writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        return;
      }
      const now = Date.now();
      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const load = os.loadavg();
      const bridge = this.#options.getHerdrCoreBridge?.();
      const roots = await discoverWorkspaceRoots({
        ...(this.#options.getWorkspaceRoots
          ? { getConfiguredRoots: this.#options.getWorkspaceRoots }
          : {}),
        ...(this.#options.getHerdrCoreBridge
          ? { getHerdrCoreBridge: this.#options.getHerdrCoreBridge }
          : {}),
      });
      writeJson(res, 200, {
        ok: true,
        host_id: this.#options.hostId,
        host_name: this.#options.getHostName(),
        desktop_version: this.#options.desktopVersion,
        device_id: device.device_id,
        server_time_ms: now,
        uptime_sec:
          this.#startedAt > 0
            ? Math.max(0, Math.floor((now - this.#startedAt) / 1000))
            : 0,
        active_connections: this.#totalActiveConnections(),
        herdr_core_available: Boolean(bridge && bridge.running()),
        workspaces_available: roots.length,
        host_telemetry: {
          platform: os.platform(),
          arch: os.arch(),
          hostname: this.#hostname,
          cpu_count: os.cpus().length,
          load_avg_1m: Number((load[0] ?? 0).toFixed(2)),
          load_avg_5m: Number((load[1] ?? 0).toFixed(2)),
          load_avg_15m: Number((load[2] ?? 0).toFixed(2)),
          memory_total_bytes: totalMem,
          memory_free_bytes: freeMem,
          memory_used_bytes: Math.max(0, totalMem - freeMem),
          uptime_sec: Math.floor(os.uptime()),
        },
      });
      return;
    }

    if (pathname === "/companion/v1/devices") {
      const device = this.#authenticateCompanion(req, res);
      if (!device) return;
      if (method !== "GET") {
        writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        return;
      }
      const devices = this.#options.pairing.listDevices().map((rec) => {
        const live = this.activeConnectionsForDevice(rec.device_id);
        return {
          device_id: rec.device_id,
          device_name: rec.device_name,
          platform: rec.platform,
          ...(rec.app_version ? { app_version: rec.app_version } : {}),
          created_at: rec.created_at,
          last_seen_at: rec.last_seen_at,
          session_mode: rec.session_mode,
          is_current: rec.device_id === device.device_id,
          active_connections: live.total,
          active_sse: live.sse,
          active_ws: live.ws,
        };
      });
      writeJson(res, 200, {
        current_device_id: device.device_id,
        devices,
      });
      return;
    }

    const revokeMatch = /^\/companion\/v1\/devices\/([^/]+)\/revoke$/u.exec(
      pathname,
    );
    if (revokeMatch) {
      const device = this.#authenticateCompanion(req, res);
      if (!device) return;
      if (method !== "POST") {
        writeError(res, 405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        return;
      }
      const targetDeviceId = revokeMatch[1]!.trim();
      if (!targetDeviceId || targetDeviceId.length > 128) {
        writeError(res, 400, "INVALID_REQUEST", "Invalid device identifier.");
        return;
      }
      const revoked = this.#options.pairing.revokeDevice(targetDeviceId);
      if (!revoked) {
        writeError(res, 404, "NOT_FOUND", "Paired device not found.");
        return;
      }
      this.revokeDeviceConnections(targetDeviceId);
      writeJson(res, 200, { revoked: true, device_id: targetDeviceId });
      return;
    }

    if (
      pathname === "/companion/v1/workspaces" ||
      pathname.startsWith("/companion/v1/workspaces/")
    ) {
      const device = this.#authenticateCompanion(req, res);
      if (!device) return;
      await this.#handleWorkspaceRequest(pathname, search, method, res);
      return;
    }

    // Local direct herdr-core bridge for authenticated LAN Companion clients.
    if (
      pathname === "/companion/v1/herdr-core" ||
      pathname.startsWith("/companion/v1/herdr-core/")
    ) {
      const token = parseBearerToken(req);
      const device = token
        ? this.#options.pairing.authenticateToken(token)
        : undefined;
      if (!device) {
        writeError(
          res,
          401,
          "UNAUTHORIZED",
          "Valid companion bearer token required.",
        );
        return;
      }
      this.#options.pairing.touchDevice(device.device_id);
      const bridge = this.#options.getHerdrCoreBridge?.();
      if (!bridge || !bridge.running()) {
        writeError(
          res,
          503,
          "HERDR_CORE_UNAVAILABLE",
          "Local herdr-core bridge is not available.",
        );
        return;
      }
      const subPath = pathname.slice("/companion/v1/herdr-core".length) || "/";
      await bridge.handleDelegatedHttpRequest(req, res, subPath, search);
      return;
    }

    // Loopback LiveKit HTTP signaling proxy (e.g., /rtc/validate) over TLS-pinned Companion.
    if (
      pathname === "/companion/v1/livekit-rtc" ||
      pathname.startsWith("/companion/v1/livekit-rtc/")
    ) {
      this.#handleLiveKitHttpProxy(req, res, pathname, search);
      return;
    }

    // TeamHub reverse proxy: only strictly allowlisted /v0/* and /v1/voice-companion/* mobile routes are exposed.
    const isV0Path = pathname === "/v0" || pathname.startsWith("/v0/");
    const isAllowedVoiceCompanionV1Path =
      pathname.startsWith("/v1/voice-companion/") &&
      isAllowedV0Route(method, pathname);
    if (isV0Path || isAllowedVoiceCompanionV1Path) {
      if (isV0Path && !isAllowedV0Route(method, pathname)) {
        writeError(
          res,
          403,
          "FORBIDDEN_PATH",
          "This endpoint is not accessible via the mobile companion gateway.",
        );
        return;
      }

      const token = parseBearerToken(req);
      const device = token
        ? this.#options.pairing.authenticateToken(token)
        : undefined;
      if (!device) {
        writeError(
          res,
          401,
          "UNAUTHORIZED",
          "Valid companion bearer token required.",
        );
        return;
      }
      this.#options.pairing.touchDevice(device.device_id);

      const session = this.#options.pairing.getDeviceSession(device.device_id);
      if (!session) {
        writeError(
          res,
          401,
          "SESSION_UNAVAILABLE",
          "No active TeamHub session for this device.",
        );
        return;
      }

      const teamhubBase = this.#options.getTeamHubBaseUrl();
      if (!teamhubBase) {
        writeError(
          res,
          503,
          "UPSTREAM_UNAVAILABLE",
          "TeamHub server is not available.",
        );
        return;
      }

      this.#proxyTeamHubRequest(
        req,
        res,
        device,
        session.session_cookie,
        teamhubBase,
        pathname,
        encodedPath,
        search,
      );
      return;
    }

    // All other paths (/, /install/*, /v1/*, /api/agent/*, /internal/*, etc.)
    // are intentionally never exposed.
    writeError(res, 404, "NOT_FOUND", "Not found.");
  }

  #canAcceptSse(deviceId: string): boolean {
    const maxPerDevice =
      this.#options.maxSsePerDevice ?? DEFAULT_MAX_SSE_PER_DEVICE;
    const maxTotal = this.#options.maxSseTotal ?? DEFAULT_MAX_SSE_TOTAL;
    if (this.activeConnectionsForDevice(deviceId).sse >= maxPerDevice) {
      return false;
    }
    if (this.#totalActiveConnections().sse >= maxTotal) {
      return false;
    }
    return true;
  }

  #proxyTeamHubRequest(
    req: IncomingMessage,
    res: ServerResponse,
    device: {
      readonly device_id: string;
      readonly device_name: string;
      readonly platform: string;
    },
    sessionCookie: string,
    teamhubBase: string,
    pathname: string,
    encodedPath: string,
    search: string,
  ): void {
    const deviceId = device.device_id;
    const target = new URL(teamhubBase);
    const requester =
      target.protocol === "https:" ? https.request : http.request;
    const isSessionRefresh =
      (req.method ?? "GET").toUpperCase() === "POST" &&
      pathname === "/v0/session";
    const initialSse = isSsePath(pathname);

    if (initialSse && !this.#canAcceptSse(deviceId)) {
      writeError(
        res,
        429,
        "RATE_LIMITED",
        "Too many concurrent event streams for this companion gateway.",
        { "retry-after": "2" },
      );
      return;
    }

    const extraHeaders: Record<string, string | undefined> = {
      cookie: `teamhub_session=${sessionCookie}`,
    };
    if (pathname.startsWith("/v0/me/phone/")) {
      extraHeaders["x-linger-companion-device-id"] = device.device_id;
      extraHeaders["x-linger-companion-device-name"] = device.device_name;
      extraHeaders["x-linger-companion-platform"] = device.platform;
    }
    const upstreamHeaders = buildUpstreamHeaders(
      req,
      target.host,
      extraHeaders,
    );

    let upstreamRes: IncomingMessage | undefined;
    let cleanedUp = false;
    let headerTimer: NodeJS.Timeout | undefined;

    const upstreamReq = requester({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: `${encodedPath}${search}`,
      headers: upstreamHeaders,
    });

    const connId = this.#trackConnection({
      deviceId,
      kind: initialSse ? "sse" : "http",
      destroy: () => {
        if (headerTimer) {
          clearTimeout(headerTimer);
          headerTimer = undefined;
        }
        upstreamReq.destroy();
        upstreamRes?.destroy();
        if (!res.destroyed) res.destroy();
      },
    });

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = undefined;
      }
      this.#untrackConnection(connId);
    };

    const headerTimeoutMs = resolveUpstreamHeaderTimeoutMs(
      req.method ?? "GET",
      pathname,
      this.#options,
    );
    if (headerTimeoutMs > 0 && Number.isFinite(headerTimeoutMs)) {
      headerTimer = setTimeout(() => {
        if (cleanedUp || res.headersSent) return;
        cleanup();
        upstreamReq.destroy();
        upstreamRes?.destroy();
        writeError(
          res,
          504,
          "UPSTREAM_TIMEOUT",
          "Upstream TeamHub response timed out.",
        );
      }, headerTimeoutMs);
      headerTimer.unref?.();
    }

    upstreamReq.on("response", (reply) => {
      if (headerTimer) {
        clearTimeout(headerTimer);
        headerTimer = undefined;
      }
      if (cleanedUp || res.destroyed) {
        reply.destroy();
        return;
      }
      upstreamRes = reply;
      const contentType = String(reply.headers["content-type"] ?? "");
      const isSse =
        initialSse || contentType.toLowerCase().includes("text/event-stream");
      if (isSse) {
        const tracked = this.#connections.get(connId);
        if (tracked && tracked.kind !== "sse") {
          if (!this.#canAcceptSse(deviceId)) {
            reply.destroy();
            cleanup();
            writeError(
              res,
              429,
              "RATE_LIMITED",
              "Too many concurrent event streams for this companion gateway.",
              { "retry-after": "2" },
            );
            return;
          }
          tracked.kind = "sse";
          this.#options.onConnectionsChanged?.();
        }
      }

      if (
        isSessionRefresh &&
        reply.statusCode !== undefined &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300
      ) {
        const refreshed = extractSessionFromSetCookie(
          reply.headers["set-cookie"],
        );
        if (refreshed) {
          this.#options.pairing.updateDeviceSession(deviceId, refreshed);
        }
      }

      // Copy response headers, always stripping Set-Cookie so mobile never
      // receives raw TeamHub session cookies.
      const outHeaders: OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(reply.headers)) {
        const lower = key.toLowerCase();
        if (lower === "set-cookie" || value === undefined) continue;
        outHeaders[lower] = value;
      }

      if (isSse) {
        outHeaders["x-accel-buffering"] = "no";
        if (!outHeaders["cache-control"]) {
          outHeaders["cache-control"] = "no-cache, no-transform";
        }
        req.socket.setNoDelay(true);
      }

      const isVoiceCreds =
        (req.method ?? "GET").toUpperCase() === "POST" &&
        /^\/v0\/voice-sessions\/[^/]+\/connection-credentials$/u.test(
          pathname,
        ) &&
        reply.statusCode !== undefined &&
        reply.statusCode >= 200 &&
        reply.statusCode < 300 &&
        contentType.toLowerCase().includes("application/json");

      if (isVoiceCreds) {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxBytes = 64 * 1024;
        let overflowed = false;
        reply.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total <= maxBytes) {
            chunks.push(chunk);
          } else {
            overflowed = true;
          }
        });
        reply.on("end", () => {
          cleanup();
          if (res.destroyed || res.headersSent) return;
          if (overflowed) {
            writeError(
              res,
              502,
              "UPSTREAM_ERROR",
              "Voice credential response exceeded size limit.",
            );
            return;
          }
          const raw = Buffer.concat(chunks);
          const rewritten = this.#maybeRewriteLoopbackLiveKitCredentials(
            raw,
            req.headers.host,
          );
          delete outHeaders["transfer-encoding"];
          outHeaders["content-length"] = Buffer.byteLength(rewritten);
          res.writeHead(
            reply.statusCode ?? 200,
            reply.statusMessage,
            outHeaders,
          );
          res.end(rewritten);
        });
        reply.on("error", () => {
          cleanup();
          if (!res.destroyed) res.destroy();
        });
        return;
      }

      res.writeHead(reply.statusCode ?? 502, reply.statusMessage, outHeaders);
      if (isSse) {
        res.flushHeaders();
      }
      reply.pipe(res);
      reply.on("end", cleanup);
      reply.on("close", cleanup);
      reply.on("error", () => {
        cleanup();
        if (!res.destroyed) res.destroy();
      });
    });

    upstreamReq.on("error", (error) => {
      if (cleanedUp) return;
      cleanup();
      if (!res.headersSent) {
        writeError(
          res,
          502,
          "UPSTREAM_ERROR",
          "Upstream TeamHub request failed.",
        );
      } else if (!res.destroyed) {
        res.destroy();
      }
      this.#options.log?.warn("companion.proxy_error", {
        path: pathname,
        error: String(error),
      });
    });

    res.on("close", () => {
      cleanup();
      if (!res.writableEnded) {
        upstreamReq.destroy();
        upstreamRes?.destroy();
      }
    });

    req.on("aborted", () => {
      cleanup();
      upstreamReq.destroy();
      upstreamRes?.destroy();
    });

    req.pipe(upstreamReq);
  }

  #handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      this.#handleUpgradeInner(req, socket, head);
    } catch (error) {
      rejectUpgrade(socket, 400, "Bad Request");
      this.#options.log?.warn("companion.ws_upgrade_error", {
        path: req.url ?? "",
        error: String(error),
      });
    }
  }

  #handleUpgradeInner(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const guard = this.#checkRequestGuards(req);
    if (!guard.ok) {
      rejectUpgrade(socket, guard.status, "Forbidden");
      return;
    }

    const parsedPath = normalizeRequestPath(req.url);
    if (!parsedPath.ok) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    const { pathname, encodedPath, search } = parsedPath;
    if (pathname === "/companion/v1/herdr-core/attach") {
      const token = parseBearerToken(req);
      const device = token
        ? this.#options.pairing.authenticateToken(token)
        : undefined;
      if (!device) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      this.#options.pairing.touchDevice(device.device_id);
      const bridge = this.#options.getHerdrCoreBridge?.();
      if (!bridge || !bridge.running()) {
        rejectUpgrade(socket, 503, "Service Unavailable");
        return;
      }
      if (socket.destroyed) {
        return;
      }
      const connId = this.#trackConnection({
        deviceId: device.device_id,
        kind: "ws",
        destroy: () => {
          if (!socket.destroyed) socket.destroy();
        },
      });
      const untrack = (): void => this.#untrackConnection(connId);
      socket.once("close", untrack);
      socket.once("error", untrack);
      bridge.handleDelegatedUpgrade(req, socket, head, "/attach", search);
      return;
    }

    if (
      pathname === "/companion/v1/livekit-rtc" ||
      pathname.startsWith("/companion/v1/livekit-rtc/")
    ) {
      this.#handleLiveKitUpgrade(req, socket, head, pathname, search);
      return;
    }

    if (
      pathname !== "/document-collaboration" &&
      !pathname.startsWith("/document-collaboration/")
    ) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    const token = parseBearerToken(req);
    const device = token
      ? this.#options.pairing.authenticateToken(token)
      : undefined;
    if (!device) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    this.#options.pairing.touchDevice(device.device_id);

    const docRuntimeBase = this.#options.getDocumentRuntimeUrl();
    if (!docRuntimeBase) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }

    const target = new URL(docRuntimeBase);
    const isHttps = target.protocol === "https:" || target.protocol === "wss:";
    const requester = isHttps ? https.request : http.request;

    const upstreamHeaders = buildUpstreamHeaders(req, target.host, {
      connection: "Upgrade",
      upgrade: "websocket",
    });

    if (socket.destroyed) {
      return;
    }

    const upstreamReq = requester({
      protocol: isHttps ? "https:" : "http:",
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: req.method ?? "GET",
      path: `${encodedPath}${search}`,
      headers: upstreamHeaders,
      agent: false,
    });

    let upstreamSocketRef: Duplex | undefined;
    let handshakeTimer: NodeJS.Timeout | undefined;
    let upgraded = false;
    let cleanedUp = false;

    const clearHandshakeTimer = (): void => {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
    };

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearHandshakeTimer();
      socket.off("end", onPreUpgradeEnd);
      this.#untrackConnection(connId);
    };

    const teardown = (): void => {
      cleanup();
      if (!upstreamReq.destroyed) upstreamReq.destroy();
      if (upstreamSocketRef && !upstreamSocketRef.destroyed) {
        upstreamSocketRef.destroy();
      }
      if (!socket.destroyed) socket.destroy();
    };

    const onPreUpgradeEnd = (): void => teardown();

    const connId = this.#trackConnection({
      deviceId: device.device_id,
      kind: "ws",
      destroy: teardown,
    });

    // Attach client disconnect cleanup immediately after creating upstreamReq
    // so disconnecting (FIN or RST) before the upstream 101 response tears down
    // upstreamReq and removes connId from #connections without leaking.
    // HTTP server sockets use allowHalfOpen=true, so a clean client FIN emits
    // "end" before "close" until the server half is destroyed.
    socket.once("close", teardown);
    socket.once("end", onPreUpgradeEnd);
    socket.once("error", teardown);

    const handshakeTimeoutMs =
      this.#options.wsHandshakeTimeoutMs ??
      this.#options.upstreamHeaderTimeoutMs ??
      DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
    if (handshakeTimeoutMs > 0 && Number.isFinite(handshakeTimeoutMs)) {
      handshakeTimer = setTimeout(() => {
        if (cleanedUp || upgraded) return;
        cleanup();
        if (!upstreamReq.destroyed) upstreamReq.destroy();
        if (upstreamSocketRef && !upstreamSocketRef.destroyed) {
          upstreamSocketRef.destroy();
        }
        rejectUpgrade(socket, 504, "Gateway Timeout");
      }, handshakeTimeoutMs);
      handshakeTimer.unref?.();
    }

    upstreamReq.on("upgrade", (reply, upstreamSocket, upstreamHead) => {
      clearHandshakeTimer();
      socket.off("end", onPreUpgradeEnd);
      if (cleanedUp || socket.destroyed) {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        teardown();
        return;
      }
      upgraded = true;
      upstreamSocketRef = upstreamSocket;
      const lines = [
        `HTTP/1.1 101 ${reply.statusMessage || "Switching Protocols"}`,
      ];
      for (let i = 0; i < reply.rawHeaders.length; i += 2) {
        const name = reply.rawHeaders[i]!;
        const value = reply.rawHeaders[i + 1]!;
        if (name.toLowerCase() === "set-cookie") continue;
        lines.push(`${name}: ${value}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);

      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);

      upstreamSocket.once("close", teardown);
      upstreamSocket.once("error", teardown);
    });

    upstreamReq.on("response", (reply) => {
      clearHandshakeTimer();
      reply.resume();
      if (cleanedUp) return;
      cleanup();
      rejectUpgrade(
        socket,
        reply.statusCode ?? 502,
        reply.statusMessage ?? "Bad Gateway",
      );
    });

    upstreamReq.on("error", (error) => {
      clearHandshakeTimer();
      if (cleanedUp) return;
      cleanup();
      rejectUpgrade(socket, 502, "Bad Gateway");
      this.#options.log?.warn("companion.ws_proxy_error", {
        path: pathname,
        error: String(error),
      });
    });

    upstreamReq.once("close", () => {
      if (!upgraded && !cleanedUp) {
        teardown();
      }
    });

    upstreamReq.end();
  }

  #resolveLoopbackLiveKitTarget(): URL | undefined {
    const raw =
      this.#options.getLiveKitUpstreamUrl?.() ?? this.#livekitUpstreamUrl;
    if (!raw) return undefined;
    try {
      const parsed = new URL(raw);
      const scheme = parsed.protocol.toLowerCase();
      if (
        scheme !== "ws:" &&
        scheme !== "wss:" &&
        scheme !== "http:" &&
        scheme !== "https:"
      ) {
        return undefined;
      }
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
      if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  #maybeRewriteLoopbackLiveKitCredentials(
    rawBody: Buffer,
    requestHost: string | undefined,
  ): Buffer {
    const trimmedHost = requestHost?.trim();
    if (!trimmedHost) return rawBody;
    try {
      const parsed = JSON.parse(rawBody.toString("utf8")) as Record<
        string,
        unknown
      >;
      const endpoint =
        typeof parsed.endpoint === "string" ? parsed.endpoint.trim() : "";
      if (!endpoint) return rawBody;
      const endpointUrl = new URL(endpoint);
      const host = endpointUrl.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
      const isLoopback =
        host === "127.0.0.1" || host === "localhost" || host === "::1";
      if (!isLoopback) return rawBody;
      const scheme = endpointUrl.protocol.toLowerCase();
      if (scheme !== "ws:" && scheme !== "wss:") return rawBody;

      // Record loopback target so Companion's /companion/v1/livekit-rtc proxy
      // forwards signaling WS + /rtc/validate over the TLS-pinned gateway.
      this.#livekitUpstreamUrl = `${scheme}//${endpointUrl.host}`;
      const proxyScheme = this.#options.tls ? "wss:" : "ws:";
      const basePath = endpointUrl.pathname.replace(/\/+$/u, "");
      parsed.endpoint = `${proxyScheme}//${trimmedHost}/companion/v1/livekit-rtc${basePath}`;
      return Buffer.from(JSON.stringify(parsed), "utf8");
    } catch {
      return rawBody;
    }
  }

  #authenticateLiveKitProxyRequest(
    req: IncomingMessage,
    search: string,
  ): string | undefined {
    const token = parseBearerToken(req);
    if (token) {
      const device = this.#options.pairing.authenticateToken(token);
      if (device) {
        this.#options.pairing.touchDevice(device.device_id);
        return device.device_id;
      }
    }
    const params = new URLSearchParams(
      search.startsWith("?") ? search.slice(1) : search,
    );
    const accessToken = params.get("access_token")?.trim();
    if (accessToken && accessToken.length >= 16) {
      return "livekit-rtc";
    }
    return undefined;
  }

  #handleLiveKitHttpProxy(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    search: string,
  ): void {
    const deviceId = this.#authenticateLiveKitProxyRequest(req, search);
    if (!deviceId) {
      writeError(
        res,
        401,
        "UNAUTHORIZED",
        "Valid companion token or LiveKit access_token required.",
      );
      return;
    }
    const target = this.#resolveLoopbackLiveKitTarget();
    if (!target) {
      writeError(
        res,
        503,
        "LIVEKIT_UNAVAILABLE",
        "Local LiveKit signaling server is not configured.",
      );
      return;
    }
    const subPath = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
    const isHttps = target.protocol === "https:" || target.protocol === "wss:";
    const requester = isHttps ? https.request : http.request;
    const upstreamHeaders = buildUpstreamHeaders(req, target.host, {});
    const upstreamReq = requester({
      protocol: isHttps ? "https:" : "http:",
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: req.method ?? "GET",
      path: `${subPath}${search}`,
      headers: upstreamHeaders,
    });
    const connId = this.#trackConnection({
      deviceId,
      kind: "http",
      destroy: () => {
        upstreamReq.destroy();
        if (!res.destroyed) res.destroy();
      },
    });
    const cleanup = (): void => this.#untrackConnection(connId);
    upstreamReq.on("response", (reply) => {
      const outHeaders: OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(reply.headers)) {
        if (k.toLowerCase() === "set-cookie" || v === undefined) continue;
        outHeaders[k.toLowerCase()] = v;
      }
      res.writeHead(reply.statusCode ?? 502, reply.statusMessage, outHeaders);
      reply.pipe(res);
      reply.on("end", cleanup);
      reply.on("close", cleanup);
      reply.on("error", () => {
        cleanup();
        if (!res.destroyed) res.destroy();
      });
    });
    upstreamReq.on("error", () => {
      cleanup();
      if (!res.headersSent) {
        writeError(
          res,
          502,
          "UPSTREAM_ERROR",
          "Upstream LiveKit signaling request failed.",
        );
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
    res.on("close", () => {
      cleanup();
      if (!res.writableEnded) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  }

  #handleLiveKitUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    pathname: string,
    search: string,
  ): void {
    const deviceId = this.#authenticateLiveKitProxyRequest(req, search);
    if (!deviceId) {
      rejectUpgrade(socket, 401, "Unauthorized");
      return;
    }
    const target = this.#resolveLoopbackLiveKitTarget();
    if (!target) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    if (socket.destroyed) return;

    const subPath = pathname.slice("/companion/v1/livekit-rtc".length) || "/";
    const isHttps = target.protocol === "https:" || target.protocol === "wss:";
    const requester = isHttps ? https.request : http.request;
    const upstreamHeaders = buildUpstreamHeaders(req, target.host, {
      connection: "Upgrade",
      upgrade: "websocket",
    });

    const upstreamReq = requester({
      protocol: isHttps ? "https:" : "http:",
      hostname: target.hostname,
      port: target.port || (isHttps ? 443 : 80),
      method: req.method ?? "GET",
      path: `${subPath}${search}`,
      headers: upstreamHeaders,
      agent: false,
    });

    let upstreamSocketRef: Duplex | undefined;
    let upgraded = false;
    let cleanedUp = false;
    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.#untrackConnection(connId);
    };
    const teardown = (): void => {
      cleanup();
      if (!upstreamReq.destroyed) upstreamReq.destroy();
      if (upstreamSocketRef && !upstreamSocketRef.destroyed) {
        upstreamSocketRef.destroy();
      }
      if (!socket.destroyed) socket.destroy();
    };
    const connId = this.#trackConnection({
      deviceId,
      kind: "ws",
      destroy: teardown,
    });
    socket.once("close", teardown);
    socket.once("error", teardown);

    upstreamReq.on("upgrade", (reply, upstreamSocket, upstreamHead) => {
      if (cleanedUp || socket.destroyed) {
        if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        teardown();
        return;
      }
      upgraded = true;
      upstreamSocketRef = upstreamSocket;
      const lines = [
        `HTTP/1.1 101 ${reply.statusMessage || "Switching Protocols"}`,
      ];
      for (let i = 0; i < reply.rawHeaders.length; i += 2) {
        const name = reply.rawHeaders[i]!;
        const value = reply.rawHeaders[i + 1]!;
        if (name.toLowerCase() === "set-cookie") continue;
        lines.push(`${name}: ${value}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      upstreamSocket.once("close", teardown);
      upstreamSocket.once("error", teardown);
    });
    upstreamReq.on("response", (reply) => {
      reply.resume();
      if (cleanedUp) return;
      cleanup();
      rejectUpgrade(
        socket,
        reply.statusCode ?? 502,
        reply.statusMessage ?? "Bad Gateway",
      );
    });
    upstreamReq.on("error", () => {
      if (cleanedUp) return;
      cleanup();
      rejectUpgrade(socket, 502, "Bad Gateway");
    });
    upstreamReq.once("close", () => {
      if (!upgraded && !cleanedUp) teardown();
    });
    upstreamReq.end();
  }
}
