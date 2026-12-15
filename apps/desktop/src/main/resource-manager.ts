import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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
import { redactDiagnosticPayloadText } from "./diagnostics.js";
import type { DaemonControlRequester } from "./local-vaults.js";
import { LOCAL_INSTANCE } from "./modules.js";

const NATIVE_SERVICES = [
  "postgres",
  "teamhub",
  "node-services",
  "web",
] as const;
const RESTARTABLE_LOCAL_SERVICES = new Set<string>([
  "node-services",
  "teamhub",
]);

const NATIVE_SERVICE_META: Readonly<
  Record<
    (typeof NATIVE_SERVICES)[number],
    { readonly label: string; readonly labelKey: string }
  >
> = {
  postgres: {
    label: "Local Database (PostgreSQL)",
    labelKey: "core_service.postgres",
  },
  teamhub: {
    label: "TeamHub Core Server",
    labelKey: "core_service.teamhub",
  },
  "node-services": {
    label: "Agent & Workflow Runtime",
    labelKey: "core_service.node_services",
  },
  web: {
    label: "Local Web Server",
    labelKey: "core_service.web",
  },
};

const DEFAULT_POLICY: DesktopResourcePolicy = {
  childResourceGuard: "balanced",
  pressureStaggerEnabled: true,
  swapWarningGb: 4,
  swapCriticalGb: 8,
  ramWarningAvailPct: 15,
  ramCriticalAvailPct: 8,
  residentIdleTtlMinutes: 15,
  sharedResidentIdleCap: 6,
  updatedAtMs: 0,
  policySource: "default",
};

export interface ElectronProcessMetricLike {
  readonly pid: number;
  readonly type: string;
  readonly name?: string;
  readonly serviceName?: string;
  readonly cpu: { readonly percentCPUUsage: number };
  readonly memory: {
    readonly workingSetSize: number;
    readonly privateBytes?: number;
  };
}

export interface NativeServiceMetric {
  readonly id: (typeof NATIVE_SERVICES)[number];
  readonly pid?: number;
  readonly running: boolean;
  readonly memoryBytes?: number;
  readonly cpuPct?: number;
}

export interface ResourceManagerBridgeOptions {
  readonly requestDaemon: DaemonControlRequester;
  readonly getAppMetrics: () => readonly ElectronProcessMetricLike[];
  readonly resolveLocalServerHome?: () => string | undefined;
  readonly resolveDiagnosticHomes?: () => readonly string[];
  readonly inspectLocalServices?: (
    home: string,
  ) => Promise<readonly NativeServiceMetric[]>;
  readonly restartCoreService?: (
    serviceId: DesktopCoreServiceRestartId,
  ) => Promise<void>;
  readonly saveExportFile?: (
    defaultFilename: string,
    content: string,
  ) => Promise<DesktopResourceExportResult>;
  readonly homeDir: string;
  readonly extraRedactionSecrets?: () => readonly string[];
  readonly onHealthUpdated?: (health: DesktopResourceHealth) => void;
  readonly now?: () => number;
}

interface RawDaemonHealth {
  sampled_at_ms?: number;
  host_memory_pressure?: string;
  host_ram_total_bytes?: number;
  host_ram_available_bytes?: number;
  host_ram_used_bytes?: number;
  host_swap_used_bytes?: number;
  host_swap_total_bytes?: number;
  host_compressed_bytes?: number;
  load_avg?: number[];
  active_operations_count?: number;
  parked_residents_count?: number;
  loaded_models_count?: number;
  known_orphan_count?: number;
  known_orphan_bytes?: number;
  reclaimable_estimate_bytes?: number;
  backpressure_active?: boolean;
  daemon_pid?: number;
}

interface RawDaemonPIDMetric {
  pid?: number;
  start_time_ns?: string | number;
  memory_bytes?: number;
  cpu_pct?: number;
  elapsed_ms?: number;
}

interface RawDaemonProcessNode {
  pid?: number;
  ppid?: number;
  pgid?: number;
  start_time_ns?: string | number;
  name?: string;
  role?: string;
  category?: string;
  attribution_tier?: number;
  ownership_source?: string;
  command_summary?: string;
  operation_id?: string;
  agent_id?: string;
  workitem_id?: string;
  runtime_type?: string;
  memory_bytes?: number;
  subtree_memory_bytes?: number;
  cpu_pct?: number;
  elapsed_ms?: number;
  is_orphan?: boolean;
  can_kill?: boolean;
  kill_scope?: string;
  children?: RawDaemonProcessNode[];
}

