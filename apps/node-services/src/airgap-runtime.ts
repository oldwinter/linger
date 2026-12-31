import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import {
  AIRGAP_ERROR_CODE,
  AirgapBlockedError,
  AirgapBlockLedger,
  isAirgapEnvEnabled,
  isAirgapPermittedUrl,
  sanitizeAirgapTarget,
  type AirgapBlockEvent,
} from "@linger/service-kit/airgap";
import {
  airgapStatePathForHome,
  readAirgapStateFileSync,
  writeAirgapStateFileAtomicSync,
} from "@linger/service-kit/airgap-state";
import {
  hasBearerToken,
  serviceCredential,
  type JsonLogger,
} from "@linger/service-kit/node";
import {
  Agent,
  type Dispatcher,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "undici";

import { pinParentDirSync } from "./confined-path-pin.js";
import { readBodyWithLimit, type HttpHost } from "./http-host.js";

const AIRGAP_PREFIX = "/internal/v1/local/airgap";
const AIRGAP_CLEAR_PATH = "/internal/v1/local/airgap/clear";
const RUNTIME_MODULES_PREFIX = "/internal/v1/local/runtime-modules";
const MAX_JSON_BODY_BYTES = 16 * 1024;
const textDecoder = new TextDecoder();

export interface NodeNetworkActivityEvent {
  readonly id: string;
  readonly at: number;
  readonly source: string;
  readonly kind: string;
  readonly target: string;
  readonly boundary: "internet" | "lan" | "local" | "proxy" | "unknown";
  readonly sent: number;
  readonly received: number;
  readonly estimated: boolean;
  readonly state: "active" | "complete" | "failed" | "cancelled";
}

export interface NodeAirgapSnapshot {
  readonly enabled: boolean;
  readonly instance_id?: string;
  readonly generation: number;
  readonly updated_at: string;
  readonly source: string;
  readonly blocked_count: number;
  readonly events: readonly AirgapBlockEvent[];
  readonly activity_events: readonly NodeNetworkActivityEvent[];
}

export interface NodeRuntimeModulesSnapshot {
  readonly disabled_ids: readonly string[];
}

export type NodeAirgapSyncState = "synced" | "pending" | "failed";

const MAX_RETIRED_AIRGAP_INSTANCES = 64;
const DISK_WATCH_POLL_INTERVAL_MS = 200;

let airgapEnabled = false;
let airgapInstanceId: string | undefined;
const retiredAirgapInstanceIds = new Set<string>();
let airgapGeneration = 0;
let airgapLocalEpoch = 0;
let airgapSyncState: NodeAirgapSyncState = "synced";
let airgapUpdatedAt = "";
let airgapSource = "default";
let stateFilePath: string | undefined;
let lastDiskStamp: string | undefined;
let diskWatchPath: string | undefined;
let diskFsWatcher: fs.FSWatcher | undefined;
let diskPollTimer: ReturnType<typeof setInterval> | undefined;
let guardInstalled = false;
let baseDispatcher: Dispatcher | undefined;
let loopbackAgent: Agent | undefined;

const MAX_ACTIVITY_EVENTS = 2000;
const ACTIVITY_RETENTION_MS = 15 * 60_000;

const ledger = new AirgapBlockLedger();
const activityEvents: NodeNetworkActivityEvent[] = [];
let activitySeq = 0;
const airgapListeners = new Set<(enabled: boolean) => void>();
const poolEvictors = new Set<() => void>();
const disabledModules = new Set<string>();
const moduleListeners = new Set<(disabled: ReadonlySet<string>) => void>();

function resolveDefaultLingerHome(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.LINGER_HOME?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), ".linger");
}

function createStrictLoopbackAgent(): Agent {
  return new Agent({
    connect: {
      lookup(hostname, options, callback) {
        const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
        if (normalized === "localhost") {
          if (typeof options === "object" && options?.all) {
            callback(null, [{ address: "127.0.0.1", family: 4 }]);
            return;
          }
          callback(null, "127.0.0.1", 4);
          return;
        }
        if (normalized === "::1" || normalized === "[::1]") {
          if (typeof options === "object" && options?.all) {
            callback(null, [{ address: "::1", family: 6 }]);
            return;
          }
          callback(null, "::1", 6);
          return;
        }
        if (/^127(?:\.\d{1,3}){3}$/u.test(normalized)) {
          if (typeof options === "object" && options?.all) {
            callback(null, [{ address: normalized, family: 4 }]);
            return;
          }
          callback(null, normalized, 4);
          return;
        }
        callback(
          new AirgapBlockedError(
            "DNS lookup blocked by Air-Gapped Mode (strict loopback only)",
            AIRGAP_ERROR_CODE,
          ),
          "",
          4,
        );
      },
    },
  });
}

