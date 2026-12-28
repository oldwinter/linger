import { AirgapBlockedError } from "@linger/service-kit/airgap";
import {
  isCanonicalIpLiteral,
  isLocalOrInternalHostname,
  isMetadataHostname,
  isPrivateIpAddress,
  normalizeHost,
  validateHostSyntax,
  validatePublicHostSyntax,
} from "@linger/service-kit/netaddr";
import { lookup as dnsLookup } from "node:dns";
import { lookup as dnsLookupPromise } from "node:dns/promises";
import { Agent, Pool, type Dispatcher } from "undici";

import {
  isNodeAirgapBlockingOutbound,
  recordNodeAirgapBlocked,
  registerNodeAirgapPoolEvictor,
} from "../../airgap-runtime.js";

const MAX_SELF_HOSTED_URL_BYTES = 2048;
const DEFAULT_DISPATCHER_DRAIN_TIMEOUT_MS = 1_000;
const SELF_HOSTED_SHARED_AGENT_OPTIONS = {
  connections: 16,
  pipelining: 1,
  keepAliveTimeout: 10_000,
  keepAliveMaxTimeout: 30_000,
  maxOrigins: 128,
  allowH2: false,
} as const;
const SELF_HOSTED_EPHEMERAL_AGENT_OPTIONS = {
  connections: 1,
  pipelining: 1,
  keepAliveTimeout: 1_000,
  keepAliveMaxTimeout: 1_000,
  maxOrigins: 4,
  allowH2: false,
} as const;

export interface CloseSelfHostedDispatchersOptions {
  readonly drainTimeoutMs?: number;
}

type SelfHostedDispatcherMode = "public" | "private";

interface TrackedSelfHostedAgent {
  readonly agent: Agent;
  readonly dispatcher: Agent;
  readonly pools: Set<Pool>;
  readonly destroyedWaiters: Set<() => void>;
}

const sharedDispatchers = new Map<
  SelfHostedDispatcherMode,
  TrackedSelfHostedAgent
>();
const closingTrackedAgents = new Set<TrackedSelfHostedAgent>();
let sharedDispatcherEpoch = 0;
let airgapPoolEvictorRegistered = false;

export interface ResolvedSelfHostedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type SelfHostedLookup = (
  hostname: string,
) => Promise<readonly ResolvedSelfHostedAddress[]>;

export class SelfHostedUrlError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "SelfHostedUrlError";
    this.errorCode = errorCode;
  }
}

function isNeverAllowedHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return (
    isMetadataHostname(host) ||
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "fd00:ec2::254"
  );
}

/** Validates a Matrix/Mattermost server URL before any network operation. */
export function assertSafeSelfHostedUrl(
  raw: string,
  allowPrivateNetwork = false,
): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new SelfHostedUrlError("INVALID_URL", "Server URL is required.");
  }
  if (
    new TextEncoder().encode(raw.trim()).byteLength > MAX_SELF_HOSTED_URL_BYTES
  ) {
    throw new SelfHostedUrlError("INVALID_URL", "Server URL is too long.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new SelfHostedUrlError("INVALID_URL", "Server URL is invalid.");
  }
  if (parsed.username || parsed.password) {
    throw new SelfHostedUrlError(
      "SSRF_BLOCKED",
      "Server URL must not contain username or password.",
    );
  }
  if (
    parsed.protocol !== "https:" &&
    !(allowPrivateNetwork && parsed.protocol === "http:")
  ) {
    throw new SelfHostedUrlError(
      "INVALID_URL",
      "Use HTTPS. HTTP is available only for explicitly enabled private networks.",
    );
  }
  const host = normalizeHost(parsed.hostname);
  if (isNeverAllowedHost(host)) {
    throw new SelfHostedUrlError(
      "SSRF_BLOCKED",
      "Cloud metadata endpoints are never allowed.",
    );
  }
  const syntaxError = validateHostSyntax(host);
  if (syntaxError) {
    throw new SelfHostedUrlError("SSRF_BLOCKED", "Server host is not allowed.");
  }
  if (!allowPrivateNetwork) {
    if (validatePublicHostSyntax(host) || isLocalOrInternalHostname(host)) {
      throw new SelfHostedUrlError(
        "SSRF_BLOCKED",
        "Private, loopback, and local server addresses require explicit approval.",
      );
    }
  } else if (isCanonicalIpLiteral(host) && isPrivateIpAddress(host)) {
    // Private addresses are permitted only by the explicit switch. Special
    // ranges have already been rejected by validateHostSyntax above.
  }
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/u, "") || "/";
  return parsed.toString().replace(/\/$/u, "");
}

