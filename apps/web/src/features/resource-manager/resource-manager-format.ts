import type { Translation } from "@/i18n/language";

import {
  formatResourceMemory,
  type ChildResourceGuardMode,
  type CoreServiceRestartId,
  type ResourceActionRequest,
  type ResourceActionResult,
  type ResourceCoreService,
  type ResourceFeedback,
  type ResourcePressure,
  type ResourceProcessNode,
  type ResourceRole,
} from "./resource-manager-client";
import { resourceManagerMessages as m } from "./resource-manager.messages";

type Translate = Translation["t"];

export function formatCoreServiceLabel(
  service: Pick<
    ResourceCoreService,
    "id" | "label" | "labelKey" | "serviceDetail"
  >,
  t: Translate,
): string {
  const key =
    service.labelKey ?? `core_service.${service.id.replace(/-/g, "_")}`;
  switch (key) {
    case "core_service.electron_main":
      return t(m.coreServiceElectronMain);
    case "core_service.electron_gpu":
      return t(m.coreServiceElectronGpu);
    case "core_service.electron_renderer":
      return t(m.coreServiceElectronRenderer);
    case "core_service.electron_utility":
      return service.serviceDetail
        ? t(m.coreServiceElectronUtilityNamed, { name: service.serviceDetail })
        : t(m.coreServiceElectronUtility);
    case "core_service.computer_daemon":
      return t(m.coreServiceComputerDaemon);
    case "core_service.teamhub":
      return t(m.coreServiceTeamhub);
    case "core_service.node_services":
      return t(m.coreServiceNodeServices);
    case "core_service.web":
      return t(m.coreServiceWeb);
    case "core_service.postgres":
      return t(m.coreServicePostgres);
    default:
      return service.label;
  }
}

export function formatRestartServiceLabel(
  serviceId: CoreServiceRestartId | undefined,
  t: Translate,
): string {
  switch (serviceId) {
    case "computer-daemon":
      return t(m.coreServiceComputerDaemon);
    case "teamhub":
      return t(m.coreServiceTeamhub);
    case "node-services":
      return t(m.coreServiceNodeServices);
    default:
      return t(m.coreEngineTitle);
  }
}

export function formatPressureLabel(
  pressure: ResourcePressure,
  t: Translate,
): string {
  switch (pressure) {
    case "critical":
      return t(m.expertPressureCritical);
    case "warning":
      return t(m.expertPressureWarning);
    default:
      return t(m.expertPressureNormal);
  }
}

export function formatGuardModeLabel(
  mode: ChildResourceGuardMode,
  t: Translate,
): string {
  switch (mode) {
    case "conservative":
      return t(m.policyGuardConservative);
    case "off":
      return t(m.policyGuardOff);
    default:
      return t(m.policyGuardBalanced);
  }
}

function formatErrorByCode(
  errorCode: string | undefined,
  t: Translate,
): string {
  switch ((errorCode ?? "").toLowerCase()) {
    case "daemon_unreachable":
      return t(m.actionErrorDaemonUnreachable);
    case "forbidden_service":
      return t(m.actionErrorForbiddenService);
    case "operation_not_found":
      return t(m.actionStopTaskNotFound);
    case "identity_mismatch":
    case "pid_reused":
      return t(m.actionErrorIdentityMismatch);
    case "target_not_killable":
    case "scope_mismatch":
    case "foreign_daemon":
      return t(m.actionErrorTargetNotKillable);
    case "model_busy":
    case "model_pinned":
    case "model_unload_refused":
      return t(m.actionErrorModelBusy);
    default:
      return t(m.actionFailed);
  }
}

export function formatProcessNodeLabel(
  node: Pick<ResourceProcessNode, "name" | "labelKey" | "labelDetail">,
  t: Translate,
): string {
  if (node.labelKey) {
    return formatCoreServiceLabel(
      {
        id: node.name,
        label: node.name,
        labelKey: node.labelKey,
        ...(node.labelDetail ? { serviceDetail: node.labelDetail } : {}),
      },
      t,
    );
  }
  return node.name;
}

export function formatProcessRoleLabel(
  role: ResourceRole,
  roleKey: string | undefined,
  isOrphan: boolean,
  t: Translate,
): string {
  if (isOrphan) {
    return t(m.expertOrphanBadge);
  }
  const key = roleKey ?? `process_role.${role}`;
  switch (key) {
    case "process_role.core":
      return t(m.processRoleCore);
    case "process_role.agent":
      return t(m.processRoleAgent);
    case "process_role.harness":
      return t(m.processRoleHarness);
    case "process_role.shell":
      return t(m.processRoleShell);
    case "process_role.build":
      return t(m.processRoleBuild);
    case "process_role.browser":
      return t(m.processRoleBrowser);
    case "process_role.resident":
      return t(m.processRoleResident);
    case "process_role.model":
      return t(m.processRoleModel);
    case "process_role.orphan":
      return t(m.processRoleOrphan);
    default:
      return t(m.processRoleHelper);
  }
}

export function formatActionFeedback(
  request: ResourceActionRequest,
  result: ResourceActionResult,
  t: Translate,
): ResourceFeedback {
  // Prioritize partial failure feedback even when result.ok === false so the
  // user sees exact confirmed/failed counts instead of a generic failure banner.
  if (result.partial || result.messageKey === "action_partial") {
    return {
      tone: "warning",
      text: t(m.actionPartialSummary, {
        confirmed: result.confirmedCount ?? result.affectedCount,
        failed: result.failedCount ?? 1,
      }),
    };
  }
  if (!result.ok) {
    return {
      tone: "danger",
      text: formatErrorByCode(result.errorCode, t),
    };
  }
  if (result.messageKey === "nothing_to_clean") {
    return {
      tone: "success",
      text: t(m.oneClickReliefNothing),
    };
  }
  switch (request.action) {
    case "one_click_relief":
      return {
        tone: "success",
        text:
          result.reclaimedBytesEstimate > 0 || result.affectedCount > 0
            ? t(m.oneClickReliefDone, {
                size: formatResourceMemory(result.reclaimedBytesEstimate),
              })
            : t(m.oneClickReliefNothing),
      };
    case "reap_orphans":
      return {
        tone: "success",
        text:
          (result.orphansReaped ?? result.affectedCount) > 0
            ? t(m.orphansCleaned, {
                count: result.orphansReaped ?? result.affectedCount,
              })
            : t(m.oneClickReliefNothing),
      };
    case "stop_operation":
      return {
        tone: "success",
        text: t(m.actionStopTaskDone),
      };
    case "terminate_tree":
      return {
        tone: "success",
        text: t(m.actionTerminateDone),
      };
    case "kill_tree":
      return {
        tone: "success",
        text: t(m.actionKillDone),
      };
    case "evict_idle_residents":
      return {
        tone: "success",
        text:
          (result.residentsEvicted ?? result.affectedCount) > 0
            ? t(m.actionResidentsEvicted, {
                count: result.residentsEvicted ?? result.affectedCount,
              })
            : t(m.oneClickReliefNothing),
      };
    case "unload_idle_models":
      return {
        tone: "success",
        text:
          (result.modelsUnloaded ?? result.affectedCount) > 0
            ? t(m.actionModelsUnloaded, {
                count: result.modelsUnloaded ?? result.affectedCount,
              })
            : t(m.oneClickReliefNothing),
      };
    case "restart_core_service":
      return {
        tone: "success",
        text: t(m.actionRestartServiceDone, {
          service: formatRestartServiceLabel(
            result.serviceId ?? request.serviceId,
            t,
          ),
        }),
      };
  }
}