function getLoopbackAgent(): Agent {
  if (!loopbackAgent) {
    loopbackAgent = createStrictLoopbackAgent();
  }
  return loopbackAgent;
}

function evictIdlePools(): void {
  if (loopbackAgent) {
    const stale = loopbackAgent;
    loopbackAgent = undefined;
    void stale.close().catch(() => undefined);
  }
  for (const evict of poolEvictors) {
    try {
      evict();
    } catch {
      // Pool eviction must not break airgap transitions.
    }
  }
}

/**
 * Registers an idle connection pool evictor invoked on Air-Gapped Mode
 * activation and test reset without starting the airgap disk watcher.
 */
export function registerNodeAirgapPoolEvictor(evictor: () => void): () => void {
  poolEvictors.add(evictor);
  return () => {
    poolEvictors.delete(evictor);
  };
}

function resolveDispatchUrl(options: Dispatcher.DispatchOptions): string {
  const origin =
    typeof options.origin === "string"
      ? options.origin
      : options.origin instanceof URL
        ? options.origin.toString()
        : "";
  const reqPath = typeof options.path === "string" ? options.path : "";
  if (!origin) return reqPath;
  try {
    return new URL(reqPath || "/", origin).toString();
  } catch {
    return `${origin}${reqPath}`;
  }
}

/**
 * Installs a process-wide Undici dispatcher interceptor once so every `fetch()`
 * and `undici.request()` call fails closed with 0 bytes sent and zero DNS
 * queries whenever Air-Gapped Mode is blocking outbound traffic (in-memory,
 * disk-persisted, or while initial TeamHub airgap sync is pending/failed).
 */
export function installNodeAirgapGlobalGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;
  const original = getGlobalDispatcher();
  baseDispatcher = original;
  const guarded = original.compose((dispatch) => (options, handler) => {
    if (!isNodeAirgapBlockingOutbound()) {
      return dispatch(options, handler);
    }
    const targetUrl = resolveDispatchUrl(options);
    if (!isAirgapPermittedUrl(targetUrl)) {
      recordNodeAirgapBlocked("sync", "unknown", targetUrl);
      throw new AirgapBlockedError();
    }
    return getLoopbackAgent().dispatch(options, handler);
  });
  setGlobalDispatcher(guarded);
}

function readDiskStamp(filePath: string): string {
  try {
    const resolved = path.resolve(filePath);
    const pinnedParent = pinParentDirSync(
      path.dirname(resolved),
      "Airgap state",
    );
    const st = fs.lstatSync(resolved, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
      return "tampered";
    }
    return `${pinnedParent.canonicalPath}:${String(pinnedParent.dev)}:${String(pinnedParent.ino)}:${String(st.dev)}:${String(st.ino)}:${String(st.mtimeNs)}:${String(st.ctimeNs)}:${String(st.size)}`;
  } catch (err) {
    if (isNodeError(err, "ENOENT")) return "missing";
    return "tampered";
  }
}

function notifyAirgapListeners(): void {
  const effective = airgapEnabled || airgapSyncState !== "synced";
  for (const listener of airgapListeners) {
    try {
      listener(effective);
    } catch {
      // Listeners must not break atomic airgap transitions.
    }
  }
}

