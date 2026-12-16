import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { loadInstance } from "@linger/local-installation/instance";
import { inspectNativeProcess } from "@linger/local-installation/native-process";

import { LOCAL_INSTANCE } from "./modules.js";

export interface RestartCoreServiceProof {
  readonly pid?: number;
  readonly instanceId?: string;
  readonly startedAtMs?: number;
  readonly bootToken?: string;
}

export interface CoreServiceInspectionResult {
  readonly running: boolean;
  readonly pid?: number;
  readonly startedAtMs?: number;
  readonly bootToken?: string;
}

export interface RestartCoreServiceOptions {
  readonly signal?: AbortSignal;
  readonly healthTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly preProbeAttempts?: number;
  readonly preProbeDelayMs?: number;
  readonly targetRelease?: string;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly inspectService?: (
    root: string,
    service: "teamhub" | "node-services",
  ) => Promise<CoreServiceInspectionResult>;
  readonly log?: {
    info(event: string, data: Record<string, unknown>): void;
  };
}

export interface RestartCoreServiceHost {
  readonly home: string;
  hasLocalInstance(): Promise<boolean>;
  suspendRecovery(reason: string): Promise<() => void>;
  switchRelease(
    appVersion: string,
    options: {
      readonly services: readonly ("teamhub" | "node-services")[];
      readonly signal?: AbortSignal;
    },
  ): Promise<void | RestartCoreServiceProof>;
}

const VALID_RELEASE_VERSION = /^[A-Za-z0-9._+-]{1,64}$/;
const DEFAULT_PRE_PROBE_ATTEMPTS = 3;