interface RawDaemonPolicy {
  child_resource_guard?: string;
  pressure_stagger_enabled?: boolean;
  swap_warning_gb?: number;
  swap_critical_gb?: number;
  ram_warning_avail_pct?: number;
  ram_critical_avail_pct?: number;
  resident_idle_ttl_minutes?: number;
  shared_resident_idle_cap?: number;
  updated_at_ms?: number;
  policy_source?: string;
}

interface RawDaemonSnapshot {
  sampled_at_ms?: number;
  host?: {
    platform?: string;
    ram_total_bytes?: number;
    ram_used_bytes?: number;
    ram_available_bytes?: number;
    compressed_bytes?: number;
    swap_used_bytes?: number;
    swap_total_bytes?: number;
    memory_pressure?: string;
    backpressure_active?: boolean;
    load_avg?: number[];
    cpu_cores?: number;
  };
  summary?: {
    total_lingerx_memory_bytes?: number;
    active_tasks_bytes?: number;
    local_models_bytes?: number;
    parked_residents_bytes?: number;
    core_engine_bytes?: number;
    orphan_bytes?: number;
    reclaimable_estimate_bytes?: number;
    active_operations_count?: number;
    orphan_count?: number;
    parked_residents_count?: number;
    loaded_models_count?: number;
    total_process_count?: number;
  };
  groups?: Array<{
    id?: string;
    memory_bytes?: number;
    process_count?: number;
    orphan_count?: number;
  }>;
  tasks?: Array<{
    operation_id?: string;
    agent_id?: string;
    workitem_id?: string;
    runtime_type?: string;
    elapsed_ms?: number;
    subtree_memory_bytes?: number;
    cpu_pct?: number;
    process_count?: number;
    root_pids?: number[];
    staggered?: boolean;
  }>;
  models?: Array<{
    model_id?: string;
    name?: string;
    kind?: string;
    engine?: string;
    memory_bytes?: number;
    state?: string;
    can_unload?: boolean;
  }>;
  processes?: RawDaemonProcessNode[];
  policy?: RawDaemonPolicy;
  extra_pid_metrics?: Record<string, RawDaemonPIDMetric>;
}

function asPressure(raw: unknown): DesktopResourcePressure {
  if (raw === "warning" || raw === "critical") return raw;
  return "normal";
}

function asNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function asStartTimeNsString(raw: unknown): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return /^[1-9]\d{0,19}$/.test(trimmed) ? trimmed : "";
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
    return String(raw);
  }
  return "";
}

function asOwnershipSource(
  raw: unknown,
): DesktopResourceOwnershipSource | undefined {
  if (
    raw === "managed_env" ||
    raw === "native_lease" ||
    raw === "daemon_descendant" ||
    raw === "pgid_hint" ||
    raw === "path_hint"
  ) {
    return raw;
  }
  return undefined;
}

function asLoadAvg(raw: unknown): readonly [number, number, number] {
  if (Array.isArray(raw) && raw.length >= 3) {
    return [
      Math.round(asNonNeg(raw[0]) * 100) / 100,
      Math.round(asNonNeg(raw[1]) * 100) / 100,
      Math.round(asNonNeg(raw[2]) * 100) / 100,
    ];
  }
  const fallback = os.loadavg();
  return [
    Math.round((fallback[0] ?? 0) * 100) / 100,
    Math.round((fallback[1] ?? 0) * 100) / 100,
    Math.round((fallback[2] ?? 0) * 100) / 100,
  ];
}

function mapPolicyFromDaemon(
  raw: RawDaemonPolicy | undefined,
): DesktopResourcePolicy {
  if (!raw) return DEFAULT_POLICY;
  const guard =
    raw.child_resource_guard === "conservative" ||
    raw.child_resource_guard === "off"
      ? raw.child_resource_guard
      : "balanced";
  const policySource =
    raw.policy_source === "env" || raw.policy_source === "file"
      ? raw.policy_source
      : "default";
  return {
    childResourceGuard: guard,
    pressureStaggerEnabled: raw.pressure_stagger_enabled ?? true,
    swapWarningGb:
      typeof raw.swap_warning_gb === "number" &&
      Number.isFinite(raw.swap_warning_gb)
        ? Math.round(raw.swap_warning_gb * 10) / 10
        : 4,
    swapCriticalGb:
      typeof raw.swap_critical_gb === "number" &&
      Number.isFinite(raw.swap_critical_gb)
        ? Math.round(raw.swap_critical_gb * 10) / 10
        : 8,
    ramWarningAvailPct:
      typeof raw.ram_warning_avail_pct === "number"
        ? Math.round(raw.ram_warning_avail_pct)
        : 15,
    ramCriticalAvailPct:
      typeof raw.ram_critical_avail_pct === "number"
        ? Math.round(raw.ram_critical_avail_pct)
        : 8,
    residentIdleTtlMinutes:
      typeof raw.resident_idle_ttl_minutes === "number"
        ? Math.round(raw.resident_idle_ttl_minutes)
        : 15,
    sharedResidentIdleCap:
      typeof raw.shared_resident_idle_cap === "number"
        ? Math.round(raw.shared_resident_idle_cap)
        : 6,
    updatedAtMs: asNonNeg(raw.updated_at_ms),
    policySource,
  };
}