function refreshAirgapFromDiskIfChanged(): void {
  if (!stateFilePath) return;
  const stamp = readDiskStamp(stateFilePath);
  if (stamp === "tampered") {
    const prevEffective = airgapEnabled || airgapSyncState !== "synced";
    const needsUpdate = lastDiskStamp !== stamp || !airgapEnabled;
    lastDiskStamp = stamp;
    if (!needsUpdate) return;
    airgapEnabled = true;
    airgapLocalEpoch += 1;
    airgapSyncState = "synced";
    airgapSource = "tampered_state_fail_closed";
    airgapUpdatedAt = new Date().toISOString();
    evictIdlePools();
    const nextEffective = airgapEnabled || airgapSyncState !== "synced";
    if (prevEffective !== nextEffective) {
      notifyAirgapListeners();
    }
    return;
  }
  if (stamp === lastDiskStamp) return;
  lastDiskStamp = stamp;
  if (stamp === "missing") return;
  const disk = readAirgapStateFileSync(stateFilePath);
  if (!disk) return;
  const prevEffective = airgapEnabled || airgapSyncState !== "synced";
  airgapEnabled = disk.enabled;
  airgapLocalEpoch += 1;
  airgapSyncState = "synced";
  airgapSource = disk.source ?? "file";
  airgapUpdatedAt = disk.updatedAt ?? "";
  if (disk.enabled) {
    evictIdlePools();
  }
  const nextEffective = airgapEnabled || airgapSyncState !== "synced";
  if (prevEffective !== nextEffective) {
    notifyAirgapListeners();
  }
}

function stopDiskWatcher(): void {
  if (diskFsWatcher) {
    try {
      diskFsWatcher.close();
    } catch {
      // Ignore watcher teardown errors.
    }
    diskFsWatcher = undefined;
  }
  if (diskPollTimer) {
    clearInterval(diskPollTimer);
    diskPollTimer = undefined;
  }
  diskWatchPath = undefined;
}

function ensureDiskWatcher(): void {
  if (!stateFilePath || airgapListeners.size === 0) {
    stopDiskWatcher();
    return;
  }
  if (diskWatchPath === stateFilePath && (diskFsWatcher || diskPollTimer)) {
    return;
  }
  stopDiskWatcher();
  diskWatchPath = stateFilePath;
  const targetDir = path.dirname(stateFilePath);
  const targetName = path.basename(stateFilePath);
  try {
    const pinnedDir = pinParentDirSync(targetDir, "Airgap state");
    const watcher = fs.watch(
      pinnedDir.canonicalPath,
      { persistent: false },
      (_eventType, filename) => {
        if (!filename || String(filename) === targetName) {
          refreshAirgapFromDiskIfChanged();
        }
      },
    );
    watcher.on("error", () => {
      if (diskFsWatcher === watcher) {
        diskFsWatcher = undefined;
      }
      try {
        watcher.close();
      } catch {
        // Ignore close error after watcher error.
      }
    });
    watcher.unref?.();
    diskFsWatcher = watcher;
  } catch {
    // Directory may not exist yet; the lightweight unref'd interval covers it.
  }
  diskPollTimer = setInterval(() => {
    refreshAirgapFromDiskIfChanged();
  }, DISK_WATCH_POLL_INTERVAL_MS);
  diskPollTimer.unref?.();
}

/** Initializes Node Services Air-Gapped Mode from env or `<LINGER_HOME>/airgap-state.json`. */
export function initNodeAirgapFromEnvOrFile(
  env: NodeJS.ProcessEnv = process.env,
): NodeAirgapSnapshot {
  installNodeAirgapGlobalGuard();
  const resolvedPath = airgapStatePathForHome(resolveDefaultLingerHome(env));
  stateFilePath = resolvedPath;
  lastDiskStamp = resolvedPath ? readDiskStamp(resolvedPath) : undefined;
  ensureDiskWatcher();

  if (isAirgapEnvEnabled(env)) {
    airgapEnabled = true;
    airgapLocalEpoch += 1;
    airgapSyncState = "synced";
    airgapSource = "env";
    airgapUpdatedAt = new Date().toISOString();
    evictIdlePools();
    return getNodeAirgapSnapshot();
  }

  const disk = readAirgapStateFileSync(resolvedPath);
  if (disk) {
    airgapEnabled = disk.enabled;
    airgapLocalEpoch += 1;
    airgapSyncState = "synced";
    airgapSource = disk.source ?? "file";
    airgapUpdatedAt = disk.updatedAt ?? "";
    if (disk.enabled) {
      evictIdlePools();
    }
  }
  return getNodeAirgapSnapshot();
}

export function isNodeAirgapEnabled(): boolean {
  refreshAirgapFromDiskIfChanged();
  return airgapEnabled;
}

export function getNodeAirgapGeneration(): number {
  return airgapGeneration;
}

