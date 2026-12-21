export type ResourcePressure = "normal" | "warning" | "critical";

export type ChildResourceGuardMode = "balanced" | "conservative" | "off";

export type ResourceCategory =
  | "core_engine"
  | "active_tasks"
  | "parked_residents"
  | "local_models"
  | "orphans";

export type ResourceRole =
  | "core"
  | "agent"
  | "harness"
  | "shell"
  | "build"
  | "browser"
  | "resident"
  | "model"
  | "orphan"
  | "helper";

export type ResourceKillScope = "none" | "tree" | "operation" | "model";

export type ResourceOwnershipSource =
  | "managed_env"
  | "native_lease"
  | "daemon_descendant"
  | "pgid_hint"
  | "path_hint";

export type CoreServiceRestartId =
  | "node-services"
  | "teamhub"
  | "computer-daemon";

export interface ResourceHealth {
  readonly sampledAtMs: number;
  readonly daemonReachable: boolean;
  readonly hostMemoryPressure: ResourcePressure;
  readonly hostRamTotalBytes: number;
  readonly hostRamAvailableBytes: number;
  readonly hostRamUsedBytes: number;
  readonly hostSwapUsedBytes: number;
  readonly hostSwapTotalBytes: number;
  readonly hostCompressedBytes: number;
  readonly loadAvg: readonly [number, number, number];
  readonly activeOperationsCount: number;
  readonly parkedResidentsCount: number;
  readonly loadedModelsCount: number;
  readonly knownOrphanCount: number;
  readonly knownOrphanBytes: number;
  readonly reclaimableEstimateBytes: number;
  readonly backpressureActive: boolean;
  readonly electronMemoryBytes: number;
  readonly nativeServicesMemoryBytes: number;
  readonly totalLingerXMemoryBytes: number;
}

export interface ResourceHostMetrics {
  readonly platform: string;
  readonly ramTotalBytes: number;
  readonly ramUsedBytes: number;
  readonly ramAvailableBytes: number;
  readonly compressedBytes: number;
  readonly swapUsedBytes: number;
  readonly swapTotalBytes: number;
  readonly memoryPressure: ResourcePressure;
  readonly backpressureActive: boolean;
  readonly loadAvg: readonly [number, number, number];
  readonly cpuCores: number;
}

export interface ResourceSummary {
  readonly totalLingerXMemoryBytes: number;
  readonly activeTasksBytes: number;
  readonly localModelsBytes: number;
  readonly parkedResidentsBytes: number;
  readonly coreEngineBytes: number;
  readonly orphanBytes: number;
  readonly reclaimableEstimateBytes: number;
  readonly activeOperationsCount: number;
  readonly orphanCount: number;
  readonly parkedResidentsCount: number;
  readonly loadedModelsCount: number;
  readonly totalProcessCount: number;
}

export interface ResourceGroupSummary {
  readonly id: ResourceCategory;
  readonly memoryBytes: number;
  readonly processCount: number;
  readonly orphanCount: number;
}

export interface ResourceCoreService {
  readonly id: string;
  readonly label: string;
  readonly labelKey?: string;
  readonly serviceDetail?: string;
  readonly source: "electron" | "local-server" | "daemon";
  readonly pid?: number;
  readonly memoryBytes: number | null;
  readonly cpuPct: number | null;
  readonly running: boolean;
  readonly canRestart: boolean;
  readonly restartServiceId?: CoreServiceRestartId;
}

export interface ResourceTaskEntry {
  readonly operationId: string;
  readonly agentId: string;
  readonly workitemId?: string;
  readonly runtimeType: string;
  readonly elapsedMs: number;
  readonly subtreeMemoryBytes: number;
  readonly cpuPct: number;
  readonly processCount: number;
  readonly rootPids: readonly number[];
  readonly staggered: boolean;
}

export interface ResourceModelEntry {
  readonly modelId: string;
  readonly name: string;
  readonly kind: "llm" | "stt" | "tts" | "multimodal";
  readonly engine: string;
  readonly memoryBytes: number;
  readonly state: string;
  readonly canUnload: boolean;
}