export function isValidPositivePid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function resolveRestartTargetRelease(
  home: string,
  explicitRelease?: string,
): Promise<string> {
  const trimmed = explicitRelease?.trim();
  if (trimmed && VALID_RELEASE_VERSION.test(trimmed)) {
    return trimmed;
  }
  try {
    const raw = await readFile(
      path.join(home, "state", "current.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as {
      appVersion?: unknown;
      activeVersion?: unknown;
    };
    const candidate =
      typeof parsed.appVersion === "string"
        ? parsed.appVersion
        : typeof parsed.activeVersion === "string"
          ? parsed.activeVersion
          : "";
    if (VALID_RELEASE_VERSION.test(candidate)) {
      return candidate;
    }
  } catch {
    // No V2 release pointer present; restart from the Shell baseline runtime.
  }
  return "baseline";
}

async function resolveInstalledHome(defaultHome: string): Promise<string> {
  try {
    const raw = await readFile(
      path.join(defaultHome, "desktop", "local-server.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { home?: unknown };
    if (typeof parsed.home === "string" && path.isAbsolute(parsed.home)) {
      return parsed.home;
    }
  } catch {
    // Fall back to host.home when no custom-location override is recorded.
  }
  return defaultHome;
}

type CoreServiceInspectState =
  | {
      readonly state: "running";
      readonly pid: number;
      readonly startedAtMs?: number;
      readonly bootToken?: string;
    }
  | { readonly state: "stopped" }
  | { readonly state: "unknown"; readonly reason: string };

async function defaultInspectCoreService(
  instanceRoot: string,
  serviceId: "teamhub" | "node-services",
): Promise<CoreServiceInspectionResult> {
  const inspected = await inspectNativeProcess(instanceRoot, serviceId);
  if (!inspected.running || !isValidPositivePid(inspected.pid)) {
    return inspected;
  }
  let startedAtMs: number | undefined;
  try {
    const recordPath = path.join(
      instanceRoot,
      "native",
      "processes",
      `${serviceId}.json`,
    );
    const info = await stat(recordPath);
    if (Number.isFinite(info.mtimeMs) && info.mtimeMs > 0) {
      startedAtMs = info.mtimeMs;
    }
  } catch {
    // Lease record mtime unavailable; proceed without startedAtMs proof.
  }
  return {
    running: inspected.running,
    pid: inspected.pid,
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  };
}

async function inspectCoreServiceState(
  inspectService: NonNullable<RestartCoreServiceOptions["inspectService"]>,
  instanceRoot: string,
  serviceId: "teamhub" | "node-services",
): Promise<CoreServiceInspectState> {
  try {
    const inspected = await inspectService(instanceRoot, serviceId);
    if (!inspected || typeof inspected.running !== "boolean") {
      return {
        state: "unknown",
        reason: "service inspection returned invalid status",
      };
    }
    if (!inspected.running) {
      return { state: "stopped" };
    }
    if (isValidPositivePid(inspected.pid)) {
      const startedAtMs =
        typeof inspected.startedAtMs === "number" &&
        Number.isFinite(inspected.startedAtMs) &&
        inspected.startedAtMs > 0
          ? inspected.startedAtMs
          : undefined;
      const bootToken =
        typeof inspected.bootToken === "string" &&
        inspected.bootToken.trim().length > 0
          ? inspected.bootToken.trim()
          : undefined;
      return {
        state: "running",
        pid: inspected.pid,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(bootToken ? { bootToken } : {}),
      };
    }
    return {
      state: "unknown",
      reason: "service reported running without a valid positive PID",
    };
  } catch (err) {
    return {
      state: "unknown",
      reason: err instanceof Error ? err.message : "service inspection failed",
    };
  }
}

async function capturePreRestartCoreServiceBaseline(
  inspectService: NonNullable<RestartCoreServiceOptions["inspectService"]>,
  instanceRoot: string,
  serviceId: "teamhub" | "node-services",
  maxAttempts: number,
  retryDelayMs: number,
  signal?: AbortSignal,
): Promise<CoreServiceInspectState> {
  let lastUnknown: CoreServiceInspectState = {
    state: "unknown",
    reason: "service inspection did not return a baseline",
  };
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    signal?.throwIfAborted();
    const state = await inspectCoreServiceState(
      inspectService,
      instanceRoot,
      serviceId,
    );
    if (state.state !== "unknown") {
      return state;
    }
    lastUnknown = state;
    if (attempt + 1 < maxAttempts) {
      await delay(retryDelayMs, undefined, ...(signal ? [{ signal }] : []));
    }
  }
  return lastUnknown;
}

function hasCredibleCoreServiceNewProcessProof(
  postState: Extract<CoreServiceInspectState, { readonly state: "running" }>,
  restartStartedAtMs: number,
  restartProof: RestartCoreServiceProof | undefined,
): boolean {
  if (
    isValidPositivePid(restartProof?.pid) &&
    postState.pid === restartProof.pid
  ) {
    return true;
  }
  const proofBootToken =
    typeof restartProof?.bootToken === "string"
      ? restartProof.bootToken.trim()
      : "";
  if (proofBootToken.length > 0 && postState.bootToken === proofBootToken) {
    return true;
  }
  if (
    postState.startedAtMs !== undefined &&
    postState.startedAtMs > restartStartedAtMs
  ) {
    return true;
  }
  return false;
}

/**
 * Restarts a single allowlisted local core service (`teamhub` or
 * `node-services`) in place via `LocalServerModule.switchRelease` and waits
 * until the process is running with a valid positive PID, verified replacement
 * or credible new-process proof, and its loopback `/readyz` probe responds OK.
 *
 * Never touches `WindowManager.setServer`, `config.serverUrl`, or
 * `config.localServer`, so users connected to a remote server stay on their
 * current server, and local same-origin users never hit `resume()`'s skip gate.
 */
export async function executeRestartCoreService(
  serviceId: "teamhub" | "node-services",
  host: RestartCoreServiceHost,
  options?: RestartCoreServiceOptions,
): Promise<void> {
  if (!(await host.hasLocalInstance())) {
    throw new Error("LingerX is not installed on this computer.");
  }
  const signal = options?.signal;
  const now = options?.now ?? Date.now;
  const healthTimeoutMs = options?.healthTimeoutMs ?? 20_000;
  const pollIntervalMs = Math.max(25, options?.pollIntervalMs ?? 250);
  const preProbeAttempts = Math.max(
    1,
    options?.preProbeAttempts ?? DEFAULT_PRE_PROBE_ATTEMPTS,
  );
  const preProbeDelayMs = Math.max(
    10,
    options?.preProbeDelayMs ?? Math.min(pollIntervalMs, 100),
  );
  const fetchImpl = options?.fetchImpl ?? fetch;
  const inspectService = options?.inspectService ?? defaultInspectCoreService;
  const installHome = await resolveInstalledHome(host.home);

  const releaseRecovery = await host.suspendRecovery(
    "resource_manager_restart",
  );
  try {
    // Capture the pre-restart tri-state with bounded short retries so transient
    // probe errors can resolve into an authoritative baseline. Never equate a
    // persistently unknown pre-restart baseline with stopped.
    const preInstance = await loadInstance({
      name: LOCAL_INSTANCE,
      home: installHome,
    }).catch(() => undefined);
    const preInstanceRoot =
      preInstance?.root ?? path.join(installHome, "instances", LOCAL_INSTANCE);
    const preState = await capturePreRestartCoreServiceBaseline(
      inspectService,
      preInstanceRoot,
      serviceId,
      preProbeAttempts,
      preProbeDelayMs,
      signal,
    );

    const targetRelease = await resolveRestartTargetRelease(
      installHome,
      options?.targetRelease,
    );
    const restartStartedAtMs = now();
    const restartProof =
      (await host.switchRelease(targetRelease, {
        services: [serviceId],
        ...(signal ? { signal } : {}),
      })) ?? undefined;

    // Both TeamHub and node-services expose /readyz (DB & dependency readiness);
    // never fall back to /healthz or treat a missing port or missing PID as ready.
    const readyPath = "/readyz";
    const deadline = now() + healthTimeoutMs;
    let lastReason = "service did not report running";

    while (now() < deadline) {
      signal?.throwIfAborted();
      const instance = await loadInstance({
        name: LOCAL_INSTANCE,
        home: installHome,
      }).catch(() => undefined);
      const instanceRoot =
        instance?.root ?? path.join(installHome, "instances", LOCAL_INSTANCE);
      const ports = instance?.source?.ports;
      const readyPort =
        serviceId === "teamhub" ? ports?.teamhub : ports?.nodeServices;

      const postState = await inspectCoreServiceState(
        inspectService,
        instanceRoot,
        serviceId,
      );
      const procRunningWithValidPid = postState.state === "running";
      let instanceRefreshed = false;
      if (postState.state === "running") {
        if (preState.state === "running") {
          instanceRefreshed = postState.pid !== preState.pid;
        } else if (preState.state === "stopped") {
          instanceRefreshed = true;
        } else {
          instanceRefreshed = hasCredibleCoreServiceNewProcessProof(
            postState,
            restartStartedAtMs,
            restartProof,
          );
        }
      }

      let endpointReady = false;
      if (postState.state === "stopped") {
        lastReason = "service process is not running";
      } else if (postState.state === "unknown") {
        lastReason = postState.reason;
      } else if (!instanceRefreshed) {
        lastReason =
          preState.state === "unknown"
            ? "restart_baseline_unverified: pre-restart state was unknown and restart produced no credible new-process proof"
            : "waiting for replaced service PID";
      } else if (
        typeof readyPort !== "number" ||
        !Number.isSafeInteger(readyPort) ||
        readyPort <= 0
      ) {
        lastReason = "service readiness port is missing";
      } else {
        try {
          const probeController = new AbortController();
          const probeTimer = setTimeout(() => probeController.abort(), 1_500);
          try {
            const res = await fetchImpl(
              `http://127.0.0.1:${String(readyPort)}${readyPath}`,
              { signal: probeController.signal },
            );
            endpointReady = res.ok;
            if (!endpointReady) {
              lastReason = `${readyPath} returned HTTP ${String(res.status)}`;
            }
          } finally {
            clearTimeout(probeTimer);
          }
        } catch (probeErr) {
          endpointReady = false;
          lastReason =
            probeErr instanceof Error ? probeErr.message : "probe failed";
        }
      }

      if (procRunningWithValidPid && instanceRefreshed && endpointReady) {
        options?.log?.info("local_server.core_service_restarted", {
          serviceId,
          targetRelease,
          pid: postState.pid,
          preRestartState: preState.state,
        });
        return;
      }
      await delay(pollIntervalMs, undefined, ...(signal ? [{ signal }] : []));
    }

    throw new Error(
      `Timed out waiting for ${serviceId} to become ready after restart (${lastReason})`,
    );
  } finally {
    releaseRecovery();
  }
}
