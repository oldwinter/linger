import http from "node:http";
import https from "node:https";

import {
  AIRGAP_ENV_VAR,
  AIRGAP_REASON_BLOCKED,
  AirgapBlockedError,
  isAirgapEnvEnabled,
  isAirgapPermittedUrl,
  sanitizeAirgapTarget,
} from "@linger/service-kit/airgap";
import {
  airgapStatePathForHome,
  readAirgapStateFileSync,
} from "@linger/service-kit/airgap-state";

export interface DesktopAirgapBlockEvent {
  readonly id: string;
  readonly at: number;
  readonly target: string;
  readonly boundary: "blocked";
  readonly source: string;
  readonly kind: string;
  readonly state: "blocked";
  readonly sent: 0;
  readonly received: 0;
  readonly estimated: false;
  readonly reason: typeof AIRGAP_REASON_BLOCKED;
}

type BlockListener = (event: DesktopAirgapBlockEvent) => void;

let enabled = false;
let blockedCount = 0;
let seq = 0;
const blockListeners = new Set<BlockListener>();

export function isDesktopAirgapEnabled(): boolean {
  return enabled;
}

export function setDesktopAirgapEnabledFlag(next: boolean): void {
  enabled = next;
}

export function getDesktopAirgapBlockedCount(): number {
  return blockedCount;
}

export function resetDesktopAirgapBlockedCount(): void {
  blockedCount = 0;
}

export function onDesktopAirgapBlocked(listener: BlockListener): () => void {
  blockListeners.add(listener);
  return () => {
    blockListeners.delete(listener);
  };
}

export function recordDesktopAirgapBlocked(
  source: string,
  kind: string,
  rawUrlOrHost: string,
): DesktopAirgapBlockEvent {
  blockedCount += 1;
  seq += 1;
  const now = Date.now();
  const event: DesktopAirgapBlockEvent = {
    id: `desktop-airgap-${now.toString(36)}-${seq.toString(36)}`,
    at: now,
    target: sanitizeAirgapTarget(rawUrlOrHost),
    boundary: "blocked",
    source: source || "sync",
    kind: kind || "unknown",
    state: "blocked",
    sent: 0,
    received: 0,
    estimated: false,
    reason: AIRGAP_REASON_BLOCKED,
  };
  for (const listener of blockListeners) {
    try {
      listener(event);
    } catch {
      // Never fail enforcement because an observer threw.
    }
  }
  return event;
}

/**
 * Checks whether an Electron session/renderer request URL is blocked by
 * Desktop Air-Gapped Mode, recording a 0-byte `blocked_by_airgap` event when
 * refused.
 */
export function checkDesktopSessionUrl(
  rawUrl: string,
  options: {
    readonly source?: string;
    readonly kind?: string;
    readonly allowFileScheme?: boolean;
  } = {},
): boolean {
  if (!enabled) return true;
  if (
    isAirgapPermittedUrl(rawUrl, {
      allowRendererLocalSchemes: true,
      allowFileScheme: options.allowFileScheme === true,
    })
  ) {
    return true;
  }
  recordDesktopAirgapBlocked(
    options.source ?? "browser",
    options.kind ?? "unknown",
    rawUrl,
  );
  return false;
}

export function isDesktopBrowserUrlBlocked(rawUrl: string): boolean {
  return !checkDesktopSessionUrl(rawUrl, {
    source: "browser",
    kind: "unknown",
  });
}

interface AirgapWebRequestSession {
  readonly webRequest?: {
    onBeforeRequest?: (
      listener:
        | ((
            details: { readonly url: string },
            callback: (response: { cancel?: boolean }) => void,
          ) => void)
        | null,
    ) => void;
  };
}

const guardedSessions = new WeakSet<object>();

/**
 * Idempotently installs the Air-Gapped Mode `onBeforeRequest` guard on any
 * Electron Session partition without importing `electron` at runtime.
 */
export function attachAirgapSessionGuard<T extends AirgapWebRequestSession>(
  ses: T,
  source = "browser",
  kind = "unknown",
): T {
  if (!ses || guardedSessions.has(ses)) return ses;
  guardedSessions.add(ses);
  ses.webRequest?.onBeforeRequest?.((details, callback) => {
    callback({
      cancel: !checkDesktopSessionUrl(details.url, { source, kind }),
    });
  });
  return ses;
}

/**
 * Wraps a Main-process `fetch` function so non-loopback requests fail closed
 * with 0 bytes sent and record `blocked_by_airgap` whenever Air-Gapped Mode
 * is active.
 */
export function guardDesktopFetch(
  baseFetch: typeof fetch,
  source: "update" | "download" | "sync" = "sync",
  kind = "unknown",
): typeof fetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (enabled && !isAirgapPermittedUrl(rawUrl)) {
      recordDesktopAirgapBlocked(source, kind, rawUrl);
      throw new AirgapBlockedError();
    }
    return baseFetch(input, init);
  };
}

