export type DesktopResourcePressure = "normal" | "warning" | "critical";

export type DesktopChildResourceGuardMode = "balanced" | "conservative" | "off";

export type DesktopResourceCategory =
  | "core_engine"
  | "active_tasks"
  | "parked_residents"
  | "local_models"
  | "orphans";

export type DesktopResourceRole =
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

export type DesktopResourceKillScope = "none" | "tree" | "operation" | "model";

export type DesktopResourceOwnershipSource =
  | "managed_env"
  | "native_lease"
  | "daemon_descendant"
  | "pgid_hint"
  | "path_hint";

export const ALLOWED_RESTART_CORE_SERVICES = [
  "node-services",
  "teamhub",
  "computer-daemon",
] as const;

export type DesktopCoreServiceRestartId =
  (typeof ALLOWED_RESTART_CORE_SERVICES)[number];

export interface DesktopResourceHealth {
  readonly sampledAtMs: number;
  readonly daemonReachable: boolean;
  readonly hostMemoryPressure: DesktopResourcePressure;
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

export interface DesktopResourceHostMetrics {
  readonly platform: string;
  readonly ramTotalBytes: number;
  readonly ramUsedBytes: number;
  readonly ramAvailableBytes: number;
  readonly compressedBytes: number;
  readonly swapUsedBytes: number;
  readonly swapTotalBytes: number;
  readonly memoryPressure: DesktopResourcePressure;
  readonly backpressureActive: boolean;
  readonly loadAvg: readonly [number, number, number];
  readonly cpuCores: number;
}

export interface DesktopResourceSummary {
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

export interface DesktopResourceGroupSummary {
  readonly id: DesktopResourceCategory;
  readonly memoryBytes: number;
  readonly processCount: number;
  readonly orphanCount: number;
}

export interface DesktopResourceCoreService {
  readonly id: string;
  readonly label: string;
  readonly labelKey?: string;
  readonly serviceDetail?: string;
  readonly source: "electron" | "local-server" | "daemon";
  readonly pid?: number;
  readonly memoryBytes: number | null;
  readonly cpuPct: number | null;
  readonly running: boolean;
  readonly status?: "running" | "stopped" | "unknown";
  readonly inspectionError?: string;
  readonly canRestart: boolean;
  readonly restartServiceId?: DesktopCoreServiceRestartId;
}

export interface DesktopResourceTaskEntry {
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

export interface DesktopResourceModelEntry {
  readonly modelId: string;
  readonly name: string;
  readonly kind: "llm" | "stt" | "tts" | "multimodal";
  readonly engine: string;
  readonly memoryBytes: number;
  readonly state: string;
  readonly canUnload: boolean;
}

export interface DesktopResourceProcessNode {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  /** Exact decimal nanosecond timestamp string (safe beyond Number.MAX_SAFE_INTEGER). */
  readonly startTimeNs: string;
  readonly name: string;
  readonly binaryName?: string;
  readonly labelKey?: string;
  readonly labelDetail?: string;
  readonly role: DesktopResourceRole;
  readonly roleKey?: string;
  readonly category: DesktopResourceCategory;
  readonly attributionTier: number;
  readonly ownershipSource?: DesktopResourceOwnershipSource;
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
  readonly killScope: DesktopResourceKillScope;
  readonly children?: readonly DesktopResourceProcessNode[];
}

export interface DesktopResourcePolicy {
  readonly childResourceGuard: DesktopChildResourceGuardMode;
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

export interface DesktopResourceSnapshot {
  readonly sampledAtMs: number;
  readonly snapshotSeq?: number;
  readonly daemonReachable: boolean;
  readonly host: DesktopResourceHostMetrics;
  readonly summary: DesktopResourceSummary;
  readonly groups: readonly DesktopResourceGroupSummary[];
  readonly coreServices: readonly DesktopResourceCoreService[];
  readonly tasks: readonly DesktopResourceTaskEntry[];
  readonly models: readonly DesktopResourceModelEntry[];
  readonly processes: readonly DesktopResourceProcessNode[];
  readonly policy: DesktopResourcePolicy;
}

export type DesktopResourceActionRequest =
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
      readonly serviceId: DesktopCoreServiceRestartId;
    };

export interface DesktopResourceActionFailure {
  readonly target?: string;
  readonly code: string;
  readonly reason?: string;
}

export interface DesktopResourceActionResult {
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
  readonly serviceId?: DesktopCoreServiceRestartId;
  readonly messageKey?: string;
  readonly message?: string;
  readonly errorCode?: string;
  readonly failures?: readonly DesktopResourceActionFailure[];
}

export type DesktopResourceExportResult =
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

export interface DesktopResourcesApi {
  getHealth(): Promise<DesktopResourceHealth>;
  getSnapshot(): Promise<DesktopResourceSnapshot>;
  runAction(
    request: DesktopResourceActionRequest,
  ): Promise<DesktopResourceActionResult>;
  getPolicy(): Promise<DesktopResourcePolicy>;
  setPolicy(policy: DesktopResourcePolicy): Promise<DesktopResourcePolicy>;
  exportSnapshot(): Promise<DesktopResourceExportResult>;
}

export const RESOURCE_MANAGER_IPC = {
  resourcesGetHealth: "resources.get-health",
  resourcesGetSnapshot: "resources.get-snapshot",
  resourcesRunAction: "resources.run-action",
  resourcesGetPolicy: "resources.get-policy",
  resourcesSetPolicy: "resources.set-policy",
  resourcesExportSnapshot: "resources.export-snapshot",
} as const;