function mapPolicyToDaemon(policy: DesktopResourcePolicy): RawDaemonPolicy {
  return {
    child_resource_guard: policy.childResourceGuard,
    pressure_stagger_enabled: policy.pressureStaggerEnabled,
    swap_warning_gb: Math.round(policy.swapWarningGb * 10) / 10,
    swap_critical_gb: Math.round(policy.swapCriticalGb * 10) / 10,
    ram_warning_avail_pct: Math.round(policy.ramWarningAvailPct),
    ram_critical_avail_pct: Math.round(policy.ramCriticalAvailPct),
    resident_idle_ttl_minutes: Math.round(policy.residentIdleTtlMinutes),
    shared_resident_idle_cap: Math.round(policy.sharedResidentIdleCap),
  };
}

function mapProcessNode(raw: RawDaemonProcessNode): DesktopResourceProcessNode {
  const category: DesktopResourceCategory =
    raw.category === "active_tasks" ||
    raw.category === "parked_residents" ||
    raw.category === "local_models" ||
    raw.category === "orphans"
      ? raw.category
      : "core_engine";
  const role: DesktopResourceRole =
    raw.role === "core" ||
    raw.role === "agent" ||
    raw.role === "harness" ||
    raw.role === "shell" ||
    raw.role === "build" ||
    raw.role === "browser" ||
    raw.role === "resident" ||
    raw.role === "model" ||
    raw.role === "orphan"
      ? raw.role
      : "helper";
  const killScope =
    raw.kill_scope === "tree" ||
    raw.kill_scope === "operation" ||
    raw.kill_scope === "model"
      ? raw.kill_scope
      : "none";
  const ownershipSource = asOwnershipSource(raw.ownership_source);
  return {
    pid: Math.max(0, Math.round(raw.pid ?? 0)),
    ppid: Math.max(0, Math.round(raw.ppid ?? 0)),
    pgid: Math.max(0, Math.round(raw.pgid ?? 0)),
    startTimeNs: asStartTimeNsString(raw.start_time_ns),
    name: typeof raw.name === "string" ? raw.name : "process",
    role,
    category,
    attributionTier: Math.max(1, Math.round(raw.attribution_tier ?? 1)),
    ...(ownershipSource ? { ownershipSource } : {}),
    commandSummary:
      typeof raw.command_summary === "string" ? raw.command_summary : "",
    source: "daemon",
    ...(raw.operation_id ? { operationId: raw.operation_id } : {}),
    ...(raw.agent_id ? { agentId: raw.agent_id } : {}),
    ...(raw.workitem_id ? { workitemId: raw.workitem_id } : {}),
    ...(raw.runtime_type ? { runtimeType: raw.runtime_type } : {}),
    memoryBytes: asNonNeg(raw.memory_bytes),
    subtreeMemoryBytes: asNonNeg(raw.subtree_memory_bytes ?? raw.memory_bytes),
    cpuPct: Math.round(asNonNeg(raw.cpu_pct) * 10) / 10,
    metricsAvailable: true,
    elapsedMs: asNonNeg(raw.elapsed_ms),
    isOrphan: Boolean(raw.is_orphan),
    canKill: Boolean(raw.can_kill),
    killScope,
    ...(Array.isArray(raw.children) && raw.children.length > 0
      ? { children: raw.children.map(mapProcessNode) }
      : {}),
  };
}

function indexProcessNodesByPid(
  nodes: readonly DesktopResourceProcessNode[],
  out: Map<number, DesktopResourceProcessNode> = new Map(),
): Map<number, DesktopResourceProcessNode> {
  for (const node of nodes) {
    out.set(node.pid, node);
    if (node.children && node.children.length > 0) {
      indexProcessNodesByPid(node.children, out);
    }
  }
  return out;
}

