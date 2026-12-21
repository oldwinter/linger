import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { loadInstance } from "@linger/local-installation/instance";
import { inspectNativeProcess } from "@linger/local-installation/native-process";

import { LOCAL_INSTANCE } from "./modules.js";

export interface RestartCoreServiceProof {
  readonly launchedPid?: number;
  readonly instanceId?: string;
  readonly startedAtMs?: number;
  readonly bootToken?: string;
}

export interface CoreServiceInspectionResult {
  readonly running: boolean;
  readonly state?: "running" | "stopped" | "unknown";
  readonly reason?: string;
  readonly pid?: number;
  readonly processStartedAtMs?: number;
}

export interface RestartCoreServiceOptions {
  readonly signal?: AbortSignal;
  readonly healthTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly preProbeAttempts?: number;
  readonly preProbeDelayMs?: number;
  readonly targetRelease?: string;
  readonly fetchImpl?: typeof fetch;
  readonly loadInstanceImpl?: typeof loadInstance;
  readonly now?: () => number;
  readonly readRecordFile?: (filePath: string) => Promise<string>;
  readonly inspectNative?: typeof inspectNativeProcess;
  readonly readProcessStartTimeMs?: (
    pid: number,
  ) => Promise<number | undefined>;
  readonly isPidConfirmedGone?: (pid: number) => boolean;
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
  activeHome?(): Promise<string>;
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
const LINUX_USER_HZ = 100;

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
      readonly processStartedAtMs?: number;
    }
  | { readonly state: "stopped" }
  | { readonly state: "unknown"; readonly reason: string };

function defaultIsPidConfirmedGone(pid: number): boolean {
  if (!isValidPositivePid(pid)) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
  }
}

async function readLinuxProcessStartTimeMs(
  pid: number,
): Promise<number | undefined> {
  try {
    const [statRaw, procStatRaw] = await Promise.all([
      readFile(`/proc/${String(pid)}/stat`, "utf8"),
      readFile("/proc/stat", "utf8"),
    ]);
    const closeParen = statRaw.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    const fields = statRaw.slice(closeParen + 2).split(" ");
    const startTicksRaw = fields[19];
    if (!startTicksRaw || !/^\d+$/.test(startTicksRaw)) return undefined;
    const btimeMatch = /^btime\s+(\d+)$/m.exec(procStatRaw);
    if (!btimeMatch?.[1]) return undefined;
    const btimeSec = Number(btimeMatch[1]);
    const startTicks = Number(startTicksRaw);
    if (!Number.isFinite(btimeSec) || !Number.isFinite(startTicks)) {
      return undefined;
    }
    const ms =
      btimeSec * 1_000 + Math.floor((startTicks / LINUX_USER_HZ) * 1_000);
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  } catch {
    return undefined;
  }
}

function readPosixPsProcessStartTimeMs(
  pid: number,
): Promise<number | undefined> {
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-o", "lstart=", "-p", String(pid)],
      {
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
        timeout: 2_000,
        windowsHide: true,
      },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        const trimmed = stdout.trim();
        if (!trimmed) {
          resolve(undefined);
          return;
        }
        const parsedMs = Date.parse(trimmed);
        resolve(
          Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : undefined,
        );
      },
    );
  });
}

/**
 * Queries the real OS-level start timestamp (epoch ms) for `pid`.
 * Never uses any record file's `stat().mtimeMs`.
 */
export async function defaultReadOsProcessStartTimeMs(
  pid: number,
): Promise<number | undefined> {
  if (!isValidPositivePid(pid) || process.platform === "win32") {
    return undefined;
  }
  if (process.platform === "linux") {
    const fromProc = await readLinuxProcessStartTimeMs(pid);
    if (fromProc !== undefined) {
      return fromProc;
    }
  }
  return readPosixPsProcessStartTimeMs(pid);
}

type ServicePortProbeStatus = "listening" | "not_listening" | "unknown";