/**
 * Sanitizes a child process environment when Air-Gapped Mode is enabled:
 * strips ambient HTTP/SOCKS proxy variables so child processes cannot tunnel
 * out via a local proxy, sets `NO_PROXY=*`, and injects `LINGER_AIRGAP_MODE=1`.
 */
export function applyAirgapChildEnv(
  env: Record<string, string | undefined>,
  airgapActive: boolean = enabled,
): Record<string, string | undefined> {
  if (!airgapActive) return env;
  const next: Record<string, string | undefined> = { ...env };
  const proxyKeys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "LINGER_SYSTEM_HTTPS_PROXY",
    "LINGER_SYSTEM_HTTP_PROXY",
    "LINGER_SYSTEM_ALL_PROXY",
  ];
  for (const key of proxyKeys) {
    delete next[key];
  }
  next.NO_PROXY = "*";
  next.no_proxy = "*";
  next[AIRGAP_ENV_VAR] = "1";
  return next;
}

export interface InitialDesktopAirgapState {
  readonly enabled: boolean;
  readonly source: string;
  readonly updatedAt?: string;
  readonly fromDisk: boolean;
}

/**
 * Resolves authoritative cold-boot Air-Gapped Mode state before any Desktop
 * module, Electron session, or child process starts.
 * Precedence: LINGER_AIRGAP_MODE env > airgap-state.json (fail-closed on
 * corrupt file; explicit CLI `enabled: false` overrides stale config.json) >
 * config.json.
 */
export function resolveInitialDesktopAirgapState(
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  configAirgap?: {
    readonly enabled?: boolean;
    readonly source?: string;
    readonly updatedAt?: string;
  },
): InitialDesktopAirgapState {
  if (isAirgapEnvEnabled(env)) {
    return { enabled: true, source: "env", fromDisk: false };
  }
  const statePath = airgapStatePathForHome(homeDir);
  const disk = readAirgapStateFileSync(statePath);
  if (disk !== undefined) {
    return {
      enabled: disk.enabled,
      source: disk.source ?? "cli",
      ...(disk.updatedAt ? { updatedAt: disk.updatedAt } : {}),
      fromDisk: true,
    };
  }
  return {
    enabled: configAirgap?.enabled === true,
    source: configAirgap?.source ?? "default",
    ...(configAirgap?.updatedAt ? { updatedAt: configAirgap.updatedAt } : {}),
    fromDisk: false,
  };
}

function extractNodeRequestUrl(
  protocol: "http:" | "https:",
  arg0: unknown,
): string | undefined {
  if (typeof arg0 === "string") return arg0;
  if (arg0 instanceof URL) return arg0.toString();
  if (!arg0 || typeof arg0 !== "object") return undefined;
  const opts = arg0 as http.RequestOptions;
  if (opts.socketPath) return undefined;
  const host = (opts.hostname ?? opts.host ?? "localhost").toString();
  const proto = (opts.protocol ?? protocol).toString();
  const port =
    opts.port !== undefined && !host.includes(":") ? `:${opts.port}` : "";
  const reqPath = typeof opts.path === "string" ? opts.path : "/";
  const formattedHost =
    host.includes(":") && !host.startsWith("[") && !host.includes("]:")
      ? `[${host}]`
      : host;
  return `${proto}//${formattedHost}${port}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`;
}

let mainProcessGuardInstalled = false;

/**
 * Installs a process-wide fail-closed Air-Gapped guard on Electron Main's
 * `globalThis.fetch`, `http.request`, `http.get`, `https.request`, and
 * `https.get` so no uninjected Main-process caller can leak off-device bytes.
 */
export function installDesktopMainProcessAirgapGuard(): void {
  if (mainProcessGuardInstalled) return;
  mainProcessGuardInstalled = true;

  if (typeof globalThis.fetch === "function") {
    const baseFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = guardDesktopFetch(baseFetch, "sync", "unknown");
  }

  const wrapNodeReq = <T extends (...args: never[]) => http.ClientRequest>(
    protocol: "http:" | "https:",
    orig: T,
  ): T =>
    function guardedNodeRequest(this: unknown, ...args: unknown[]) {
      if (enabled) {
        const target = extractNodeRequestUrl(protocol, args[0]);
        if (target && !isAirgapPermittedUrl(target)) {
          recordDesktopAirgapBlocked("sync", "unknown", target);
          throw new AirgapBlockedError();
        }
      }
      return orig.apply(this, args as never);
    } as unknown as T;

  http.request = wrapNodeReq("http:", http.request.bind(http));
  http.get = wrapNodeReq("http:", http.get.bind(http));
  https.request = wrapNodeReq("https:", https.request.bind(https));
  https.get = wrapNodeReq("https:", https.get.bind(https));
}
