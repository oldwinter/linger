import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { loadInstance } from "@linger/local-installation/instance";
import { inspectNativeProcesses } from "@linger/local-installation/native-process";

import {
  ALLOWED_RESTART_CORE_SERVICES,
  type DesktopCoreServiceRestartId,
  type DesktopResourceActionFailure,
  type DesktopResourceActionRequest,
  type DesktopResourceActionResult,
  type DesktopResourceCategory,
  type DesktopResourceCoreService,
  type DesktopResourceExportResult,
  type DesktopResourceGroupSummary,
  type DesktopResourceHealth,
  type DesktopResourceModelEntry,
  type DesktopResourceOwnershipSource,
  type DesktopResourcePolicy,
  type DesktopResourcePressure,
  type DesktopResourceProcessNode,
  type DesktopResourceRole,
  type DesktopResourceSnapshot,
  type DesktopResourceTaskEntry,
} from "../shared/resource-manager-api.js";
import { redactDiagnosticValue } from "./diagnostics.js";
import {
  defaultReadOsProcessStartTimeMs,
  isValidPositivePid,
  type RestartCoreServiceProof,
} from "./local-server-restart.js";
import type { DaemonControlRequester } from "./local-vaults.js";
import { LOCAL_INSTANCE } from "./modules.js";
import {
  DEFAULT_POLICY,
  asLoadAvg,
  asNonNeg,
  asPressure,
  asStartTimeNsString,
  classifyElectronMetric,
  electronMetricBytes,
  indexProcessNodesByPid,
  mapPolicyFromDaemon,
  mapPolicyToDaemon,
  mapProcessNode,
  type ElectronProcessMetricLike,
  type RawDaemonHealth,
  type RawDaemonPIDMetric,
  type RawDaemonPolicy,
  type RawDaemonSnapshot,
} from "./resource-manager-wire.js";

export { asStartTimeNsString, type ElectronProcessMetricLike };

const NATIVE_SERVICES = [
  "postgres",
  "teamhub",
  "node-services",
  "web",
  "livekit",
  "rustxng",
] as const;
const RESTARTABLE_LOCAL_SERVICES = new Set<string>([
  "node-services",
  "teamhub",
]);

const NATIVE_SERVICE_META: Readonly<
  Record<
    (typeof NATIVE_SERVICES)[number],
    {
      readonly binaryName: string;
      readonly label: string;
      readonly labelKey: string;
    }
  >
> = {
  postgres: {
    binaryName: "postgres",
    label: "postgres",
    labelKey: "core_service.postgres",
  },
  teamhub: {
    binaryName: "teamhub",
    label: "teamhub",
    labelKey: "core_service.teamhub",
  },
  "node-services": {
    binaryName: "node",
    label: "node-services",
    labelKey: "core_service.node_services",
  },
  web: {
    binaryName: "node",
    label: "web",
    labelKey: "core_service.web",
  },
  livekit: {
    binaryName: "livekit-server",
    label: "livekit",
    labelKey: "core_service.livekit",
  },
  rustxng: {
    binaryName: "rustxng",
    label: "rustxng",
    labelKey: "core_service.rustxng",
  },
};

export interface NativeServiceMetric {
  readonly id: (typeof NATIVE_SERVICES)[number];
  readonly pid?: number;
  readonly running: boolean;
  readonly status?: "running" | "stopped" | "unknown";
  readonly inspectionError?: string;
  readonly memoryBytes?: number;
  readonly cpuPct?: number;
}

export interface ResourceManagerBridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
  readonly getAppMetrics: () => readonly ElectronProcessMetricLike[];
  readonly resolveLocalServerHome?: () => string | undefined;
  readonly resolveLocalServerInspectionError?: () => string | undefined;
  readonly resolveDiagnosticHomes?: () => readonly string[];
  readonly inspectLocalServices?: (
    home: string,
  ) => Promise<readonly NativeServiceMetric[]>;
  readonly restartCoreService?: (
    serviceId: DesktopCoreServiceRestartId,
  ) => Promise<void | RestartCoreServiceProof>;
  readonly daemonRestartReadyTimeoutMs?: number;
  readonly daemonRestartPollMs?: number;
  readonly daemonPreProbeAttempts?: number;
  readonly readProcessStartTimeMs?: (
    pid: number,
  ) => Promise<number | undefined>;
  readonly saveExportFile?: (
    defaultFilename: string,
    content: string,
  ) => Promise<DesktopResourceExportResult>;
  readonly homeDir: string;
  readonly extraRedactionSecrets?: () => readonly string[];
  readonly onHealthUpdated?: (health: DesktopResourceHealth) => void;
  readonly now?: () => number;
}