export interface ResourceProcessNode {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** Exact decimal nanosecond timestamp string (safe beyond Number.MAX_SAFE_INTEGER). */
  readonly startTimeNs: string;
  readonly name: string;
  readonly binaryName?: string;
  readonly labelKey?: string;
  readonly labelDetail?: string;
  readonly role: ResourceRole;
  readonly roleKey?: string;
  readonly category: ResourceCategory;
  readonly attributionTier: number;
  readonly ownershipSource?: ResourceOwnershipSource;
  readonly commandSummary: string;
  readonly source: "daemon" | "electron" | "local-server";
  readonly operationId?: string;
  readonly agentId?: string;
  readonly workitemId?: string;
  readonly runtimeType?: string;
  readonly memoryBytes: number;
  readonly subtreeMemoryBytes: number;
  readonly cpuPct: number;
  readonly metricsAvailable?: boolean;
  readonly elapsedMs: number;
  readonly isOrphan: boolean;
  readonly canKill: boolean;
  readonly killScope: ResourceKillScope;
  readonly children?: readonly ResourceProcessNode[];
}

export interface ResourcePolicy {
  readonly childResourceGuard: ChildResourceGuardMode;
  readonly pressureStaggerEnabled: boolean;
  readonly swapWarningGb: number;
  readonly swapCriticalGb: number;
  readonly ramWarningAvailPct: number;
  readonly ramCriticalAvailPct: number;
  readonly residentIdleTtlMinutes: number;
  readonly sharedResidentIdleCap: number;
  readonly updatedAtMs: number;
  readonly policySource?: "default" | "env" | "file";
}

export interface ResourceSnapshot {
  readonly sampledAtMs: number;
  readonly daemonReachable: boolean;
  readonly host: ResourceHostMetrics;
  readonly summary: ResourceSummary;
  readonly groups: readonly ResourceGroupSummary[];
  readonly coreServices: readonly ResourceCoreService[];
  readonly tasks: readonly ResourceTaskEntry[];
  readonly models: readonly ResourceModelEntry[];
  readonly processes: readonly ResourceProcessNode[];
  readonly policy: ResourcePolicy;
}

export type ResourceActionRequest =
  | { readonly action: "stop_operation"; readonly operationId: string }
  | {
      readonly action: "terminate_tree" | "kill_tree";
      readonly pid: number;
      /** Exact decimal nanosecond timestamp string from snapshot. */
      readonly startTimeNs: string;
    }
  | { readonly action: "reap_orphans" }
  | { readonly action: "evict_idle_residents" }
  | { readonly action: "unload_idle_models"; readonly modelId?: string }
  | { readonly action: "one_click_relief" }
  | {
      readonly action: "restart_core_service";
      readonly serviceId: CoreServiceRestartId;
    };

export interface ResourceActionFailure {
  readonly target?: string;
  readonly code: string;
  readonly reason?: string;
}

export interface ResourceActionResult {
  readonly ok: boolean;
  readonly partial?: boolean;
  readonly action: string;
  readonly requestedCount?: number;
  readonly confirmedCount?: number;
  readonly failedCount?: number;
  readonly affectedCount: number;
  readonly reclaimedBytesEstimate: number;
  readonly orphansReaped?: number;
  readonly residentsEvicted?: number;
  readonly modelsUnloaded?: number;
  readonly serviceId?: CoreServiceRestartId;
  readonly messageKey?: string;
  readonly message?: string;
  readonly errorCode?: string;
  readonly failures?: readonly ResourceActionFailure[];
}

export type ResourceExportResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly filename: string;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly code: "CANCELLED" | "EXPORT_FAILED";
      readonly message?: string;
    };

export interface WebDesktopResourcesApi {
  getHealth(): Promise<ResourceHealth>;
  getSnapshot(): Promise<ResourceSnapshot>;
  runAction(request: ResourceActionRequest): Promise<ResourceActionResult>;
  getPolicy(): Promise<ResourcePolicy>;
  setPolicy(policy: ResourcePolicy): Promise<ResourcePolicy>;
  exportSnapshot(): Promise<ResourceExportResult>;
}

export const DEFAULT_RESOURCE_POLICY: ResourcePolicy = {
  childResourceGuard: "balanced",
  pressureStaggerEnabled: false,
  swapWarningGb: 4,
  swapCriticalGb: 8,
  ramWarningAvailPct: 15,
  ramCriticalAvailPct: 8,
  residentIdleTtlMinutes: 15,
  sharedResidentIdleCap: 6,
  updatedAtMs: 0,
};

export function getDesktopResourcesApi(): WebDesktopResourcesApi | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as { lingerDesktop?: { resources?: WebDesktopResourcesApi } })
    .lingerDesktop?.resources;
}