function isConnectionRefusedError(
  err: unknown,
  seen = new Set<unknown>(),
  depth = 0,
): boolean {
  if (!err || typeof err !== "object" || depth > 6 || seen.has(err)) {
    return false;
  }
  seen.add(err);
  const record = err as {
    readonly code?: unknown;
    readonly cause?: unknown;
    readonly errors?: unknown;
  };
  if (record.code === "ECONNREFUSED") {
    return true;
  }
  if (Array.isArray(record.errors)) {
    return (
      record.errors.length > 0 &&
      record.errors.every((nested) =>
        isConnectionRefusedError(nested, seen, depth + 1),
      )
    );
  }
  if (record.cause !== undefined) {
    return isConnectionRefusedError(record.cause, seen, depth + 1);
  }
  return false;
}

async function probeServicePortStatus(
  readyPort: number | undefined,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<ServicePortProbeStatus> {
  if (
    typeof readyPort !== "number" ||
    !Number.isSafeInteger(readyPort) ||
    readyPort <= 0
  ) {
    // Missing or unreadable port cannot prove no process is listening.
    return "unknown";
  }
  const probeController = new AbortController();
  const onAbort = () => probeController.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const probeTimer = setTimeout(() => probeController.abort(), 500);
  try {
    await fetchImpl(`http://127.0.0.1:${String(readyPort)}/readyz`, {
      signal: probeController.signal,
      redirect: "manual",
    });
    // Any HTTP response proves a live listener is still serving on readyPort.
    return "listening";
  } catch (err) {
    if (probeController.signal.aborted) {
      return "unknown";
    }
    // Only explicit connection refusal proves nothing is listening on readyPort;
    // timeouts, resets, permission errors, and unknown failures stay "unknown".
    return isConnectionRefusedError(err) ? "not_listening" : "unknown";
  } finally {
    clearTimeout(probeTimer);
    signal?.removeEventListener("abort", onAbort);
  }
}

interface DefaultInspectDeps {
  readonly readRecordFile: (filePath: string) => Promise<string>;
  readonly inspectNative: typeof inspectNativeProcess;
  readonly readProcessStartTimeMs: (pid: number) => Promise<number | undefined>;
  readonly isPidConfirmedGone: (pid: number) => boolean;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
}

async function defaultInspectCoreService(
  instanceRoot: string,
  serviceId: "teamhub" | "node-services",
  readyPort: number | undefined,
  deps: DefaultInspectDeps,
): Promise<CoreServiceInspectionResult> {
  const recordPath = path.join(
    instanceRoot,
    "native",
    "processes",
    `${serviceId}.json`,
  );

  let rawRecord: string;
  try {
    rawRecord = await deps.readRecordFile(recordPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      // Only classify as stopped when the record file is explicitly ENOENT AND
      // probing the service port positively confirms not_listening (ECONNREFUSED).
      // Listening or unknown (timeout/probe error/missing port) MUST stay unknown.
      const portStatus = await probeServicePortStatus(
        readyPort,
        deps.fetchImpl,
        deps.signal,
      );
      if (portStatus === "not_listening") {
        return { running: false, state: "stopped" };
      }
      return {
        running: false,
        state: "unknown",
        reason:
          portStatus === "listening"
            ? "service record missing (ENOENT) while service port is still responding"
            : "service record missing (ENOENT) and service port could not be confirmed not listening",
      };
    }
    return {
      running: false,
      state: "unknown",
      reason:
        err instanceof Error
          ? `service record read failed: ${err.message}`
          : "service record read failed",
    };
  }

  if (rawRecord.trim().length === 0) {
    return {
      running: false,
      state: "unknown",
      reason: "service record file is empty",
    };
  }

  let parsedRecord: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawRecord);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return {
        running: false,
        state: "unknown",
        reason: "service record JSON is not an object",
      };
    }
    parsedRecord = value as Record<string, unknown>;
  } catch {
    return {
      running: false,
      state: "unknown",
      reason: "service record JSON is corrupted",
    };
  }

  const recordPid = parsedRecord.pid;
  if (
    parsedRecord.schemaVersion !== 1 ||
    parsedRecord.name !== serviceId ||
    !isValidPositivePid(recordPid) ||
    recordPid < 2 ||
    typeof parsedRecord.birth !== "string" ||
    parsedRecord.birth.trim().length === 0
  ) {
    return {
      running: false,
      state: "unknown",
      reason: "service record contains invalid fields",
    };
  }

  let inspected: { readonly running: boolean; readonly pid?: number };
  try {
    inspected = await deps.inspectNative(instanceRoot, serviceId);
  } catch (err) {
    return {
      running: false,
      state: "unknown",
      reason:
        err instanceof Error
          ? `native process inspection failed: ${err.message}`
          : "native process inspection failed",
    };
  }

  if (!inspected || typeof inspected.running !== "boolean") {
    return {
      running: false,
      state: "unknown",
      reason: "native process inspection returned invalid status",
    };
  }

  if (inspected.running) {
    if (!isValidPositivePid(inspected.pid)) {
      return {
        running: false,
        state: "unknown",
        reason: "service reported running without a valid positive PID",
      };
    }
    const processStartedAtMs = await deps
      .readProcessStartTimeMs(inspected.pid)
      .catch(() => undefined);
    return {
      running: true,
      state: "running",
      pid: inspected.pid,
      ...(typeof processStartedAtMs === "number" &&
      Number.isFinite(processStartedAtMs) &&
      processStartedAtMs > 0
        ? { processStartedAtMs }
        : {}),
    };
  }

  // Record file exists on disk with a valid PID, yet inspectNative reported
  // running=false (e.g. a transient ps/proc read failure inside
  // inspectNativeProcess). Never treat as stopped unless the recorded PID is
  // positively confirmed gone (ESRCH) AND no live listener occupies readyPort.
  if (
    deps.isPidConfirmedGone(recordPid) &&
    (await probeServicePortStatus(readyPort, deps.fetchImpl, deps.signal)) ===
      "not_listening"
  ) {
    return { running: false, state: "stopped" };
  }
  return {
    running: false,
    state: "unknown",
    reason:
      "existing service record could not be confirmed stopped while process or port remained active",
  };
}

