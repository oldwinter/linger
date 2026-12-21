import os from "node:os";

import type {
  DesktopResourceCategory,
  DesktopResourceOwnershipSource,
  DesktopResourcePolicy,
  DesktopResourcePressure,
  DesktopResourceProcessNode,
  DesktopResourceRole,
} from "../shared/resource-manager-api.js";

export const DEFAULT_POLICY: DesktopResourcePolicy = {
  childResourceGuard: "balanced",
  pressureStaggerEnabled: false,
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

export interface RawDaemonHealth {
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
  daemon_instance_id?: string;
  daemon_started_at_ms?: number;
  daemon_boot_token?: string;
}

export interface RawDaemonPIDMetric {
  pid?: number;
  start_time_ns?: unknown;
  memory_bytes?: number;
  cpu_pct?: number;
  elapsed_ms?: number;
}

export interface RawDaemonProcessNode {
  pid?: number;
  ppid?: number;
  pgid?: number;
  start_time_ns?: unknown;
  name?: string;
  binary_name?: string;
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

export interface RawDaemonPolicy {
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

export interface RawDaemonSnapshot {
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

export function asPressure(raw: unknown): DesktopResourcePressure {
  if (raw === "warning" || raw === "critical") return raw;
  return "normal";
}

export function asNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

export function asStartTimeNsString(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  return /^[1-9]\d{0,19}$/.test(trimmed) ? trimmed : "";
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

export function asLoadAvg(raw: unknown): readonly [number, number, number] {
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

export function mapPolicyFromDaemon(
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
    pressureStaggerEnabled: raw.pressure_stagger_enabled ?? false,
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

export function mapPolicyToDaemon(
  policy: DesktopResourcePolicy,
): RawDaemonPolicy {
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

export function mapProcessNode(
  raw: RawDaemonProcessNode,
): DesktopResourceProcessNode {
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
    ...(typeof raw.binary_name === "string" && raw.binary_name.trim()
      ? { binaryName: raw.binary_name.trim() }
      : {}),
    role,
    roleKey: `process_role.${role}`,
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

export function indexProcessNodesByPid(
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

export function classifyElectronMetric(metric: ElectronProcessMetricLike): {
  id: string;
  label: string;
  labelKey: string;
  serviceDetail?: string;
} {
  const kind = metric.type.toLowerCase();
  if (kind === "browser") {
    const id = `electron-main-${metric.pid}`;
    return {
      id,
      label: id,
      labelKey: "core_service.electron_main",
    };
  }
  if (kind === "gpu") {
    const id = `electron-gpu-${metric.pid}`;
    return {
      id,
      label: id,
      labelKey: "core_service.electron_gpu",
    };
  }
  if (kind === "tab") {
    const id = `electron-renderer-${metric.pid}`;
    return {
      id,
      label: id,
      labelKey: "core_service.electron_renderer",
    };
  }
  const id = `electron-utility-${metric.pid}`;
  return {
    id,
    label: id,
    labelKey: "core_service.electron_utility",
    ...(metric.serviceName ? { serviceDetail: metric.serviceName } : {}),
  };
}

export function electronMetricBytes(metric: ElectronProcessMetricLike): number {
  const kb = metric.memory?.workingSetSize ?? metric.memory?.privateBytes ?? 0;
  return kb > 0 ? Math.round(kb * 1024) : 0;
}