function classifyElectronMetric(metric: ElectronProcessMetricLike): {
  id: string;
  label: string;
  labelKey: string;
  serviceDetail?: string;
} {
  const kind = metric.type.toLowerCase();
  if (kind === "browser") {
    return {
      id: `electron-main-${metric.pid}`,
      label: "Desktop Shell (Main)",
      labelKey: "core_service.electron_main",
    };
  }
  if (kind === "gpu") {
    return {
      id: `electron-gpu-${metric.pid}`,
      label: "Desktop GPU Process",
      labelKey: "core_service.electron_gpu",
    };
  }
  if (kind === "tab") {
    return {
      id: `electron-renderer-${metric.pid}`,
      label: "Desktop Renderer",
      labelKey: "core_service.electron_renderer",
    };
  }
  return {
    id: `electron-utility-${metric.pid}`,
    label: metric.serviceName
      ? `Desktop Utility (${metric.serviceName})`
      : "Desktop Utility",
    labelKey: "core_service.electron_utility",
    ...(metric.serviceName ? { serviceDetail: metric.serviceName } : {}),
  };
}

function electronMetricBytes(metric: ElectronProcessMetricLike): number {
  const kb = metric.memory?.workingSetSize ?? metric.memory?.privateBytes ?? 0;
  return kb > 0 ? Math.round(kb * 1024) : 0;
}

async function defaultInspectLocalServices(
  home: string,
): Promise<readonly NativeServiceMetric[]> {
  const instance = await loadInstance({ name: LOCAL_INSTANCE, home }).catch(
    () => undefined,
  );
  if (!instance?.root) return [];
  const states = await inspectNativeProcesses(
    instance.root,
    NATIVE_SERVICES,
  ).catch(() => []);
  return NATIVE_SERVICES.map((id, idx) => {
    const state = states[idx];
    return {
      id,
      running: Boolean(state?.running),
      ...(typeof state?.pid === "number" ? { pid: state.pid } : {}),
    };
  });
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
        name: label,
        role: "core",
        category: "core_engine",
        attributionTier: 1,
        commandSummary: `Electron ${metric.type}${metric.name ? ` (${metric.name})` : ""}`,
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
    const home = this.#options.resolveLocalServerHome?.();
    if (!home) return [];
    const inspector =
      this.#options.inspectLocalServices ?? defaultInspectLocalServices;
    return inspector(home).catch(() => []);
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

      const restartable = RESTARTABLE_LOCAL_SERVICES.has(item.id);
      const meta = NATIVE_SERVICE_META[item.id] ?? {
        label: item.id,
        labelKey: `core_service.${item.id}`,
      };
      services.push({
        id: item.id,
        label: meta.label,
        labelKey: meta.labelKey,
        source: "local-server",
        ...(pid !== undefined ? { pid } : {}),
        memoryBytes: memBytes,
        cpuPct,
        running: item.running,
        canRestart: restartable,
        ...(restartable
          ? { restartServiceId: item.id as DesktopCoreServiceRestartId }
          : {}),
      });
      if (item.running && pid !== undefined) {
        const hasMetrics = memBytes !== null;
        nodes.push({
          pid,
          ppid: 1,
          pgid: 0,
          startTimeNs: extra ? asStartTimeNsString(extra.start_time_ns) : "",
          name: item.id,
          role: "core",
          category: "core_engine",
          attributionTier: 1,
          commandSummary: meta.label,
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

  async getHealth(): Promise<DesktopResourceHealth> {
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
    this.#options.onHealthUpdated?.(health);
    return health;
  }

  async getSnapshot(): Promise<DesktopResourceSnapshot> {
    const now = this.#now();
    const [electron, rawNativeServices] = await Promise.all([
      Promise.resolve(this.#collectElectronMetrics()),
      this.#inspectRawLocalServices(),
    ]);

    const extraPids = rawNativeServices
      .filter(
        (svc) =>
          svc.running &&
          typeof svc.pid === "number" &&
          svc.pid > 1 &&
          svc.memoryBytes === undefined,
      )
      .map((svc) => svc.pid as number);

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
      label: "Local Computer Daemon",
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
        await this.#options.restartCoreService(request.serviceId);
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
    const rawJson = JSON.stringify(
      {
        schema: "lingerx.resource-diagnostics/v1",
        exportedAt: new Date(this.#now()).toISOString(),
        snapshot: sanitizedSnapshot,
      },
      null,
      2,
    );
    const localHome = this.#options.resolveLocalServerHome?.();
    const homes = [
      ...(this.#options.resolveDiagnosticHomes?.() ?? []),
      ...(localHome ? [localHome] : []),
    ];
    const safeText = await redactDiagnosticPayloadText(rawJson, {
      homes,
      userHome: this.#options.homeDir,
      extraSecrets: this.#options.extraRedactionSecrets?.() ?? [],
    });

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