export function assertSafeSelfHostedWsUrl(
  serverUrl: string,
  allowPrivateNetwork = false,
): string {
  const normalized = assertSafeSelfHostedUrl(serverUrl, allowPrivateNetwork);
  const parsed = new URL(normalized);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return parsed.toString();
}

function assertResolvedAddress(
  address: string,
  allowPrivateNetwork: boolean,
): void {
  const normalized = normalizeHost(address);
  if (isNeverAllowedHost(normalized)) {
    throw new SelfHostedUrlError(
      "SSRF_BLOCKED",
      "Resolved address is a cloud metadata endpoint.",
    );
  }
  const syntaxError = validateHostSyntax(normalized);
  if (syntaxError) {
    throw new SelfHostedUrlError(
      "SSRF_BLOCKED",
      "Resolved address is not allowed.",
    );
  }
  if (!allowPrivateNetwork && validatePublicHostSyntax(normalized)) {
    throw new SelfHostedUrlError(
      "SSRF_BLOCKED",
      "Resolved address is private or local.",
    );
  }
}

const defaultSelfHostedLookup: SelfHostedLookup = async (hostname) => {
  const records = await dnsLookupPromise(hostname, {
    all: true,
    verbatim: true,
  });
  return records.map((record) => ({
    address: record.address,
    family: record.family as 4 | 6,
  }));
};

/**
 * Revalidates every DNS answer immediately before a connection. Keeping this
 * separate from the syntax-only validator makes it usable by REST and WS
 * callers, while the undici dispatcher below repeats the same check at socket
 * creation time to close the rebinding window.
 */
export async function assertSafeSelfHostedTarget(
  raw: string,
  allowPrivateNetwork = false,
  lookupImpl: SelfHostedLookup = defaultSelfHostedLookup,
): Promise<string> {
  const normalized = assertSafeSelfHostedUrl(raw, allowPrivateNetwork);
  const hostname = new URL(normalized).hostname;
  if (isCanonicalIpLiteral(hostname)) {
    assertResolvedAddress(hostname, allowPrivateNetwork);
    return normalized;
  }
  let records: readonly ResolvedSelfHostedAddress[];
  try {
    records = await lookupImpl(hostname);
  } catch (error) {
    throw new SelfHostedUrlError(
      "INVALID_URL",
      `Server DNS lookup failed: ${error instanceof Error ? error.message : "lookup failed"}`,
    );
  }
  if (records.length === 0)
    throw new SelfHostedUrlError(
      "INVALID_URL",
      "Server DNS lookup returned no addresses.",
    );
  for (const record of records)
    assertResolvedAddress(record.address, allowPrivateNetwork);
  return normalized;
}