export function formatResourceMemory(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gib = bytes / 1024 ** 3;
  if (gib >= 10) return `${gib.toFixed(1)} GB`;
  if (gib >= 1) return `${gib.toFixed(2)} GB`;
  const mib = bytes / 1024 ** 2;
  if (mib >= 1) return `${Math.round(mib)} MB`;
  const kib = Math.max(1, Math.round(bytes / 1024));
  return `${kib} KB`;
}

export function formatShortGigabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.0 GB";
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** Compact Orca-style memory readout (e.g. `3.2 GB`, `495 MB`, `0 MB`). */
export function formatCompactMemory(
  bytes: number,
  metricsAvailable?: boolean,
): string {
  if (metricsAvailable === false) return "—";
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const gib = bytes / 1024 ** 3;
  if (gib >= 1) return `${gib.toFixed(1)} GB`;
  const mib = bytes / 1024 ** 2;
  if (mib >= 1) return `${Math.round(mib)} MB`;
  const kib = Math.max(1, Math.round(bytes / 1024));
  return `${kib} KB`;
}

/** Compact Orca-style CPU readout (`0%`, `<1%`, `13%`). */
export function formatCompactCpu(
  cpuPct: number,
  metricsAvailable?: boolean,
): string {
  if (metricsAvailable === false) return "—";
  if (!Number.isFinite(cpuPct) || cpuPct < 0.05) return "0%";
  if (cpuPct < 1) return "<1%";
  return `${Math.round(cpuPct)}%`;
}

export function formatElapsedTime(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return "< 1s";
  const totalSec = Math.floor(elapsedMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return `${hrs}h ${remMins}m`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export function computeUsagePct(used: number, total: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
}

export function isValidStartTimeNs(value: string): boolean {
  return /^[1-9]\d{0,19}$/.test(value);
}

export function roundSwapGb(value: number): number {
  return Math.round(value * 10) / 10;
}

export function normalizeResourcePolicy(
  policy: ResourcePolicy,
): ResourcePolicy {
  return {
    childResourceGuard: policy.childResourceGuard,
    pressureStaggerEnabled: Boolean(policy.pressureStaggerEnabled),
    swapWarningGb: roundSwapGb(policy.swapWarningGb),
    swapCriticalGb: roundSwapGb(policy.swapCriticalGb),
    ramWarningAvailPct: Math.round(policy.ramWarningAvailPct),
    ramCriticalAvailPct: Math.round(policy.ramCriticalAvailPct),
    residentIdleTtlMinutes: Math.round(policy.residentIdleTtlMinutes),
    sharedResidentIdleCap: Math.round(policy.sharedResidentIdleCap),
    updatedAtMs: policy.updatedAtMs,
    ...(policy.policySource ? { policySource: policy.policySource } : {}),
  };
}

export function policyFingerprint(policy: ResourcePolicy): string {
  const n = normalizeResourcePolicy(policy);
  return JSON.stringify({
    childResourceGuard: n.childResourceGuard,
    pressureStaggerEnabled: n.pressureStaggerEnabled,
    swapWarningGb: n.swapWarningGb,
    swapCriticalGb: n.swapCriticalGb,
    ramWarningAvailPct: n.ramWarningAvailPct,
    ramCriticalAvailPct: n.ramCriticalAvailPct,
    residentIdleTtlMinutes: n.residentIdleTtlMinutes,
    sharedResidentIdleCap: n.sharedResidentIdleCap,
  });
}

export interface ResourceFeedback {
  readonly tone: "success" | "warning" | "danger";
  readonly text: string;
}

export type ResourceActionHandler = (
  request: ResourceActionRequest,
  key?: string,
) => Promise<void>;

export function resourceStatusToneClass(
  tone: "success" | "warning" | "danger",
): string {
  if (tone === "danger") {
    return [
      "border-[var(--app-status-danger-border)]",
      "bg-[var(--app-status-danger-surface)]",
      "text-[var(--app-status-danger-text)]",
    ].join(" ");
  }
  if (tone === "warning") {
    return [
      "border-[var(--app-status-warning-border)]",
      "bg-[var(--app-status-warning-surface)]",
      "text-[var(--app-status-warning-text)]",
    ].join(" ");
  }
  return [
    "border-[var(--app-status-success-border)]",
    "bg-[var(--app-status-success-surface)]",
    "text-[var(--app-status-success-text)]",
  ].join(" ");
}