async function defaultInspectLocalServices(
  home: string,
): Promise<readonly NativeServiceMetric[]> {
  let instance: Awaited<ReturnType<typeof loadInstance>>;
  try {
    instance = await loadInstance({ name: LOCAL_INSTANCE, home });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NATIVE_SERVICES.map((id) => ({
      id,
      running: false,
      status: "unknown",
      inspectionError: message,
    }));
  }
  if (!instance?.root) return [];
  try {
    const states = await inspectNativeProcesses(instance.root, NATIVE_SERVICES);
    if (states.length === NATIVE_SERVICES.length) {
      return NATIVE_SERVICES.map((id, idx) => {
        const state = states[idx];
        if (!state) {
          return {
            id,
            running: false,
            status: "unknown",
            inspectionError: "Missing native process inspection state.",
          };
        }
        return {
          id,
          running: Boolean(state.running),
          status: state.running ? "running" : "stopped",
          ...(typeof state.pid === "number" ? { pid: state.pid } : {}),
        };
      });
    }
  } catch {
    // Fall back to per-service inspection so a corrupt process record (such as
    // malformed teamhub.json) is reported as status="unknown" instead of being
    // collapsed into empty results and falsely synthesized as running=false.
  }
  const root = instance.root;
  return Promise.all(
    NATIVE_SERVICES.map(async (id): Promise<NativeServiceMetric> => {
      try {
        const [state] = await inspectNativeProcesses(root, [id]);
        if (!state) {
          return {
            id,
            running: false,
            status: "unknown",
            inspectionError: "Missing native process inspection state.",
          };
        }
        return {
          id,
          running: Boolean(state.running),
          status: state.running ? "running" : "stopped",
          ...(typeof state.pid === "number" ? { pid: state.pid } : {}),
        };
      } catch (error) {
        return {
          id,
          running: false,
          status: "unknown",
          inspectionError:
            error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
}

export function isAllowlistedRestartService(
  serviceId: string,
): serviceId is DesktopCoreServiceRestartId {
  return (ALLOWED_RESTART_CORE_SERVICES as readonly string[]).includes(
    serviceId,
  );
}

function actionDedupeKey(request: DesktopResourceActionRequest): string {
  switch (request.action) {
    case "one_click_relief":
    case "reap_orphans":
    case "evict_idle_residents":
      return request.action;
    case "unload_idle_models":
      return `unload_idle_models:${request.modelId ?? "*"}`;
    case "stop_operation":
      return `stop_operation:${request.operationId}`;
    case "terminate_tree":
    case "kill_tree":
      return `${request.action}:${String(request.pid)}:${request.startTimeNs}`;
    case "restart_core_service":
      return `restart_core_service:${request.serviceId}`;
  }
}

interface ExportProcessNode {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly name: string;
  readonly role: DesktopResourceRole;
  readonly category: DesktopResourceCategory;
  readonly attributionTier: number;
  readonly ownershipSource?: DesktopResourceOwnershipSource;
  readonly source: "daemon" | "electron" | "local-server";
  readonly operationId?: string;
  readonly workitemId?: string;
  readonly runtimeType?: string;
  readonly memoryBytes: number;
  readonly subtreeMemoryBytes: number;
  readonly cpuPct: number;
  readonly metricsAvailable?: boolean;
  readonly elapsedMs: number;
  readonly isOrphan: boolean;
  readonly canKill: boolean;
  readonly killScope: DesktopResourceProcessNode["killScope"];
  readonly children?: readonly ExportProcessNode[];
}

/**
 * Strips free-form command lines (`commandSummary`) from exported diagnostics
 * by default so arbitrary process arguments can never leak into support bundles.
 */
function stripCommandLineForExport(
  node: DesktopResourceProcessNode,
): ExportProcessNode {
  return {
    pid: node.pid,
    ppid: node.ppid,
    pgid: node.pgid,
    name: node.name,
    role: node.role,
    category: node.category,
    attributionTier: node.attributionTier,
    ...(node.ownershipSource ? { ownershipSource: node.ownershipSource } : {}),
    source: node.source,
    ...(node.operationId ? { operationId: node.operationId } : {}),
    ...(node.workitemId ? { workitemId: node.workitemId } : {}),
    ...(node.runtimeType ? { runtimeType: node.runtimeType } : {}),
    memoryBytes: node.memoryBytes,
    subtreeMemoryBytes: node.subtreeMemoryBytes,
    cpuPct: node.cpuPct,
    ...(node.metricsAvailable !== undefined
      ? { metricsAvailable: node.metricsAvailable }
      : {}),
    elapsedMs: node.elapsedMs,
    isOrphan: node.isOrphan,
    canKill: node.canKill,
    killScope: node.killScope,
    ...(node.children && node.children.length > 0
      ? { children: node.children.map(stripCommandLineForExport) }
      : {}),
  };
}

/**
 * Aggregates live Electron shell metrics, local-server native services, and
 * direct Local Computer Daemon `/v1/resources/*` socket telemetry so Resource
 * Manager remains responsive even when node-services or TeamHub stalls.
 */
export class ResourceManagerBridge {
  readonly #options: ResourceManagerBridgeOptions;
  readonly #inFlightActions = new Map<
    string,
    Promise<DesktopResourceActionResult>
  >();
  #cachedHealth: DesktopResourceHealth | undefined;
  #cachedHealthFetchedAtMs: number | undefined;
  #healthInFlight: Promise<DesktopResourceHealth> | undefined;
  #lastNativeServicesBytes = 0;

  constructor(options: ResourceManagerBridgeOptions) {
    this.#options = options;
  }

  getCachedHealth(): DesktopResourceHealth | undefined {
    return this.#cachedHealth;
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  #collectElectronMetrics(): {
    readonly services: DesktopResourceCoreService[];
    readonly nodes: DesktopResourceProcessNode[];
    readonly totalBytes: number;
  } {
    let raw: readonly ElectronProcessMetricLike[];
    try {
      raw = this.#options.getAppMetrics();
    } catch {
      raw = [];
    }
    const services: DesktopResourceCoreService[] = [];
    const nodes: DesktopResourceProcessNode[] = [];
    let totalBytes = 0;

    for (const metric of raw) {
      const memBytes = electronMetricBytes(metric);
      const cpuPct =
        Math.round(asNonNeg(metric.cpu?.percentCPUUsage) * 10) / 10;
      totalBytes += memBytes;
      const { id, label, labelKey, serviceDetail } =
        classifyElectronMetric(metric);
      services.push({
        id,
        label,
        labelKey,
        ...(serviceDetail ? { serviceDetail } : {}),
        source: "electron",
        pid: metric.pid,
        memoryBytes: memBytes,
        cpuPct,
        running: true,
        canRestart: false,
      });
      nodes.push({
        pid: metric.pid,
        ppid: metric.type.toLowerCase() === "browser" ? 1 : process.pid,
        pgid: 0,
        startTimeNs: "",
        name: id,
        binaryName: "electron",
        labelKey,
        ...(serviceDetail ? { labelDetail: serviceDetail } : {}),
        role: "core",
        roleKey: "process_role.core",
        category: "core_engine",
        attributionTier: 1,
        commandSummary: "",
        source: "electron",
        memoryBytes: memBytes,
        subtreeMemoryBytes: memBytes,
        cpuPct,
        metricsAvailable: true,
        elapsedMs: 0,
        isOrphan: false,
        canKill: false,
        killScope: "none",
      });
    }
    return { services, nodes, totalBytes };
  }

  async #inspectRawLocalServices(): Promise<readonly NativeServiceMetric[]> {
    const preflightError = this.#options.resolveLocalServerInspectionError?.();
    if (preflightError) {
      return NATIVE_SERVICES.map((id) => ({
        id,
        running: false,
        status: "unknown",
        inspectionError: preflightError,
      }));
    }
    const home = this.#options.resolveLocalServerHome?.();
    if (!home) return [];
    const inspector =
      this.#options.inspectLocalServices ?? defaultInspectLocalServices;
    try {
      return await inspector(home);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return NATIVE_SERVICES.map((id) => ({
        id,
        running: false,
        status: "unknown",
        inspectionError: message,
      }));
    }
  }

  #buildLocalServicesFromMetrics(
    raw: readonly NativeServiceMetric[],
    extraPidMetrics: Readonly<Record<string, RawDaemonPIDMetric>> | undefined,
    daemonNodeByPid: ReadonlyMap<number, DesktopResourceProcessNode>,
  ): {
    readonly services: DesktopResourceCoreService[];
    readonly nodes: DesktopResourceProcessNode[];
    readonly totalBytes: number;
  } {
    const services: DesktopResourceCoreService[] = [];
    const nodes: DesktopResourceProcessNode[] = [];
    let totalBytes = 0;

    for (const item of raw) {
      const pid =
        typeof item.pid === "number" && item.pid > 1 ? item.pid : undefined;
      const extra =
        pid !== undefined ? extraPidMetrics?.[String(pid)] : undefined;
      const daemonMatch =
        pid !== undefined ? daemonNodeByPid.get(pid) : undefined;

      let memBytes: number | null = null;
      let cpuPct: number | null = null;
      let elapsedMs = 0;

      if (item.running) {
        if (
          typeof item.memoryBytes === "number" &&
          Number.isFinite(item.memoryBytes)
        ) {
          memBytes = Math.max(0, item.memoryBytes);
        } else if (
          extra &&
          typeof extra.memory_bytes === "number" &&
          Number.isFinite(extra.memory_bytes)
        ) {
          memBytes = Math.max(0, extra.memory_bytes);
        } else if (daemonMatch) {
          memBytes = daemonMatch.memoryBytes;
        }

        if (typeof item.cpuPct === "number" && Number.isFinite(item.cpuPct)) {
          cpuPct = Math.round(Math.max(0, item.cpuPct) * 10) / 10;
        } else if (
          extra &&
          typeof extra.cpu_pct === "number" &&
          Number.isFinite(extra.cpu_pct)
        ) {
          cpuPct = Math.round(Math.max(0, extra.cpu_pct) * 10) / 10;
        } else if (daemonMatch) {
          cpuPct = daemonMatch.cpuPct;
        }

        if (
          extra &&
          typeof extra.elapsed_ms === "number" &&
          Number.isFinite(extra.elapsed_ms)
        ) {
          elapsedMs = Math.max(0, extra.elapsed_ms);
        } else if (daemonMatch) {
          elapsedMs = daemonMatch.elapsedMs;
        }
      }

      if (memBytes !== null) {
        totalBytes += memBytes;
      }

      const status = item.status ?? (item.running ? "running" : "stopped");
      const effectiveRunning = status === "running";
      const restartable = RESTARTABLE_LOCAL_SERVICES.has(item.id);
      const meta = NATIVE_SERVICE_META[item.id] ?? {
        binaryName: item.id,
        label: item.id,
        labelKey: `core_service.${item.id}`,
      };
      services.push({
        id: item.id,
        label: meta.label,
        labelKey: meta.labelKey,
        source: "local-server",
        ...(pid !== undefined ? { pid } : {}),
        memoryBytes: effectiveRunning ? memBytes : null,
        cpuPct: effectiveRunning ? cpuPct : null,
        running: effectiveRunning,
        status,
        ...(item.inspectionError
          ? { inspectionError: item.inspectionError }
          : {}),
        canRestart: restartable,
        ...(restartable
          ? { restartServiceId: item.id as DesktopCoreServiceRestartId }
          : {}),
      });
      if (effectiveRunning && pid !== undefined) {
        const hasMetrics = memBytes !== null;
        nodes.push({
          pid,
          ppid: 1,
          pgid: 0,
          startTimeNs: extra ? asStartTimeNsString(extra.start_time_ns) : "",
          name: item.id,
          binaryName: meta.binaryName,
          labelKey: meta.labelKey,
          role: "core",
          roleKey: "process_role.core",
          category: "core_engine",
          attributionTier: 1,
          commandSummary: "",
          source: "local-server",
          memoryBytes: memBytes ?? 0,
          subtreeMemoryBytes: memBytes ?? 0,
          cpuPct: cpuPct ?? 0,
          metricsAvailable: hasMetrics,
          elapsedMs,
          isOrphan: false,
          canKill: false,
          killScope: "none",
        });
      }
    }
    return { services, nodes, totalBytes };
  }

  async getHealth(options?: {
    readonly maxAgeMs?: number;
  }): Promise<DesktopResourceHealth> {
    const maxAgeMs = options?.maxAgeMs;
    if (
      typeof maxAgeMs === "number" &&
      Number.isFinite(maxAgeMs) &&
      maxAgeMs > 0 &&
      this.#cachedHealth &&
      this.#cachedHealthFetchedAtMs !== undefined
    ) {
      const ageMs = this.#now() - this.#cachedHealthFetchedAtMs;
      if (ageMs >= 0 && ageMs < maxAgeMs) {
        return this.#cachedHealth;
      }
    }
    if (this.#healthInFlight) {
      return this.#healthInFlight;
    }
    const promise = this.#fetchHealth().finally(() => {
      if (this.#healthInFlight === promise) {
        this.#healthInFlight = undefined;
      }
    });
    this.#healthInFlight = promise;
    return promise;
  }

  async #fetchHealth(): Promise<DesktopResourceHealth> {
    const now = this.#now();
    const electron = this.#collectElectronMetrics();
    let daemonBody: RawDaemonHealth | undefined;
    let daemonReachable = false;

    try {
      const res = await this.#options.requestDaemon(
        "GET",
        "/v1/resources/health",
      );
      if (
        res.status >= 200 &&
        res.status < 300 &&
        res.body &&
        typeof res.body === "object"
      ) {
        daemonBody = res.body;
        daemonReachable = true;
      }
    } catch {
      daemonReachable = false;
    }

    const totalRam = daemonBody?.host_ram_total_bytes ?? os.totalmem();
    const availRam = daemonBody?.host_ram_available_bytes ?? os.freemem();
    const usedRam =
      daemonBody?.host_ram_used_bytes ?? Math.max(0, totalRam - availRam);
    let fallbackPressure: DesktopResourcePressure = "normal";
    if (!daemonReachable && totalRam > 0) {
      const availPct = (availRam / totalRam) * 100;
      if (availPct < 8) fallbackPressure = "critical";
      else if (availPct < 15) fallbackPressure = "warning";
    }

    const knownOrphanBytes = asNonNeg(daemonBody?.known_orphan_bytes);
    const reclaimable = asNonNeg(daemonBody?.reclaimable_estimate_bytes);
    const nativeBytes = this.#lastNativeServicesBytes;
    const health: DesktopResourceHealth = {
      sampledAtMs: daemonBody?.sampled_at_ms ?? now,
      daemonReachable,
      hostMemoryPressure: daemonReachable
        ? asPressure(daemonBody?.host_memory_pressure)
        : fallbackPressure,
      hostRamTotalBytes: asNonNeg(totalRam),
      hostRamAvailableBytes: asNonNeg(availRam),
      hostRamUsedBytes: asNonNeg(usedRam),
      hostSwapUsedBytes: asNonNeg(daemonBody?.host_swap_used_bytes),
      hostSwapTotalBytes: asNonNeg(daemonBody?.host_swap_total_bytes),
      hostCompressedBytes: asNonNeg(daemonBody?.host_compressed_bytes),
      loadAvg: asLoadAvg(daemonBody?.load_avg),
      activeOperationsCount: Math.round(
        asNonNeg(daemonBody?.active_operations_count),
      ),
      parkedResidentsCount: Math.round(
        asNonNeg(daemonBody?.parked_residents_count),
      ),
      loadedModelsCount: Math.round(asNonNeg(daemonBody?.loaded_models_count)),
      knownOrphanCount: Math.round(asNonNeg(daemonBody?.known_orphan_count)),
      knownOrphanBytes,
      reclaimableEstimateBytes: reclaimable,
      backpressureActive: Boolean(daemonBody?.backpressure_active),
      electronMemoryBytes: electron.totalBytes,
      nativeServicesMemoryBytes: nativeBytes,
      totalLingerXMemoryBytes:
        electron.totalBytes + nativeBytes + knownOrphanBytes,
    };
    this.#cachedHealth = health;
    this.#cachedHealthFetchedAtMs = this.#now();
    this.#options.onHealthUpdated?.(health);
    return health;
  }

  async getSnapshot(): Promise<DesktopResourceSnapshot> {
    const now = this.#now();
    const [electron, rawNativeServices] = await Promise.all([
      Promise.resolve(this.#collectElectronMetrics()),
      this.#inspectRawLocalServices(),
    ]);

    const extraPids = [
      ...new Set(
        rawNativeServices
          .filter(
            (svc) =>
              svc.running &&
              typeof svc.pid === "number" &&
              svc.pid > 1 &&
              svc.memoryBytes === undefined,
          )
          .map((svc) => svc.pid as number),
      ),
    ];

    const snapshotPath =
      extraPids.length > 0
        ? `/v1/resources/snapshot?extra_pids=${extraPids.join(",")}`
        : "/v1/resources/snapshot";

    let daemonSnap: RawDaemonSnapshot | undefined;
    let daemonReachable = false;
    try {
      const res = await this.#options.requestDaemon("GET", snapshotPath);
      if (
        res.status >= 200 &&
        res.status < 300 &&
        res.body &&
        typeof res.body === "object"
      ) {
        daemonSnap = res.body;
        daemonReachable = true;
      }
    } catch {
      daemonReachable = false;
    }

    const totalRam = daemonSnap?.host?.ram_total_bytes ?? os.totalmem();
    const availRam = daemonSnap?.host?.ram_available_bytes ?? os.freemem();
    const usedRam =
      daemonSnap?.host?.ram_used_bytes ?? Math.max(0, totalRam - availRam);
    const hostPressure = daemonReachable
      ? asPressure(daemonSnap?.host?.memory_pressure)
      : totalRam > 0 && availRam / totalRam < 0.08
        ? "critical"
        : totalRam > 0 && availRam / totalRam < 0.15
          ? "warning"
          : "normal";

    const daemonProcesses = (daemonSnap?.processes ?? []).map(mapProcessNode);
    const daemonNodeByPid = indexProcessNodesByPid(daemonProcesses);
    const daemonCoreNode = daemonProcesses.find(
      (node) => node.category === "core_engine" && node.role === "core",
    );

    const nativeServices = this.#buildLocalServicesFromMetrics(
      rawNativeServices,
      daemonSnap?.extra_pid_metrics,
      daemonNodeByPid,
    );
    this.#lastNativeServicesBytes = nativeServices.totalBytes;

    const daemonServiceEntry: DesktopResourceCoreService = {
      id: "computer-daemon",
      label: "computer-daemon",
      labelKey: "core_service.computer_daemon",
      source: "daemon",
      ...(daemonCoreNode?.pid ? { pid: daemonCoreNode.pid } : {}),
      memoryBytes:
        daemonReachable && daemonCoreNode ? daemonCoreNode.memoryBytes : null,
      cpuPct: daemonReachable && daemonCoreNode ? daemonCoreNode.cpuPct : null,
      running: daemonReachable,
      canRestart: true,
      restartServiceId: "computer-daemon",
    };

    const coreServices: DesktopResourceCoreService[] = [
      daemonServiceEntry,
      ...nativeServices.services,
      ...electron.services,
    ];

    const seenPids = new Set<number>(daemonNodeByPid.keys());
    const extraCoreNodes: DesktopResourceProcessNode[] = [];
    for (const node of [...electron.nodes, ...nativeServices.nodes]) {
      if (seenPids.has(node.pid)) continue;
      seenPids.add(node.pid);
      extraCoreNodes.push(node);
    }
    const extraCoreBytes = extraCoreNodes.reduce(
      (acc, n) => acc + (n.metricsAvailable === false ? 0 : n.memoryBytes),
      0,
    );

    const daemonCoreBytes = asNonNeg(daemonSnap?.summary?.core_engine_bytes);
    const activeTasksBytes = asNonNeg(daemonSnap?.summary?.active_tasks_bytes);
    const localModelsBytes = asNonNeg(daemonSnap?.summary?.local_models_bytes);
    const parkedResidentsBytes = asNonNeg(
      daemonSnap?.summary?.parked_residents_bytes,
    );
    const orphanBytes = asNonNeg(daemonSnap?.summary?.orphan_bytes);
    const combinedCoreBytes = daemonCoreBytes + extraCoreBytes;
    const totalLingerXMemoryBytes =
      asNonNeg(daemonSnap?.summary?.total_lingerx_memory_bytes) +
      extraCoreBytes;

    const groupsMap = new Map<
      DesktopResourceCategory,
      DesktopResourceGroupSummary
    >();
    const orderedCategories: readonly DesktopResourceCategory[] = [
      "orphans",
      "active_tasks",
      "local_models",
      "parked_residents",
      "core_engine",
    ];
    for (const id of orderedCategories) {
      groupsMap.set(id, {
        id,
        memoryBytes: 0,
        processCount: 0,
        orphanCount: 0,
      });
    }
    for (const rawGroup of daemonSnap?.groups ?? []) {
      const id = rawGroup.id as DesktopResourceCategory;
      if (!groupsMap.has(id)) continue;
      groupsMap.set(id, {
        id,
        memoryBytes: asNonNeg(rawGroup.memory_bytes),
        processCount: Math.round(asNonNeg(rawGroup.process_count)),
        orphanCount: Math.round(asNonNeg(rawGroup.orphan_count)),
      });
    }
    const existingCoreGroup = groupsMap.get("core_engine")!;
    groupsMap.set("core_engine", {
      id: "core_engine",
      memoryBytes: existingCoreGroup.memoryBytes + extraCoreBytes,
      processCount: existingCoreGroup.processCount + extraCoreNodes.length,
      orphanCount: existingCoreGroup.orphanCount,
    });

    const tasks: DesktopResourceTaskEntry[] = (daemonSnap?.tasks ?? []).map(
      (task) => ({
        operationId: task.operation_id ?? "",
        agentId: task.agent_id ?? "",
        ...(task.workitem_id ? { workitemId: task.workitem_id } : {}),
        runtimeType: task.runtime_type ?? "",
        elapsedMs: asNonNeg(task.elapsed_ms),
        subtreeMemoryBytes: asNonNeg(task.subtree_memory_bytes),
        cpuPct: Math.round(asNonNeg(task.cpu_pct) * 10) / 10,
        processCount: Math.round(asNonNeg(task.process_count)),
        rootPids: Array.isArray(task.root_pids) ? task.root_pids : [],
        staggered: Boolean(task.staggered),
      }),
    );

    const models: DesktopResourceModelEntry[] = (daemonSnap?.models ?? []).map(
      (model) => ({
        modelId: model.model_id ?? "",
        name: model.name ?? model.model_id ?? "Model",
        kind:
          model.kind === "stt" ||
          model.kind === "tts" ||
          model.kind === "multimodal"
            ? model.kind
            : "llm",
        engine: model.engine ?? "local",
        memoryBytes: asNonNeg(model.memory_bytes),
        state: model.state ?? "loaded",
        canUnload: Boolean(model.can_unload),
      }),
    );

    const snapshot: DesktopResourceSnapshot = {
      sampledAtMs: daemonSnap?.sampled_at_ms ?? now,
      daemonReachable,
      host: {
        platform: daemonSnap?.host?.platform ?? process.platform,
        ramTotalBytes: asNonNeg(totalRam),
        ramUsedBytes: asNonNeg(usedRam),
        ramAvailableBytes: asNonNeg(availRam),
        compressedBytes: asNonNeg(daemonSnap?.host?.compressed_bytes),
        swapUsedBytes: asNonNeg(daemonSnap?.host?.swap_used_bytes),
        swapTotalBytes: asNonNeg(daemonSnap?.host?.swap_total_bytes),
        memoryPressure: hostPressure,
        backpressureActive: Boolean(daemonSnap?.host?.backpressure_active),
        loadAvg: asLoadAvg(daemonSnap?.host?.load_avg),
        cpuCores: Math.max(
          1,
          Math.round(daemonSnap?.host?.cpu_cores ?? os.cpus().length),
        ),
      },
      summary: {
        totalLingerXMemoryBytes,
        activeTasksBytes,
        localModelsBytes,
        parkedResidentsBytes,
        coreEngineBytes: combinedCoreBytes,
        orphanBytes,
        reclaimableEstimateBytes: asNonNeg(
          daemonSnap?.summary?.reclaimable_estimate_bytes,
        ),
        activeOperationsCount: Math.round(
          asNonNeg(daemonSnap?.summary?.active_operations_count),
        ),
        orphanCount: Math.round(asNonNeg(daemonSnap?.summary?.orphan_count)),
        parkedResidentsCount: Math.round(
          asNonNeg(daemonSnap?.summary?.parked_residents_count),
        ),
        loadedModelsCount: models.length,
        totalProcessCount:
          Math.round(asNonNeg(daemonSnap?.summary?.total_process_count)) +
          extraCoreNodes.length,
      },
      groups: orderedCategories.map((id) => groupsMap.get(id)!),
      coreServices,
      tasks,
      models,
      processes: [...daemonProcesses, ...extraCoreNodes],
      policy: mapPolicyFromDaemon(daemonSnap?.policy),
    };

    this.#cachedHealth = {
      sampledAtMs: snapshot.sampledAtMs,
      daemonReachable: snapshot.daemonReachable,
      hostMemoryPressure: snapshot.host.memoryPressure,
      hostRamTotalBytes: snapshot.host.ramTotalBytes,
      hostRamAvailableBytes: snapshot.host.ramAvailableBytes,
      hostRamUsedBytes: snapshot.host.ramUsedBytes,
      hostSwapUsedBytes: snapshot.host.swapUsedBytes,
      hostSwapTotalBytes: snapshot.host.swapTotalBytes,
      hostCompressedBytes: snapshot.host.compressedBytes,
      loadAvg: snapshot.host.loadAvg,
      activeOperationsCount: snapshot.summary.activeOperationsCount,
      parkedResidentsCount: snapshot.summary.parkedResidentsCount,
      loadedModelsCount: snapshot.summary.loadedModelsCount,
      knownOrphanCount: snapshot.summary.orphanCount,
      knownOrphanBytes: snapshot.summary.orphanBytes,
      reclaimableEstimateBytes: snapshot.summary.reclaimableEstimateBytes,
      backpressureActive: snapshot.host.backpressureActive,
      electronMemoryBytes: electron.totalBytes,
      nativeServicesMemoryBytes: nativeServices.totalBytes,
      totalLingerXMemoryBytes: snapshot.summary.totalLingerXMemoryBytes,
    };
    this.#options.onHealthUpdated?.(this.#cachedHealth);
    return snapshot;
  }

  runAction(
    request: DesktopResourceActionRequest,
  ): Promise<DesktopResourceActionResult> {
    const key = actionDedupeKey(request);
    const existing = this.#inFlightActions.get(key);
    if (existing) {
      return existing;
    }
    const task = this.#runActionInner(request).finally(() => {
      if (this.#inFlightActions.get(key) === task) {
        this.#inFlightActions.delete(key);
      }
    });
    this.#inFlightActions.set(key, task);
    return task;
  }

  async #runActionInner(
    request: DesktopResourceActionRequest,
  ): Promise<DesktopResourceActionResult> {
    if (request.action === "restart_core_service") {
      if (!isAllowlistedRestartService(request.serviceId)) {
        return {
          ok: false,
          action: "restart_core_service",
          affectedCount: 0,
          reclaimedBytesEstimate: 0,
          serviceId: request.serviceId,
          errorCode: "FORBIDDEN_SERVICE",
          messageKey: "action_failed",
        };
      }
      if (!this.#options.restartCoreService) {
        return {
          ok: false,
          action: "restart_core_service",
          affectedCount: 0,
          reclaimedBytesEstimate: 0,
          serviceId: request.serviceId,
          errorCode: "UNAVAILABLE",
          messageKey: "action_failed",
        };
      }
      try {
        const preHealth =
          request.serviceId === "computer-daemon"
            ? await this.#captureDaemonPreRestartBaseline()
            : undefined;
        const restartStartedAtMs = this.#now();
        const restartProof =
          (await this.#options.restartCoreService(request.serviceId)) ??
          undefined;
        if (request.serviceId === "computer-daemon" && preHealth) {
          await this.#waitForDaemonReadyAfterRestart(
            preHealth,
            restartStartedAtMs,
            restartProof,
          );
        }
        void this.getHealth().catch(() => undefined);
        return {
          ok: true,
          action: "restart_core_service",
          requestedCount: 1,
          confirmedCount: 1,
          failedCount: 0,
          affectedCount: 1,
          reclaimedBytesEstimate: 0,
          serviceId: request.serviceId,
          messageKey: "restart_core_service_ok",
        };
      } catch (error) {
        return {
          ok: false,
          action: "restart_core_service",
          requestedCount: 1,
          confirmedCount: 0,
          failedCount: 1,
          affectedCount: 0,
          reclaimedBytesEstimate: 0,
          serviceId: request.serviceId,
          errorCode: "RESTART_FAILED",
          messageKey: "action_failed",
          message:
            error instanceof Error
              ? error.message
              : "Failed to restart core service",
        };
      }
    }

    const daemonPayload = toDaemonActionPayload(request);
    try {
      const res = await this.#options.requestDaemon(
        "POST",
        "/v1/resources/actions",
        daemonPayload,
      );
      if (res.status < 200 || res.status >= 300) {
        const errObj = (
          res.body as {
            error?: { code?: string; message?: string };
          }
        )?.error;
        return {
          ok: false,
          action: request.action,
          affectedCount: 0,
          reclaimedBytesEstimate: 0,
          errorCode: errObj?.code ?? `HTTP_${String(res.status)}`,
          messageKey: "action_failed",
          ...(typeof errObj?.message === "string"
            ? { message: errObj.message }
            : {}),
        };
      }
      const body = (res.body ?? {}) as {
        ok?: boolean;
        partial?: boolean;
        action?: string;
        requested_count?: number;
        confirmed_count?: number;
        failed_count?: number;
        affected_count?: number;
        reclaimed_bytes_estimate?: number;
        orphans_reaped?: number;
        residents_evicted?: number;
        models_unloaded?: number;
        message_key?: string;
        message?: string;
        error_code?: string;
        failures?: Array<{ target?: string; code?: string; reason?: string }>;
      };
      void this.getHealth().catch(() => undefined);
      const failures: DesktopResourceActionFailure[] | undefined =
        Array.isArray(body.failures) && body.failures.length > 0
          ? body.failures.map((item) => ({
              ...(typeof item.target === "string"
                ? { target: item.target }
                : {}),
              code: typeof item.code === "string" ? item.code : "action_failed",
              ...(typeof item.reason === "string"
                ? { reason: item.reason }
                : {}),
            }))
          : undefined;
      return {
        ok: body.ok !== false,
        ...(body.partial ? { partial: true } : {}),
        action: body.action ?? request.action,
        ...(typeof body.requested_count === "number"
          ? { requestedCount: Math.round(asNonNeg(body.requested_count)) }
          : {}),
        ...(typeof body.confirmed_count === "number"
          ? { confirmedCount: Math.round(asNonNeg(body.confirmed_count)) }
          : {}),
        ...(typeof body.failed_count === "number"
          ? { failedCount: Math.round(asNonNeg(body.failed_count)) }
          : {}),
        affectedCount: Math.round(asNonNeg(body.affected_count)),
        reclaimedBytesEstimate: asNonNeg(body.reclaimed_bytes_estimate),
        ...(typeof body.orphans_reaped === "number"
          ? { orphansReaped: body.orphans_reaped }
          : {}),
        ...(typeof body.residents_evicted === "number"
          ? { residentsEvicted: body.residents_evicted }
          : {}),
        ...(typeof body.models_unloaded === "number"
          ? { modelsUnloaded: body.models_unloaded }
          : {}),
        ...(typeof body.message_key === "string"
          ? { messageKey: body.message_key }
          : {}),
        ...(typeof body.message === "string" ? { message: body.message } : {}),
        ...(typeof body.error_code === "string"
          ? { errorCode: body.error_code }
          : {}),
        ...(failures ? { failures } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        action: request.action,
        affectedCount: 0,
        reclaimedBytesEstimate: 0,
        errorCode: "DAEMON_UNREACHABLE",
        messageKey: "action_failed",
        message:
          error instanceof Error
            ? error.message
            : "Local Computer Daemon is unreachable",
      };
    }
  }

  async getPolicy(): Promise<DesktopResourcePolicy> {
    try {
      const res = await this.#options.requestDaemon(
        "GET",
        "/v1/resources/policy",
      );
      if (
        res.status >= 200 &&
        res.status < 300 &&
        res.body &&
        typeof res.body === "object"
      ) {
        return mapPolicyFromDaemon(res.body);
      }
    } catch {
      // Fall back to safe defaults when daemon is offline.
    }
    return DEFAULT_POLICY;
  }

  async setPolicy(
    policy: DesktopResourcePolicy,
  ): Promise<DesktopResourcePolicy> {
    const res = await this.#options.requestDaemon(
      "PUT",
      "/v1/resources/policy",
      mapPolicyToDaemon(policy),
    );
    if (res.status < 200 || res.status >= 300) {
      const errObj = (res.body as { error?: { message?: string } })?.error;
      throw new Error(
        errObj?.message ??
          `Failed to save resource policy (HTTP ${String(res.status)})`,
      );
    }
    return mapPolicyFromDaemon(res.body as RawDaemonPolicy);
  }

  async exportSnapshot(): Promise<DesktopResourceExportResult> {
    const snapshot = await this.getSnapshot();
    const sanitizedSnapshot = {
      sampledAtMs: snapshot.sampledAtMs,
      daemonReachable: snapshot.daemonReachable,
      host: snapshot.host,
      summary: snapshot.summary,
      groups: snapshot.groups,
      coreServices: snapshot.coreServices,
      tasks: snapshot.tasks,
      models: snapshot.models,
      processes: snapshot.processes.map(stripCommandLineForExport),
      policy: snapshot.policy,
    };
    const localHome = this.#options.resolveLocalServerHome?.();
    const homes = [
      ...(this.#options.resolveDiagnosticHomes?.() ?? []),
      ...(localHome ? [localHome] : []),
    ];
    const redactedPayload = await redactDiagnosticValue(
      {
        schema: "lingerx.resource-diagnostics/v1",
        exportedAt: new Date(this.#now()).toISOString(),
        snapshot: sanitizedSnapshot,
      },
      {
        homes,
        userHome: this.#options.homeDir,
        extraSecrets: this.#options.extraRedactionSecrets?.() ?? [],
      },
    );
    const safeText = JSON.stringify(redactedPayload, null, 2);

    const stamp = new Date(this.#now())
      .toISOString()
      .replace(/[:.]/g, "-")
      .slice(0, 19);
    const defaultFilename = `lingerx-resource-snapshot-${stamp}.json`;

    if (this.#options.saveExportFile) {
      return this.#options.saveExportFile(defaultFilename, safeText);
    }

    const fallbackPath = path.join(os.tmpdir(), defaultFilename);
    await writeFile(fallbackPath, safeText, { encoding: "utf8", mode: 0o600 });
    return {
      ok: true,
      path: fallbackPath,
      filename: defaultFilename,
      sizeBytes: Buffer.byteLength(safeText, "utf8"),
    };
  }

  async #probeDaemonHealthIdentity(): Promise<
    | {
        readonly state: "running";
        readonly instanceId: string;
        readonly pid: number;
      }
    | {
        readonly state: "invalid_response";
        readonly reason: string;
      }
    | {
        readonly state: "unreachable";
        readonly reason: string;
      }
  > {
    try {
      const res = await this.#options.requestDaemon(
        "GET",
        "/v1/resources/health",
      );
      if (res.status < 200 || res.status >= 300) {
        return {
          state: "unreachable",
          reason: `health endpoint returned HTTP ${String(res.status)}`,
        };
      }
      if (
        !res.body ||
        typeof res.body !== "object" ||
        Array.isArray(res.body)
      ) {
        return {
          state: "invalid_response",
          reason: "health endpoint returned invalid body",
        };
      }
      const body = res.body as RawDaemonHealth;
      const instanceId =
        typeof body.daemon_instance_id === "string" &&
        body.daemon_instance_id.trim().length > 0
          ? body.daemon_instance_id.trim()
          : undefined;
      const pid = isValidPositivePid(body.daemon_pid)
        ? body.daemon_pid
        : undefined;
      if (instanceId === undefined && pid === undefined) {
        return {
          state: "invalid_response",
          reason:
            "health endpoint response is missing daemon_instance_id and daemon_pid",
        };
      }
      if (pid === undefined) {
        return {
          state: "invalid_response",
          reason:
            "health endpoint response is missing valid positive daemon_pid",
        };
      }
      if (instanceId === undefined) {
        return {
          state: "invalid_response",
          reason: "health endpoint response is missing daemon_instance_id",
        };
      }
      return {
        state: "running",
        instanceId,
        pid,
      };
    } catch (error) {
      return {
        state: "unreachable",
        reason:
          error instanceof Error
            ? error.message
            : "control endpoint unreachable",
      };
    }
  }

  async #captureDaemonPreRestartBaseline(): Promise<
    | {
        readonly state: "running";
        readonly instanceId: string;
        readonly pid: number;
      }
    | { readonly state: "unknown"; readonly reason: string }
  > {
    const maxAttempts = Math.max(1, this.#options.daemonPreProbeAttempts ?? 3);
    const pollMs = Math.max(20, this.#options.daemonRestartPollMs ?? 150);
    const retryDelayMs = Math.min(pollMs, 50);
    let lastReason = "control endpoint unreachable";

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const probe = await this.#probeDaemonHealthIdentity();
      if (probe.state === "running") {
        return {
          state: "running",
          instanceId: probe.instanceId,
          pid: probe.pid,
        };
      }
      lastReason = probe.reason;
      if (attempt + 1 < maxAttempts) {
        await delay(retryDelayMs);
      }
    }
    return { state: "unknown", reason: lastReason };
  }

  async #waitForDaemonReadyAfterRestart(
    preProbe:
      | {
          readonly state: "running";
          readonly instanceId: string;
          readonly pid: number;
        }
      | { readonly state: "unknown"; readonly reason: string },
    restartStartedAtMs: number,
    restartProof: RestartCoreServiceProof | undefined,
  ): Promise<void> {
    const timeoutMs = this.#options.daemonRestartReadyTimeoutMs ?? 15_000;
    const pollMs = Math.max(20, this.#options.daemonRestartPollMs ?? 150);
    const deadline = this.#now() + timeoutMs;
    let lastReason = "control endpoint did not answer ready";

    while (this.#now() < deadline) {
      const probe = await this.#probeDaemonHealthIdentity();
      if (probe.state !== "running") {
        // Hard post-state gate: missing or non-positive daemon_pid or missing
        // daemon_instance_id ALWAYS fails readiness even if instanceId changed.
        lastReason = probe.reason;
      } else if (preProbe.state === "running") {
        if (
          probe.instanceId !== preProbe.instanceId ||
          probe.pid !== preProbe.pid
        ) {
          return;
        }
        lastReason = "waiting for replacement daemon instance identity";
      } else {
        // Pre-restart baseline remained unknown after bounded retries: never
        // equate unknown to stopped, and NEVER trust HTTP-self-reported
        // daemon_started_at_ms or bootToken alone. Require one of the two hard
        // proofs aligned with local-server-restart.ts:
        //   Proof A: strict match against the explicitly named launchedPid
        //            returned when the restart callback spawned a new child.
        //   Proof B: real OS-level process start time of probe.pid strictly
        //            later than restartStartedAtMs.
        const launchedPid = restartProof?.launchedPid;
        const proofByPid =
          isValidPositivePid(launchedPid) && probe.pid === launchedPid;
        const readProcessStartTimeMs =
          this.#options.readProcessStartTimeMs ??
          defaultReadOsProcessStartTimeMs;
        const osProcessStartedAtMs = proofByPid
          ? undefined
          : await readProcessStartTimeMs(probe.pid).catch(() => undefined);
        const proofByOsStartTime =
          typeof osProcessStartedAtMs === "number" &&
          Number.isFinite(osProcessStartedAtMs) &&
          osProcessStartedAtMs > 0 &&
          osProcessStartedAtMs > restartStartedAtMs;
        if (proofByPid || proofByOsStartTime) {
          return;
        }
        lastReason =
          "restart_baseline_unverified: pre-restart daemon baseline was unknown and no credible new-process proof was observed";
      }
      await delay(pollMs);
    }

    throw new Error(
      `Timed out waiting for Local Computer Daemon to become ready after restart (${lastReason})`,
    );
  }
}

function toDaemonActionPayload(
  request: Exclude<
    DesktopResourceActionRequest,
    { readonly action: "restart_core_service" }
  >,
): Record<string, unknown> {
  switch (request.action) {
    case "stop_operation":
      return { action: request.action, operation_id: request.operationId };
    case "terminate_tree":
    case "kill_tree":
      return {
        action: request.action,
        pid: request.pid,
        start_time_ns: request.startTimeNs,
      };
    case "unload_idle_models":
      return {
        action: request.action,
        ...(request.modelId ? { model_id: request.modelId } : {}),
      };
    case "reap_orphans":
    case "evict_idle_residents":
    case "one_click_relief":
      return { action: request.action };
  }
}