export function getNodeAirgapInstanceId(): string | undefined {
  return airgapInstanceId;
}

export function getNodeAirgapLocalEpoch(): number {
  refreshAirgapFromDiskIfChanged();
  return airgapLocalEpoch;
}

export function getNodeAirgapSyncState(): NodeAirgapSyncState {
  refreshAirgapFromDiskIfChanged();
  return airgapSyncState;
}

export function isNodeAirgapSyncReady(): boolean {
  return getNodeAirgapSyncState() === "synced";
}

/**
 * Fail-closed outbound gate for external IM channels: blocks outbound traffic
 * both when Air-Gapped Mode is enabled AND when TeamHub airgap sync is still
 * pending or failed.
 */
export function isNodeAirgapBlockingOutbound(): boolean {
  refreshAirgapFromDiskIfChanged();
  return airgapEnabled || airgapSyncState !== "synced";
}

export function setNodeAirgapSyncState(state: NodeAirgapSyncState): void {
  const prevEffective = airgapEnabled || airgapSyncState !== "synced";
  if (airgapSyncState === state) return;
  airgapSyncState = state;
  const nextEffective = airgapEnabled || airgapSyncState !== "synced";
  if (nextEffective && !prevEffective) {
    evictIdlePools();
  }
  if (prevEffective !== nextEffective) {
    notifyAirgapListeners();
  }
}

export function recordNodeAirgapBlocked(
  source: string,
  kind: string,
  targetUrlOrHost: string,
): AirgapBlockEvent {
  return ledger.record(source, kind, targetUrlOrHost);
}

function pruneActivityEvents(now: number): void {
  const cutoff = now - ACTIVITY_RETENTION_MS;
  while (activityEvents.length > 0 && activityEvents[0]!.at < cutoff) {
    activityEvents.shift();
  }
}

/** Records a sanitized, bounded outbound network activity event from Node Services. */
export function recordNodeNetworkActivity(input: {
  readonly source: string;
  readonly kind: string;
  readonly targetUrlOrHost: string;
  readonly boundary?: NodeNetworkActivityEvent["boundary"];
  readonly sent?: number;
  readonly received?: number;
  readonly estimated?: boolean;
  readonly state?: NodeNetworkActivityEvent["state"];
  readonly now?: number;
}): NodeNetworkActivityEvent {
  const now = input.now ?? Date.now();
  pruneActivityEvents(now);
  activitySeq += 1;
  const event: NodeNetworkActivityEvent = {
    id: `node-net-${now.toString(36)}-${activitySeq.toString(36)}`,
    at: now,
    source: input.source || "channel",
    kind: input.kind || "sync",
    target: sanitizeAirgapTarget(input.targetUrlOrHost),
    boundary: input.boundary ?? "internet",
    sent: Math.max(0, Math.floor(input.sent ?? 0)),
    received: Math.max(0, Math.floor(input.received ?? 0)),
    estimated: Boolean(input.estimated),
    state: input.state ?? "complete",
  };
  if (activityEvents.length >= MAX_ACTIVITY_EVENTS) {
    activityEvents.shift();
  }
  activityEvents.push(event);
  return event;
}

export function clearNodeAirgapLedger(): void {
  ledger.clear();
  activityEvents.length = 0;
}

export function getNodeAirgapSnapshot(): NodeAirgapSnapshot {
  refreshAirgapFromDiskIfChanged();
  pruneActivityEvents(Date.now());
  return {
    enabled: airgapEnabled,
    ...(airgapInstanceId ? { instance_id: airgapInstanceId } : {}),
    generation: airgapGeneration,
    updated_at: airgapUpdatedAt,
    source: airgapSource,
    blocked_count: ledger.count,
    events: ledger.snapshot(),
    activity_events: activityEvents.slice(),
  };
}

export interface NodeAirgapUpdateOptions {
  readonly generation?: number;
  readonly instanceId?: string;
}

export interface NodeAirgapSyncInput {
  readonly enabled: boolean;
  readonly source?: string;
  readonly generation?: number;
  readonly instanceId?: string;
  readonly requestStartEpoch?: number;
}

function normalizeAirgapInstanceId(
  raw: string | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeAirgapGeneration(
  raw: number | undefined,
): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1
    ? raw
    : undefined;
}