function guardedLookup(
  allowPrivateNetwork: boolean,
  lookupImpl?: SelfHostedLookup,
): (
  hostname: string,
  options: { all?: boolean },
  callback: (
    error: NodeJS.ErrnoException | null,
    address: string | { address: string; family: number }[],
    family?: number,
  ) => void,
) => void {
  return (hostname, options, callback) => {
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked("channel", "sync", hostname);
      callback(
        new AirgapBlockedError(
          "Air-Gapped Mode blocked self-hosted channel traffic.",
        ),
        "",
        0,
      );
      return;
    }
    const validateRecords = (
      error: NodeJS.ErrnoException | null,
      records: { address: string; family: number }[],
    ) => {
      if (error) {
        callback(error, "", 0);
        return;
      }
      if (isNodeAirgapBlockingOutbound()) {
        recordNodeAirgapBlocked("channel", "sync", hostname);
        callback(
          new AirgapBlockedError(
            "Air-Gapped Mode blocked self-hosted channel traffic.",
          ),
          "",
          0,
        );
        return;
      }
      try {
        for (const record of records)
          assertResolvedAddress(record.address, allowPrivateNetwork);
      } catch (validationError) {
        callback(
          Object.assign(
            new Error(
              validationError instanceof Error
                ? validationError.message
                : "SSRF blocked",
            ),
            { code: "SSRF_BLOCKED" },
          ),
          "",
          0,
        );
        return;
      }
      if (options.all) {
        callback(null, records, undefined);
      } else {
        const first = records[0];
        callback(null, first?.address ?? "", first?.family ?? 0);
      }
    };
    if (lookupImpl) {
      void lookupImpl(hostname).then(
        (records) => validateRecords(null, [...records]),
        (error: unknown) =>
          validateRecords(
            Object.assign(new Error("DNS lookup failed"), {
              code: "ENOTFOUND",
              cause: error,
            }),
            [],
          ),
      );
      return;
    }
    dnsLookup(hostname, { all: true, verbatim: true }, validateRecords);
  };
}

function extractDispatchTarget(options: Dispatcher.DispatchOptions): string {
  const origin =
    typeof options.origin === "string"
      ? options.origin
      : options.origin instanceof URL
        ? options.origin.toString()
        : "";
  if (!origin) return typeof options.path === "string" ? options.path : "";
  try {
    return new URL(origin).hostname || origin;
  } catch {
    return origin;
  }
}

function notifyTrackedAgentDestroyed(tracked: TrackedSelfHostedAgent): void {
  if (tracked.destroyedWaiters.size === 0) return;
  const waiters = [...tracked.destroyedWaiters];
  tracked.destroyedWaiters.clear();
  for (const wake of waiters) {
    wake();
  }
}