async function inspectCoreServiceState(
  inspectService: NonNullable<RestartCoreServiceOptions["inspectService"]>,
  instanceRoot: string,
  serviceId: "teamhub" | "node-services",
  readProcessStartTimeMs?: (pid: number) => Promise<number | undefined>,
): Promise<CoreServiceInspectState> {
  try {
    const inspected = await inspectService(instanceRoot, serviceId);
    if (!inspected || typeof inspected.running !== "boolean") {
      return {
        state: "unknown",
        reason: "service inspection returned invalid status",
      };
    }
    if (inspected.state === "unknown") {
      return {
        state: "unknown",
        reason: inspected.reason ?? "service inspection returned unknown",
      };
    }
    if (!inspected.running) {
      if (inspected.state === "stopped") {
        return { state: "stopped" };
      }
      // If a custom inspector returned running=false alongside an existing PID
      // without explicitly proving stopped, treat as unknown rather than cold start.
      if (inspected.pid !== undefined) {
        return {
          state: "unknown",
          reason:
            inspected.reason ??
            "service record exists with PID but stopped state was not confirmed",
        };
      }
      return { state: "stopped" };
    }
    if (isValidPositivePid(inspected.pid)) {
      let processStartedAtMs =
        typeof inspected.processStartedAtMs === "number" &&
        Number.isFinite(inspected.processStartedAtMs) &&
        inspected.processStartedAtMs > 0
          ? inspected.processStartedAtMs
          : undefined;
      if (processStartedAtMs === undefined && readProcessStartTimeMs) {
        const measured = await readProcessStartTimeMs(inspected.pid).catch(
          () => undefined,
        );
        if (
          typeof measured === "number" &&
          Number.isFinite(measured) &&
          measured > 0
        ) {
          processStartedAtMs = measured;
        }
      }
      return {
        state: "running",
        pid: inspected.pid,
        ...(processStartedAtMs !== undefined ? { processStartedAtMs } : {}),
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
  readProcessStartTimeMs?: (pid: number) => Promise<number | undefined>,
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
      readProcessStartTimeMs,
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
  // Proof A: strict PID match against the explicitly named launchedPid reported
  // by this restart execution (never accept generic proof.pid aliases).
  const launchedPid = restartProof?.launchedPid;
  if (isValidPositivePid(launchedPid) && postState.pid === launchedPid) {
    return true;
  }
  // Proof B: real OS-level process start time strictly later than restart start.
  if (
    postState.processStartedAtMs !== undefined &&
    postState.processStartedAtMs > restartStartedAtMs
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
  const loadInstanceImpl = options?.loadInstanceImpl ?? loadInstance;
  const defaultDeps: DefaultInspectDeps = {
    readRecordFile:
      options?.readRecordFile ?? ((filePath) => readFile(filePath, "utf8")),
    inspectNative: options?.inspectNative ?? inspectNativeProcess,
    readProcessStartTimeMs:
      options?.readProcessStartTimeMs ?? defaultReadOsProcessStartTimeMs,
    isPidConfirmedGone:
      options?.isPidConfirmedGone ?? defaultIsPidConfirmedGone,
    fetchImpl,
    ...(signal ? { signal } : {}),
  };
  const makeInspector = (
    readyPort: number | undefined,
  ): NonNullable<RestartCoreServiceOptions["inspectService"]> =>
    options?.inspectService ??
    ((root, svc) =>
      defaultInspectCoreService(root, svc, readyPort, defaultDeps));
  const customProcessStartReader = options?.inspectService
    ? options.readProcessStartTimeMs
    : undefined;
  const installHome = await resolveInstalledHome(host.home);

  const releaseRecovery = await host.suspendRecovery(
    "resource_manager_restart",
  );
  try {
    // Capture the pre-restart tri-state with bounded short retries so transient
    // probe errors can resolve into an authoritative baseline. Never equate a
    // persistently unknown pre-restart baseline with stopped.
    const preInstance = await loadInstanceImpl({
      name: LOCAL_INSTANCE,
      home: installHome,
    }).catch(() => undefined);
    const preInstanceRoot =
      preInstance?.root ?? path.join(installHome, "instances", LOCAL_INSTANCE);
    const preReadyPort =
      serviceId === "teamhub"
        ? preInstance?.source?.ports?.teamhub
        : preInstance?.source?.ports?.nodeServices;
    const preState = await capturePreRestartCoreServiceBaseline(
      makeInspector(preReadyPort),
      preInstanceRoot,
      serviceId,
      preProbeAttempts,
      preProbeDelayMs,
      signal,
      customProcessStartReader,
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
      const instance = await loadInstanceImpl({
        name: LOCAL_INSTANCE,
        home: installHome,
      }).catch(() => undefined);
      const instanceRoot =
        instance?.root ?? path.join(installHome, "instances", LOCAL_INSTANCE);
      const ports = instance?.source?.ports;
      const readyPort =
        serviceId === "teamhub" ? ports?.teamhub : ports?.nodeServices;

      const postState = await inspectCoreServiceState(
        makeInspector(readyPort),
        instanceRoot,
        serviceId,
        customProcessStartReader,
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
              { signal: probeController.signal, redirect: "manual" },
            );
            endpointReady =
              res.status >= 200 && res.status < 300 && !res.redirected;
            if (!endpointReady) {
              lastReason =
                res.status >= 300 && res.status < 400
                  ? `${readyPath} redirected with HTTP ${String(res.status)}`
                  : res.redirected
                    ? `${readyPath} unexpectedly redirected`
                    : `${readyPath} returned HTTP ${String(res.status)}`;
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