function retireAirgapInstanceId(id: string | undefined): void {
  if (!id) return;
  retiredAirgapInstanceIds.delete(id);
  retiredAirgapInstanceIds.add(id);
  while (retiredAirgapInstanceIds.size > MAX_RETIRED_AIRGAP_INSTANCES) {
    const oldest = retiredAirgapInstanceIds.values().next().value;
    if (oldest === undefined) break;
    retiredAirgapInstanceIds.delete(oldest);
  }
}

type AirgapTransitionDecision = "apply" | "noop" | "stale";

function evaluateAirgapTransition(params: {
  readonly enabled: boolean;
  readonly generation?: number;
  readonly instanceId?: string;
  readonly requestStartEpoch?: number;
}): AirgapTransitionDecision {
  const gen = normalizeAirgapGeneration(params.generation);
  const incomingInstance = normalizeAirgapInstanceId(params.instanceId);

  if (incomingInstance !== undefined) {
    if (retiredAirgapInstanceIds.has(incomingInstance)) {
      return "stale";
    }
    if (
      airgapInstanceId !== undefined &&
      incomingInstance !== airgapInstanceId
    ) {
      // TeamHub restarted with a new boot instanceId: accept its initial generation
      // unless this async GET started before a newer local/PUT transition.
      if (
        params.requestStartEpoch !== undefined &&
        params.requestStartEpoch !== airgapLocalEpoch
      ) {
        return "stale";
      }
      return "apply";
    }
    if (airgapInstanceId === undefined) {
      if (
        airgapGeneration > 0 &&
        params.requestStartEpoch !== undefined &&
        params.requestStartEpoch !== airgapLocalEpoch
      ) {
        return "stale";
      }
      return "apply";
    }
    // Same TeamHub instanceId: strictly reject lower generations and same-gen downgrades.
    if (gen !== undefined) {
      if (gen < airgapGeneration) {
        return "stale";
      }
      if (gen === airgapGeneration && airgapEnabled && !params.enabled) {
        return "stale";
      }
      if (
        gen === airgapGeneration &&
        airgapEnabled === params.enabled &&
        airgapSyncState === "synced"
      ) {
        return "noop";
      }
      return "apply";
    }
    if (
      airgapGeneration > 0 ||
      (params.requestStartEpoch !== undefined &&
        params.requestStartEpoch !== airgapLocalEpoch)
    ) {
      return "stale";
    }
    return "apply";
  }

  // Un-instanced caller: enforce monotonic generation / epoch fencing.
  if (gen !== undefined) {
    if (gen < airgapGeneration) {
      return "stale";
    }
    if (gen === airgapGeneration && airgapEnabled && !params.enabled) {
      return "stale";
    }
    if (
      gen === airgapGeneration &&
      airgapEnabled === params.enabled &&
      airgapSyncState === "synced"
    ) {
      return "noop";
    }
    return "apply";
  }
  if (
    airgapGeneration > 0 ||
    (params.requestStartEpoch !== undefined &&
      params.requestStartEpoch !== airgapLocalEpoch)
  ) {
    return "stale";
  }
  return "apply";
}

/**
 * Applies an asynchronous TeamHub Air-Gapped Mode sync response with boot
 * instanceId + monotonic generation/epoch fencing so delayed older responses
 * can never overwrite a newer Air-Gapped Mode activation, while TeamHub
 * restarts cleanly establish a new instance generation baseline.
 */
export function syncNodeAirgapState(input: NodeAirgapSyncInput): boolean {
  refreshAirgapFromDiskIfChanged();
  const decision = evaluateAirgapTransition(input);
  if (decision === "stale") {
    return false;
  }
  if (decision === "noop") {
    return true;
  }
  const gen = normalizeAirgapGeneration(input.generation);
  const instanceId = normalizeAirgapInstanceId(input.instanceId);
  setNodeAirgapEnabled(input.enabled, input.source ?? "teamhub-sync", false, {
    ...(gen !== undefined ? { generation: gen } : {}),
    ...(instanceId ? { instanceId } : {}),
  });
  return true;
}

