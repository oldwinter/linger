import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";

import { isRecord } from "@linger/service-kit";
import {
  AIRGAP_ERROR_CODE,
  AirgapBlockedError,
  AirgapBlockLedger,
  isAirgapEnvEnabled,
  isAirgapPermittedUrl,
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

import { readBodyWithLimit, type HttpHost } from "./http-host.js";

const AIRGAP_PREFIX = "/internal/v1/local/airgap";
const AIRGAP_CLEAR_PATH = "/internal/v1/local/airgap/clear";
const RUNTIME_MODULES_PREFIX = "/internal/v1/local/runtime-modules";
const MAX_JSON_BODY_BYTES = 16 * 1024;
const textDecoder = new TextDecoder();

export interface NodeAirgapSnapshot {
  readonly enabled: boolean;
  readonly updated_at: string;
  readonly source: string;
  readonly blocked_count: number;
  readonly events: readonly AirgapBlockEvent[];
}

export interface NodeRuntimeModulesSnapshot {
  readonly disabled_ids: readonly string[];
}

let airgapEnabled = false;
let airgapUpdatedAt = "";
let airgapSource = "default";
let stateFilePath: string | undefined;
let guardInstalled = false;
let baseDispatcher: Dispatcher | undefined;
let loopbackAgent: Agent | undefined;

const ledger = new AirgapBlockLedger();
const airgapListeners = new Set<(enabled: boolean) => void>();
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
 * queries when Air-Gapped Mode is enabled.
 */
export function installNodeAirgapGlobalGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;
  const original = getGlobalDispatcher();
  baseDispatcher = original;
  const guarded = original.compose((dispatch) => (options, handler) => {
    if (!airgapEnabled) {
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

/** Initializes Node Services Air-Gapped Mode from env or `<LINGER_HOME>/airgap-state.json`. */
export function initNodeAirgapFromEnvOrFile(
  env: NodeJS.ProcessEnv = process.env,
): NodeAirgapSnapshot {
  installNodeAirgapGlobalGuard();
  const resolvedPath = airgapStatePathForHome(resolveDefaultLingerHome(env));
  stateFilePath = resolvedPath;

  if (isAirgapEnvEnabled(env)) {
    airgapEnabled = true;
    airgapSource = "env";
    airgapUpdatedAt = new Date().toISOString();
    evictIdlePools();
    return getNodeAirgapSnapshot();
  }

  const disk = readAirgapStateFileSync(resolvedPath);
  if (disk) {
    airgapEnabled = disk.enabled;
    airgapSource = disk.source ?? "file";
    airgapUpdatedAt = disk.updatedAt ?? "";
    if (disk.enabled) {
      evictIdlePools();
    }
  }
  return getNodeAirgapSnapshot();
}

export function isNodeAirgapEnabled(): boolean {
  return airgapEnabled;
}

export function recordNodeAirgapBlocked(
  source: string,
  kind: string,
  targetUrlOrHost: string,
): AirgapBlockEvent {
  return ledger.record(source, kind, targetUrlOrHost);
}

export function clearNodeAirgapLedger(): void {
  ledger.clear();
}

export function getNodeAirgapSnapshot(): NodeAirgapSnapshot {
  return {
    enabled: airgapEnabled,
    updated_at: airgapUpdatedAt,
    source: airgapSource,
    blocked_count: ledger.count,
    events: ledger.snapshot(),
  };
}

export function setNodeAirgapEnabled(
  enabled: boolean,
  source = "runtime",
  persist = false,
): NodeAirgapSnapshot {
  const now = new Date().toISOString();
  const cleanSource = source.trim() || "runtime";
  if (persist && stateFilePath) {
    writeAirgapStateFileAtomicSync(stateFilePath, {
      version: 1,
      enabled,
      updatedAt: now,
      source: cleanSource,
    });
  }
  const changed = airgapEnabled !== enabled;
  airgapEnabled = enabled;
  airgapUpdatedAt = now;
  airgapSource = cleanSource;
  if (enabled) {
    evictIdlePools();
  }
  if (changed) {
    for (const listener of airgapListeners) {
      try {
        listener(enabled);
      } catch {
        // Listeners must not break atomic airgap transitions.
      }
    }
  }
  return getNodeAirgapSnapshot();
}

export function onNodeAirgapChange(
  listener: (enabled: boolean) => void,
): () => void {
  airgapListeners.add(listener);
  return () => {
    airgapListeners.delete(listener);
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
  airgapUpdatedAt = "";
  airgapSource = "default";
  stateFilePath = undefined;
  ledger.clear();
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
      const snapshot = setNodeAirgapEnabled(body.enabled, source, false);
      options.logger.log("info", "airgap.state_updated", {
        enabled: snapshot.enabled,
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