async function closeTrackedAgentWithBoundedDrain(
  tracked: TrackedSelfHostedAgent,
  drainTimeoutMs: number,
): Promise<void> {
  try {
    if (tracked.agent.destroyed && tracked.pools.size === 0) return;
    const closePromise = tracked.agent.close().catch(() => undefined);
    const timeoutMs = Number.isFinite(drainTimeoutMs)
      ? Math.max(0, Math.floor(drainTimeoutMs))
      : DEFAULT_DISPATCHER_DRAIN_TIMEOUT_MS;
    let shouldDestroy = timeoutMs === 0;
    if (!shouldDestroy) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wakeDestroyed: (() => void) | undefined;
      const destroyedRace = new Promise<boolean>((resolve) => {
        wakeDestroyed = () => resolve(false);
        tracked.destroyedWaiters.add(wakeDestroyed);
      });
      try {
        shouldDestroy = await Promise.race([
          closePromise.then(() => false),
          destroyedRace,
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (wakeDestroyed) {
          tracked.destroyedWaiters.delete(wakeDestroyed);
        }
      }
    }
    if (shouldDestroy) {
      const destroyAll: Promise<unknown>[] = [];
      if (!tracked.agent.destroyed) {
        destroyAll.push(tracked.agent.destroy().catch(() => undefined));
      }
      for (const pool of tracked.pools) {
        if (!pool.destroyed) {
          destroyAll.push(pool.destroy().catch(() => undefined));
        }
      }
      await Promise.allSettled(destroyAll);
    }
    notifyTrackedAgentDestroyed(tracked);
    tracked.pools.clear();
  } finally {
    if (tracked.agent.destroyed) {
      closingTrackedAgents.delete(tracked);
    }
  }
}

function wrapSelfHostedDispatcherWithAirgapGuard(
  agent: Agent,
  evictSharedOnBlock: boolean,
): Agent {
  const guardedDispatch: Dispatcher["dispatch"] = (options, handler) => {
    if (isNodeAirgapBlockingOutbound()) {
      recordNodeAirgapBlocked(
        "channel",
        "sync",
        extractDispatchTarget(options),
      );
      if (evictSharedOnBlock) {
        void closeSelfHostedDispatchers({ drainTimeoutMs: 0 });
      }
      throw new AirgapBlockedError(
        "Air-Gapped Mode blocked self-hosted channel traffic.",
      );
    }
    return agent.dispatch(options, handler);
  };

  return new Proxy(agent, {
    get(target, prop) {
      if (prop === "dispatch") {
        return guardedDispatch;
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function createTrackedSharedAgent(
  allowPrivateNetwork: boolean,
): TrackedSelfHostedAgent {
  const pools = new Set<Pool>();
  const agent = new Agent({
    ...SELF_HOSTED_SHARED_AGENT_OPTIONS,
    connect: { lookup: guardedLookup(allowPrivateNetwork) },
    factory(origin, opts) {
      for (const existing of pools) {
        if (existing.closed || existing.destroyed) {
          pools.delete(existing);
        }
      }
      const pool = new Pool(origin, opts);
      pools.add(pool);
      return pool;
    },
  });
  const dispatcher = wrapSelfHostedDispatcherWithAirgapGuard(agent, true);
  return {
    agent,
    dispatcher,
    pools,
    destroyedWaiters: new Set(),
  };
}

function getSharedSelfHostedDispatcher(allowPrivateNetwork: boolean): Agent {
  if (!airgapPoolEvictorRegistered) {
    airgapPoolEvictorRegistered = true;
    registerNodeAirgapPoolEvictor(() => {
      void closeSelfHostedDispatchers({ drainTimeoutMs: 0 });
    });
  }
  const mode: SelfHostedDispatcherMode = allowPrivateNetwork
    ? "private"
    : "public";
  const existing = sharedDispatchers.get(mode);
  if (existing && !existing.agent.closed && !existing.agent.destroyed) {
    return existing.dispatcher;
  }
  const tracked = createTrackedSharedAgent(allowPrivateNetwork);
  sharedDispatchers.set(mode, tracked);
  return tracked.dispatcher;
}

/**
 * Cancels an unconsumed response body so pooled Undici connections are
 * released immediately on early-return or error paths.
 */
export function cancelSelfHostedResponseBody(
  response: Response | undefined,
): void {
  if (!response || response.bodyUsed || !response.body) return;
  try {
    void response.body.cancel().catch(() => undefined);
  } catch {
    // Ignore errors when the body is already closed, locked, or errored.
  }
}

/**
 * Closes and evicts all cached reusable self-hosted Undici agents within a
 * bounded drain window, falling back to destroying tracked pools so stalled
 * requests cannot block shutdown.
 */
export async function closeSelfHostedDispatchers(
  options: CloseSelfHostedDispatchersOptions = {},
): Promise<void> {
  sharedDispatcherEpoch += 1;
  const drainTimeoutMs =
    options.drainTimeoutMs ?? DEFAULT_DISPATCHER_DRAIN_TIMEOUT_MS;
  if (sharedDispatchers.size > 0) {
    for (const tracked of sharedDispatchers.values()) {
      closingTrackedAgents.add(tracked);
    }
    sharedDispatchers.clear();
  }
  if (closingTrackedAgents.size === 0) return;
  const targets = [...closingTrackedAgents];
  await Promise.allSettled(
    targets.map((tracked) =>
      closeTrackedAgentWithBoundedDrain(tracked, drainTimeoutMs),
    ),
  );
}

/** Test-only helper that closes and resets cached self-hosted dispatchers. */
export async function resetSelfHostedDispatchersForTests(
  options: CloseSelfHostedDispatchersOptions = {},
): Promise<void> {
  await closeSelfHostedDispatchers(options);
}

/** Fetch with DNS validation bound to undici's connect-time lookup hook. */
export async function fetchSelfHosted(
  url: string,
  init: RequestInit,
  allowPrivateNetwork = false,
  fetchImpl: typeof fetch | undefined = undefined,
  lookupImpl: SelfHostedLookup | undefined = undefined,
  onBeforePhysicalFetch?: () => void,
): Promise<Response> {
  const startEpoch = sharedDispatcherEpoch;
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "sync", url);
    throw new AirgapBlockedError(
      "Air-Gapped Mode blocked self-hosted channel traffic.",
    );
  }
  const requestUrl = new URL(url);
  const validation = assertSafeSelfHostedTarget(
    url,
    allowPrivateNetwork,
    lookupImpl,
  );
  const signal = init.signal;
  const validated = signal
    ? await new Promise<string>((resolve, reject) => {
        const abort = () =>
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        if (signal.aborted) {
          abort();
          return;
        }
        const cleanup = () => signal.removeEventListener("abort", abort);
        signal.addEventListener("abort", abort, { once: true });
        void validation.then(
          (value) => {
            cleanup();
            resolve(value);
          },
          (error: unknown) => {
            cleanup();
            reject(error);
          },
        );
      })
    : await validation;
  const normalizedUrl = new URL(validated);
  normalizedUrl.pathname = requestUrl.pathname;
  normalizedUrl.search = requestUrl.search;
  const normalized = normalizedUrl.toString();
  if (signal?.aborted)
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked("channel", "sync", normalized);
    throw new AirgapBlockedError(
      "Air-Gapped Mode blocked self-hosted channel traffic.",
    );
  }
  if (fetchImpl) {
    onBeforePhysicalFetch?.();
    return fetchImpl(normalized, { ...init, redirect: "manual" });
  }
  // Run pre-dispatch callback and re-verify abort/airgap BEFORE acquiring any
  // dispatcher so re-entrant closeSelfHostedDispatchers() or airgap toggles
  // cannot hand a closed Agent to fetch() or populate a post-shutdown pool.
  onBeforePhysicalFetch?.();
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (isNodeAirgapBlockingOutbound()) {
    recordNodeAirgapBlocked(
      "channel",
      "sync",
      normalizedUrl.hostname || normalized,
    );
    throw new TypeError("fetch failed", {
      cause: new AirgapBlockedError(
        "Air-Gapped Mode blocked self-hosted channel traffic.",
      ),
    });
  }
  if (lookupImpl || sharedDispatcherEpoch !== startEpoch) {
    const ephemeral = new Agent({
      ...SELF_HOSTED_EPHEMERAL_AGENT_OPTIONS,
      connect: { lookup: guardedLookup(allowPrivateNetwork, lookupImpl) },
    });
    const dispatcher = wrapSelfHostedDispatcherWithAirgapGuard(
      ephemeral,
      false,
    );
    try {
      return await fetch(normalized, {
        ...init,
        redirect: "manual",
        dispatcher,
      } as RequestInit & { dispatcher: Agent });
    } finally {
      void ephemeral.close().catch(() => undefined);
    }
  }
  const dispatcher = getSharedSelfHostedDispatcher(allowPrivateNetwork);
  return await fetch(normalized, {
    ...init,
    redirect: "manual",
    dispatcher,
  } as RequestInit & { dispatcher: Agent });
}

export function redactSelfHostedSecret(value: string, secret: string): string {
  return value.split(secret).join("<redacted>");
}

export function selfHostedPath(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/u, "");
  return `${base}/${path.replace(/^\/+/, "")}`;
}