export function setNodeAirgapEnabled(
  enabled: boolean,
  source = "runtime",
  persist = false,
  options?: NodeAirgapUpdateOptions,
): NodeAirgapSnapshot {
  const gen = normalizeAirgapGeneration(options?.generation);
  const incomingInstance = normalizeAirgapInstanceId(options?.instanceId);
  if (gen !== undefined || incomingInstance !== undefined) {
    const decision = evaluateAirgapTransition({
      enabled,
      ...(gen !== undefined ? { generation: gen } : {}),
      ...(incomingInstance ? { instanceId: incomingInstance } : {}),
    });
    if (decision === "stale") {
      return getNodeAirgapSnapshot();
    }
    if (incomingInstance !== undefined) {
      if (
        airgapInstanceId !== undefined &&
        airgapInstanceId !== incomingInstance
      ) {
        retireAirgapInstanceId(airgapInstanceId);
        airgapGeneration = gen ?? 0;
      } else if (gen !== undefined) {
        airgapGeneration = gen;
      }
      airgapInstanceId = incomingInstance;
    } else if (gen !== undefined) {
      airgapGeneration = gen;
    }
  }
  const now = new Date().toISOString();
  const cleanSource = source.trim() || "runtime";
  if (persist && stateFilePath) {
    writeAirgapStateFileAtomicSync(stateFilePath, {
      version: 1,
      enabled,
      updatedAt: now,
      source: cleanSource,
    });
    lastDiskStamp = readDiskStamp(stateFilePath);
  }
  const prevEffective = airgapEnabled || airgapSyncState !== "synced";
  const changed = airgapEnabled !== enabled;
  airgapEnabled = enabled;
  airgapLocalEpoch += 1;
  airgapSyncState = "synced";
  airgapUpdatedAt = now;
  airgapSource = cleanSource;
  if (enabled) {
    evictIdlePools();
  }
  const nextEffective = airgapEnabled || airgapSyncState !== "synced";
  if (changed || prevEffective !== nextEffective) {
    notifyAirgapListeners();
  }
  return getNodeAirgapSnapshot();
}

export function onNodeAirgapChange(
  listener: (enabled: boolean) => void,
): () => void {
  airgapListeners.add(listener);
  ensureDiskWatcher();
  return () => {
    airgapListeners.delete(listener);
    if (airgapListeners.size === 0) {
      stopDiskWatcher();
    }
  };
}

export function isNodeModuleDisabled(moduleId: string): boolean {
  return disabledModules.has(moduleId);
}

export function getNodeDisabledModules(): readonly string[] {
  return [...disabledModules].sort();
}

export function setNodeDisabledModules(
  ids: readonly string[],
): NodeRuntimeModulesSnapshot {
  disabledModules.clear();
  for (const raw of ids) {
    const clean = raw.trim();
    if (clean) disabledModules.add(clean);
  }
  const snapshot = new Set(disabledModules);
  for (const listener of moduleListeners) {
    try {
      listener(snapshot);
    } catch {
      // Listeners must not break module synchronization.
    }
  }
  return { disabled_ids: getNodeDisabledModules() };
}

export function onNodeModulesChange(
  listener: (disabled: ReadonlySet<string>) => void,
): () => void {
  moduleListeners.add(listener);
  return () => {
    moduleListeners.delete(listener);
  };
}

/** Test-only reset helper for deterministic unit/adversarial tests. */
export function resetNodeAirgapForTest(): void {
  airgapEnabled = false;
  airgapInstanceId = undefined;
  retiredAirgapInstanceIds.clear();
  airgapGeneration = 0;
  airgapLocalEpoch = 0;
  airgapSyncState = "synced";
  airgapUpdatedAt = "";
  airgapSource = "default";
  stateFilePath = undefined;
  lastDiskStamp = undefined;
  stopDiskWatcher();
  ledger.clear();
  activityEvents.length = 0;
  activitySeq = 0;
  disabledModules.clear();
  airgapListeners.clear();
  moduleListeners.clear();
  evictIdlePools();
  if (baseDispatcher) {
    setGlobalDispatcher(baseDispatcher);
    guardInstalled = false;
    baseDispatcher = undefined;
  }
}

function errorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return Response.json(
    {
      error: {
        code,
        message,
        request_id: `request_${randomBytes(16).toString("hex")}`,
      },
    },
    { status },
  );
}

export interface MountNodeAirgapRoutesOptions {
  readonly http: HttpHost;
  readonly logger: JsonLogger;
  readonly environment?: NodeJS.ProcessEnv;
}

