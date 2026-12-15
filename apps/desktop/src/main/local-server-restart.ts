import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { loadInstance } from "@linger/local-installation/instance";
import { inspectNativeProcess } from "@linger/local-installation/native-process";

import { LOCAL_INSTANCE } from "./modules.js";

export interface RestartCoreServiceOptions {
  readonly signal?: AbortSignal;
  readonly healthTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly targetRelease?: string;
  readonly fetchImpl?: typeof fetch;
  readonly inspectService?: (
    root: string,
    service: "teamhub" | "node-services",
  ) => Promise<{ readonly running: boolean; readonly pid?: number }>;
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
  ): Promise<void>;
}

const VALID_RELEASE_VERSION = /^[A-Za-z0-9._+-]{1,64}$/;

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
  | { readonly state: "running"; readonly pid: number }
  | { readonly state: "stopped" }
  | { readonly state: "unknown"; readonly reason: string };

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
    if (
      typeof inspected.pid === "number" &&
      Number.isSafeInteger(inspected.pid) &&
      inspected.pid > 1
    ) {
      return { state: "running", pid: inspected.pid };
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

/**
 * Restarts a single allowlisted local core service (`teamhub` or
 * `node-services`) in place via `LocalServerModule.switchRelease` and waits
 * until the process is running and its loopback health probe responds OK.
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
  const healthTimeoutMs = options?.healthTimeoutMs ?? 20_000;
  const pollIntervalMs = Math.max(25, options?.pollIntervalMs ?? 250);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const inspectService = options?.inspectService ?? inspectNativeProcess;
  const installHome = await resolveInstalledHome(host.home);

  const releaseRecovery = await host.suspendRecovery(
    "resource_manager_restart",
  );
  try {
    // Capture the pre-restart tri-state (running with valid positive PID,
    // explicitly stopped, or unknown/probe error) so probe failures or missing
    // PIDs are never misclassified as an already-rotated replacement.
    const preInstance = await loadInstance({
      name: LOCAL_INSTANCE,
      home: installHome,
    }).catch(() => undefined);
    const preInstanceRoot =
      preInstance?.root ?? path.join(installHome, "instances", LOCAL_INSTANCE);
    const preState = await inspectCoreServiceState(
      inspectService,
      preInstanceRoot,
      serviceId,
    );

    const targetRelease = await resolveRestartTargetRelease(
      installHome,
      options?.targetRelease,
    );
    await host.switchRelease(targetRelease, {
      services: [serviceId],
      ...(signal ? { signal } : {}),
    });

    // Both TeamHub and node-services expose /readyz (DB & dependency readiness);
    // never fall back to /healthz or treat a missing port or missing PID as ready.
    const readyPath = "/readyz";
    const deadline = Date.now() + healthTimeoutMs;
    let lastReason = "service did not report running";

    while (Date.now() < deadline) {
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
      const instanceRefreshed =
        postState.state === "running" &&
        (preState.state !== "running" || postState.pid !== preState.pid);

      let endpointReady = false;
      if (postState.state === "stopped") {
        lastReason = "service process is not running";
      } else if (postState.state === "unknown") {
        lastReason = postState.reason;
      } else if (!instanceRefreshed) {
        lastReason = "waiting for replaced service PID";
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