/**
 * Mounts `/internal/v1/local/airgap` and `/internal/v1/local/runtime-modules`
 * on Node Services' shared `HttpHost`, authenticated by the
 * `node-services-internal` bearer credential.
 */
export function mountNodeAirgapRoutes(
  options: MountNodeAirgapRoutesOptions,
): () => void {
  const env = options.environment ?? process.env;
  const credential = serviceCredential("node-services-internal", env);

  const handleRequest = async (request: Request): Promise<Response> => {
    if (
      !credential ||
      !hasBearerToken(
        request.headers.get("authorization") ?? undefined,
        credential,
      )
    ) {
      return errorResponse(401, "UNAUTHENTICATED", "Unauthorized");
    }

    const pathname = new URL(request.url).pathname;

    if (pathname === AIRGAP_PREFIX && request.method === "GET") {
      return Response.json(getNodeAirgapSnapshot());
    }

    if (pathname === AIRGAP_PREFIX && request.method === "PUT") {
      const bytes = await readBodyWithLimit(request, MAX_JSON_BODY_BYTES);
      if (!bytes) {
        return errorResponse(
          413,
          "PAYLOAD_TOO_LARGE",
          "Request body too large",
        );
      }
      let body: unknown;
      try {
        body = JSON.parse(textDecoder.decode(bytes));
      } catch {
        return errorResponse(400, "INVALID_REQUEST", "Invalid JSON body");
      }
      if (!isRecord(body) || typeof body.enabled !== "boolean") {
        return errorResponse(
          400,
          "INVALID_REQUEST",
          "enabled boolean is required",
        );
      }
      const source =
        typeof body.source === "string" && body.source.trim()
          ? body.source.trim()
          : "teamhub";
      const generation =
        typeof body.generation === "number" &&
        Number.isSafeInteger(body.generation) &&
        body.generation >= 1
          ? body.generation
          : undefined;
      const instanceId =
        typeof body.instance_id === "string" && body.instance_id.trim()
          ? body.instance_id.trim()
          : undefined;
      const updateOpts =
        generation !== undefined || instanceId !== undefined
          ? {
              ...(generation !== undefined ? { generation } : {}),
              ...(instanceId !== undefined ? { instanceId } : {}),
            }
          : undefined;
      const snapshot = setNodeAirgapEnabled(
        body.enabled,
        source,
        false,
        updateOpts,
      );
      options.logger.log("info", "airgap.state_updated", {
        enabled: snapshot.enabled,
        ...(snapshot.instance_id ? { instance_id: snapshot.instance_id } : {}),
        generation: snapshot.generation,
        source: snapshot.source,
      });
      return Response.json(snapshot);
    }

    if (pathname === AIRGAP_CLEAR_PATH && request.method === "POST") {
      clearNodeAirgapLedger();
      return Response.json({ cleared: true });
    }

    if (pathname === RUNTIME_MODULES_PREFIX && request.method === "GET") {
      return Response.json({ disabled_ids: getNodeDisabledModules() });
    }

    if (pathname === RUNTIME_MODULES_PREFIX && request.method === "PUT") {
      const bytes = await readBodyWithLimit(request, MAX_JSON_BODY_BYTES);
      if (!bytes) {
        return errorResponse(
          413,
          "PAYLOAD_TOO_LARGE",
          "Request body too large",
        );
      }
      let body: unknown;
      try {
        body = JSON.parse(textDecoder.decode(bytes));
      } catch {
        return errorResponse(400, "INVALID_REQUEST", "Invalid JSON body");
      }
      if (
        !isRecord(body) ||
        !Array.isArray(body.disabled_ids) ||
        !body.disabled_ids.every((id) => typeof id === "string")
      ) {
        return errorResponse(
          400,
          "INVALID_REQUEST",
          "disabled_ids string array is required",
        );
      }
      const snapshot = setNodeDisabledModules(body.disabled_ids);
      options.logger.log("info", "runtime_modules.state_updated", {
        disabled_count: snapshot.disabled_ids.length,
      });
      return Response.json(snapshot);
    }

    return errorResponse(404, "NOT_FOUND", "Airgap route not found");
  };

  return options.http.mount({
    prefixes: [AIRGAP_PREFIX, RUNTIME_MODULES_PREFIX],
    fetch: handleRequest,
  });
}
