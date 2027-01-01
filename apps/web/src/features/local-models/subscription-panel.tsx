import { ArrowDown01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, useId, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import {
  appNames,
  appStatus,
  runtimeStatusLabels,
} from "@/features/local-computer/computer-readiness";
import { LocalRuntimeAuthenticationGuidance } from "@/features/local-computer/local-runtime-authentication-guidance";
import { RuntimeLogo } from "@/features/local-computer/runtime-logo";
import { useInterfaceMode as useLocalModelsInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  modelSourceRuntimeLabels,
  runtimeOverrideEnvVarNames,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { joinList } from "./local-models-rules";
import type { ModelSourceSwitcher } from "./model-source-panel";
import {
  normalizeComputerSubscriptionRuntimes,
  normalizeModelSourceAgents,
  type ModelSourceAgentScope,
  type ModelSourceComputerAgent,
  type ModelSourceOnBusy,
  type ModelSourceStatus,
  type ModelSourceSwitchRequest,
} from "./model-source-queries";
import { AntigravityAccountsCard } from "./antigravity-accounts-card";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];
type SubscriptionRuntime = Exclude<ModelSourceStatus["runtime"], "pi">;

const SUBSCRIPTION_RUNTIMES: readonly SubscriptionRuntime[] = [
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "cursor",
  "opencode",
  "hermes",
  "dsh",
];

const DEFAULT_MODEL_VALUE = "__default__";
const EMPTY_TAKEN_OVER_RUNTIMES: ReadonlySet<string> = new Set();

const effortMessages: Readonly<Record<string, Message>> = {
  high: m.subscriptionEffortHigh,
  low: m.subscriptionEffortLow,
  max: m.subscriptionEffortMaximum,
  medium: m.subscriptionEffortMedium,
  minimal: m.subscriptionEffortMinimal,
  none: m.subscriptionEffortNone,
  off: m.subscriptionEffortOff,
  ultra: m.subscriptionEffortUltra,
  xhigh: m.subscriptionEffortExtraHigh,
};

function formatEffortLabel(value: string, t: Translate): string {
  if (Object.hasOwn(effortMessages, value)) {
    return t(effortMessages[value]!);
  }
  const words = value.replace(/[_-]+/gu, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : value;
}

export interface ResolvedSubscriptionStatus {
  activeRuntime: ModelSourceStatus["runtime"] | undefined;
  activeRuntimeReady: boolean;
  status: ModelSourceStatus;
}

/**
 * Resolves the effective active subscription runtime against the Computer's
 * live runtime inventory. An unconfigured daemon fallback (`runtime_model: ""`)
 * pointing at an uninstalled runtime maps to the ready subscription runtime so
 * Codex-only or BYOR-only hosts never show an uninstalled CLI as "In use".
 */
export function resolveSubscriptionStatus(
  status: ModelSourceStatus,
  computer?: InventoryComputer,
): ResolvedSubscriptionStatus {
  if (status.mode !== "subscription") {
    return { activeRuntime: undefined, activeRuntimeReady: true, status };
  }
  const runtimes = normalizeComputerSubscriptionRuntimes(computer?.runtimes);
  if (!computer || runtimes.length === 0) {
    return { activeRuntime: status.runtime, activeRuntimeReady: true, status };
  }
  const safeComputer =
    computer.runtimes === runtimes ? computer : { ...computer, runtimes };
  const reportedReady =
    status.runtime !== "pi" &&
    appStatus(safeComputer, status.runtime) === "ready";
  if (reportedReady) {
    return { activeRuntime: status.runtime, activeRuntimeReady: true, status };
  }
  const runtimeModel =
    typeof status.runtime_model === "string" ? status.runtime_model.trim() : "";
  if (!runtimeModel) {
    const readyFallback = SUBSCRIPTION_RUNTIMES.find(
      (runtimeType) => appStatus(safeComputer, runtimeType) === "ready",
    );
    if (readyFallback) {
      return {
        activeRuntime: readyFallback,
        activeRuntimeReady: true,
        status: { ...status, runtime: readyFallback },
      };
    }
  }
  return { activeRuntime: undefined, activeRuntimeReady: false, status };
}

function statusBadgeTone(
  status: InventoryComputer["runtimes"][number]["status"],
): "danger" | "neutral" | "success" | "warning" {
  switch (status) {
    case "ready":
      return "success";
    case "authentication_required":
      return "warning";
    case "incompatible":
    case "error":
      return "danger";
    default:
      return "neutral";
  }
}

function runtimeDisplayLabel(runtime: ModelSourceStatus["runtime"]): string {
  if (typeof runtime !== "string") return "";
  return Object.hasOwn(modelSourceRuntimeLabels, runtime)
    ? modelSourceRuntimeLabels[runtime]
    : runtime;
}

function formatPendingTarget(
  pending: NonNullable<ModelSourceComputerAgent["pending_switch"]>,
  t: Translate,
): string {
  const modelText = typeof pending.model === "string" ? pending.model : "";
  const base = `${runtimeDisplayLabel(pending.runtime)} \u00b7 ${modelText}`;
  return typeof pending.reasoning_effort === "string" &&
    pending.reasoning_effort
    ? `${base} (${formatEffortLabel(pending.reasoning_effort, t)})`
    : base;
}

export function SubscriptionPanel({
  agents,
  computer,
  computerName,
  disabled,
  footerSlot,
  magpieActive = false,
  magpieTakenOverRuntimes,
  offline,
  status,
  switcher,
  tenantId,
}: {
  agents?: readonly ModelSourceComputerAgent[];
  computer?: InventoryComputer;
  computerName: string;
  disabled: boolean;
  footerSlot?: ReactNode;
  magpieActive?: boolean;
  magpieTakenOverRuntimes?: ReadonlySet<string>;
  offline: boolean;
  status: ModelSourceStatus;
  switcher: ModelSourceSwitcher;
  tenantId: string;
}) {
  const t = useT();
  const interfaceMode = useLocalModelsInterfaceMode();
  const simpleMode = interfaceMode?.simple === true;
  const modelSelectId = useId();
  const busyGroupName = useId();
  const batchOptionsId = useId();
  const computersHref = `/t/${encodeURIComponent(tenantId)}/settings/computers`;
  const takenOverSet = magpieActive
    ? (magpieTakenOverRuntimes ?? EMPTY_TAKEN_OVER_RUNTIMES)
    : EMPTY_TAKEN_OVER_RUNTIMES;
  const runtimes = normalizeComputerSubscriptionRuntimes(computer?.runtimes);
  const safeComputer = computer
    ? computer.runtimes === runtimes
      ? computer
      : { ...computer, runtimes }
    : undefined;
  const resolved = resolveSubscriptionStatus(status, safeComputer);
  const effectiveStatus = resolved.status;

  // Always show Claude Code and Codex, plus any other subscription-capable
  // runtime that is active, installed, signed out, or has a reported status.
  const visibleRuntimes = SUBSCRIPTION_RUNTIMES.filter((runtimeType) => {
    if (runtimeType === "claude" || runtimeType === "codex") return true;
    if (resolved.activeRuntime === runtimeType) {
      return true;
    }
    if (!safeComputer) return false;
    const entry = runtimes.find((item) => item.type === runtimeType);
    return Boolean(entry && entry.status !== "not_installed");
  });

  const magpieVisibleRuntimes = magpieActive
    ? visibleRuntimes.filter((runtimeType) => takenOverSet.has(runtimeType))
    : [];
  const directVisibleRuntimes = magpieActive
    ? visibleRuntimes.filter((runtimeType) => !takenOverSet.has(runtimeType))
    : visibleRuntimes;

  const readyRuntimes = visibleRuntimes.filter((runtimeType) =>
    safeComputer ? appStatus(safeComputer, runtimeType) === "ready" : true,
  );

  const defaultTargetRuntime: SubscriptionRuntime | undefined =
    resolved.activeRuntime &&
    resolved.activeRuntime !== "pi" &&
    readyRuntimes.includes(resolved.activeRuntime)
      ? resolved.activeRuntime
      : readyRuntimes[0];

  const [stateComputerId, setStateComputerId] = useState(
    computer?.computer_id ?? "",
  );
  const [chosenRuntime, setChosenRuntime] =
    useState<SubscriptionRuntime | null>(null);
  const [chosenModelByRuntime, setChosenModelByRuntime] = useState<
    Partial<Record<SubscriptionRuntime, string>>
  >({});
  const [chosenEffortByModel, setChosenEffortByModel] = useState<
    Record<string, string>
  >({});
  const [agentScope, setAgentScope] = useState<ModelSourceAgentScope>("all");
  const [selectedActorIds, setSelectedActorIds] = useState<string[] | null>(
    null,
  );
  const [onBusy, setOnBusy] = useState<ModelSourceOnBusy>("defer");
  const [batchOptionsOpen, setBatchOptionsOpen] = useState(false);
  const [confirmTerminateOpen, setConfirmTerminateOpen] = useState(false);

  const currentComputerId = computer?.computer_id ?? "";
  if (stateComputerId !== currentComputerId) {
    setStateComputerId(currentComputerId);
    setChosenRuntime(null);
    setChosenModelByRuntime({});
    setChosenEffortByModel({});
    setAgentScope("all");
    setSelectedActorIds(null);
    setOnBusy("defer");
    setBatchOptionsOpen(false);
    setConfirmTerminateOpen(false);
  }

  const selectedRuntime: SubscriptionRuntime | undefined =
    chosenRuntime && readyRuntimes.includes(chosenRuntime)
      ? chosenRuntime
      : defaultTargetRuntime;

  const selectedRuntimeEntry = selectedRuntime
    ? runtimes.find((item) => item.type === selectedRuntime)
    : undefined;
  const discoveredModels = Array.isArray(selectedRuntimeEntry?.models)
    ? selectedRuntimeEntry.models
    : [];

  const defaultModelId = (() => {
    if (discoveredModels.length === 0) return "";
    if (
      effectiveStatus.mode === "subscription" &&
      effectiveStatus.runtime === selectedRuntime &&
      effectiveStatus.runtime_model &&
      discoveredModels.some((item) => item.id === effectiveStatus.runtime_model)
    ) {
      return effectiveStatus.runtime_model;
    }
    const flaggedDefault = discoveredModels.find((item) => item.is_default);
    return flaggedDefault?.id ?? discoveredModels[0]?.id ?? "";
  })();

  const requestedModelId = selectedRuntime
    ? chosenModelByRuntime[selectedRuntime]
    : undefined;
  const selectedModelId =
    requestedModelId &&
    discoveredModels.some((item) => item.id === requestedModelId)
      ? requestedModelId
      : defaultModelId;

  const selectedModel = discoveredModels.find(
    (item) => item.id === selectedModelId,
  );
  const allowedEfforts = Array.isArray(selectedModel?.allowed_reasoning_effort)
    ? selectedModel.allowed_reasoning_effort
    : [];
  const effortKey = `${selectedRuntime ?? ""}:${selectedModelId}`;
  const defaultEffort = (() => {
    if (allowedEfforts.length === 0) return "";
    if (
      effectiveStatus.mode === "subscription" &&
      effectiveStatus.runtime === selectedRuntime &&
      effectiveStatus.runtime_model === selectedModelId &&
      effectiveStatus.reasoning_effort &&
      allowedEfforts.includes(effectiveStatus.reasoning_effort)
    ) {
      return effectiveStatus.reasoning_effort;
    }
    if (
      selectedModel?.default_reasoning_effort &&
      allowedEfforts.includes(selectedModel.default_reasoning_effort)
    ) {
      return selectedModel.default_reasoning_effort;
    }
    return allowedEfforts[0] ?? "";
  })();
  const requestedEffort = chosenEffortByModel[effortKey];
  const selectedEffort =
    requestedEffort && allowedEfforts.includes(requestedEffort)
      ? requestedEffort
      : defaultEffort;

  const hasAgentsList = Array.isArray(agents);
  const computerAgents = normalizeModelSourceAgents(agents);
  const followDefaultAgents = computerAgents.filter(
    (agent) =>
      agent.agent_type === "anotherme" || agent.follows_another_me_runtime,
  );
  const validSelectedActorIds =
    selectedActorIds === null
      ? computerAgents.map((agent) => agent.actor_id)
      : selectedActorIds.filter((id) =>
          computerAgents.some((agent) => agent.actor_id === id),
        );

  const targetedAgents = (() => {
    if (!hasAgentsList) return [];
    switch (agentScope) {
      case "follow_default":
        return followDefaultAgents;
      case "selected":
        return computerAgents.filter((agent) =>
          validSelectedActorIds.includes(agent.actor_id),
        );
      default:
        return computerAgents;
    }
  })();

  const targetedBusyAgents = targetedAgents.filter((agent) => agent.busy);
  const targetedIdleCount = targetedAgents.length - targetedBusyAgents.length;
  const pendingQueuedAgents = computerAgents.filter(
    (
      agent,
    ): agent is ModelSourceComputerAgent & {
      pending_switch: NonNullable<ModelSourceComputerAgent["pending_switch"]>;
    } => agent.pending_switch != null,
  );

  const activeRuntimeLabel = runtimeDisplayLabel(effectiveStatus.runtime);
  const activeRuntimeIsMagpie = Boolean(
    magpieActive &&
    effectiveStatus.runtime &&
    takenOverSet.has(effectiveStatus.runtime),
  );
  const selectedRuntimeIsMagpie = Boolean(
    magpieActive && selectedRuntime && takenOverSet.has(selectedRuntime),
  );
  const antigravityRuntime = runtimes.find(
    (item) => item.type === "antigravity",
  );
  const antigravityAvailable = Boolean(
    resolved.activeRuntime === "antigravity" ||
    (antigravityRuntime && antigravityRuntime.status !== "not_installed"),
  );

  const isSwitching = switcher.pending?.mode === "subscription";
  const canSubmit =
    Boolean(selectedRuntime) &&
    !disabled &&
    !offline &&
    !isSwitching &&
    (agentScope !== "selected" || validSelectedActorIds.length > 0);

  function buildRequestPayload(
    overrideOnBusy?: ModelSourceOnBusy | null,
  ): ModelSourceSwitchRequest | null {
    if (!selectedRuntime) return null;
    const effectiveOnBusy =
      overrideOnBusy === undefined ? onBusy : overrideOnBusy;
    return {
      mode: "subscription",
      ...(effectiveOnBusy ? { on_busy: effectiveOnBusy } : {}),
      runtime: selectedRuntime,
      ...(selectedModelId ? { model: selectedModelId } : {}),
      ...(selectedEffort ? { reasoning_effort: selectedEffort } : {}),
      ...(hasAgentsList && agentScope !== "all"
        ? {
            agent_scope: agentScope,
            ...(agentScope === "selected"
              ? { agent_ids: validSelectedActorIds }
              : {}),
          }
        : {}),
    };
  }

  function handleApply() {
    if (!canSubmit) return;
    if (onBusy === "terminate" && targetedBusyAgents.length > 0) {
      setConfirmTerminateOpen(true);
      return;
    }
    // Never fire an unconfirmed terminate when the cached agent list shows 0
    // busy agents or failed to load: omit on_busy so TeamHub defaults to reject
    // and any newly busy run triggers the live confirmation modal instead of
    // being silently killed.
    const payload = buildRequestPayload(
      onBusy === "terminate" ? null : undefined,
    );
    if (payload) switcher.request(payload);
  }

  function toggleAgentSelection(actorId: string) {
    setSelectedActorIds((current) => {
      const base =
        current === null
          ? computerAgents.map((agent) => agent.actor_id)
          : current;
      return base.includes(actorId)
        ? base.filter((id) => id !== actorId)
        : [...base, actorId];
    });
  }

  const scopeSummaryLabel =
    hasAgentsList && computerAgents.length > 0
      ? agentScope === "follow_default"
        ? t(m.subscriptionScopeFollowDefault, {
            count: followDefaultAgents.length,
          })
        : agentScope === "selected"
          ? t(m.subscriptionScopeSelected, {
              selected: validSelectedActorIds.length,
              total: computerAgents.length,
            })
          : t(m.subscriptionScopeAll, { count: computerAgents.length })
      : null;

  const busySummaryLabel =
    onBusy === "skip"
      ? t(m.subscriptionOnBusySkipShort)
      : onBusy === "terminate"
        ? t(m.subscriptionOnBusyTerminateShort)
        : t(m.subscriptionOnBusyDeferShort);

  function renderRuntimeRow(runtimeType: SubscriptionRuntime) {
    const entry = runtimes.find((item) => item.type === runtimeType);
    const runtimeStatus = safeComputer
      ? appStatus(safeComputer, runtimeType)
      : "ready";
    const isReady = runtimeStatus === "ready";
    const isCurrent = isReady && resolved.activeRuntime === runtimeType;
    const isSelected = isReady && selectedRuntime === runtimeType;
    const isMagpieRouted = magpieActive && takenOverSet.has(runtimeType);
    const accountEmail = entry?.account_email?.trim();
    const executableOverride = entry?.executable_override?.trim();
    const overrideSource = entry?.executable_override_source;
    const overrideCaption = executableOverride
      ? overrideSource === "env"
        ? t(m.subscriptionRuntimeOverrideEnvPath, {
            envVar: runtimeOverrideEnvVarNames[runtimeType],
            path: executableOverride,
          })
        : overrideSource === "config"
          ? t(m.subscriptionRuntimeOverrideConfigPath, {
              path: executableOverride,
            })
          : t(m.subscriptionRuntimeOverridePath, {
              path: executableOverride,
            })
      : undefined;

    return (
      <div
        key={runtimeType}
        className={cn(
          "flex flex-col gap-2.5 px-4 py-3 transition-colors",
          isSelected ? "bg-muted/45" : "bg-transparent",
        )}
        data-runtime-row={runtimeType}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/65 sm:mt-0">
              <RuntimeLogo size={18} type={runtimeType} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-foreground">
                  {appNames[runtimeType]}
                </span>
                {entry?.version ? (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {entry.version}
                  </span>
                ) : null}
                {magpieActive ? (
                  <StatusPill tone={isMagpieRouted ? "info" : "neutral"}>
                    {t(
                      isMagpieRouted
                        ? m.subscriptionRuntimeMagpieBadge
                        : m.subscriptionRuntimeDirectBadge,
                    )}
                  </StatusPill>
                ) : null}
                {executableOverride ? (
                  <span
                    className="inline-flex"
                    data-runtime-custom-cli=""
                    title={overrideCaption}
                  >
                    <StatusPill tone="warning">
                      {t(m.subscriptionRuntimeCustomCliBadge)}
                    </StatusPill>
                  </span>
                ) : null}
                <StatusPill tone={statusBadgeTone(runtimeStatus)}>
                  {Object.hasOwn(runtimeStatusLabels, runtimeStatus)
                    ? t(runtimeStatusLabels[runtimeStatus])
                    : String(runtimeStatus ?? "")}
                </StatusPill>
                {isCurrent ? (
                  <StatusPill tone="success">{t(m.inUse)}</StatusPill>
                ) : null}
              </div>
              {accountEmail || (!simpleMode && overrideCaption) ? (
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
                  {accountEmail ? (
                    <span
                      className="min-w-0 truncate select-text"
                      data-runtime-account-email=""
                      title={accountEmail}
                    >
                      {t(m.subscriptionRuntimeAccount, {
                        email: accountEmail,
                      })}
                    </span>
                  ) : null}
                  {!simpleMode && overrideCaption ? (
                    <span
                      className="min-w-0 truncate font-mono text-[11px] text-muted-foreground/90 select-text"
                      data-runtime-executable-override=""
                      title={overrideCaption}
                    >
                      {overrideCaption}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {isReady ? (
              <Button
                aria-label={t(m.subscriptionSelectRuntime, {
                  runtime: appNames[runtimeType],
                })}
                aria-pressed={isSelected}
                disabled={disabled || offline}
                onClick={() => setChosenRuntime(runtimeType)}
                size="compact"
                tone={isSelected ? "subtle" : "secondary"}
              >
                {isSelected ? (
                  <>
                    <Icon className="shrink-0" icon={Tick02Icon} size={13} />
                    {t(m.subscriptionSelected)}
                  </>
                ) : (
                  t(m.subscriptionSelectRuntime, {
                    runtime: appNames[runtimeType],
                  })
                )}
              </Button>
            ) : (
              <Link
                className="text-xs font-medium text-app-link underline-offset-2 hover:underline"
                to={computersHref}
              >
                {t(m.subscriptionOpenComputers)}
              </Link>
            )}
          </div>
        </div>

        {runtimeStatus === "authentication_required" ? (
          <div className="rounded-lg bg-muted/45 px-3 py-2.5 text-xs">
            <LocalRuntimeAuthenticationGuidance
              computer={computer}
              computerName={computerName}
              runtimeType={runtimeType}
            />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <section
      aria-label={t(magpieActive ? m.modeAgentRuntimes : m.modeSubscription)}
      className="mt-5 flex flex-col gap-6"
    >
      {/* Batch Agent Runtime & Model */}
      <div
        className="rounded-2xl bg-card p-5 shadow-outline"
        data-subscription-section="batch"
      >
        <div className="flex flex-col items-start justify-between gap-2.5 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-medium text-foreground">
              {t(
                magpieActive
                  ? m.subscriptionBatchHeadingMagpie
                  : m.subscriptionBatchHeading,
              )}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t(
                magpieActive
                  ? m.subscriptionBatchDescriptionMagpie
                  : m.subscriptionBatchDescription,
                { computer: computerName },
              )}
            </p>
          </div>
          {effectiveStatus.mode === "subscription" &&
          resolved.activeRuntimeReady ? (
            <StatusPill tone="success">
              {t(
                magpieActive
                  ? activeRuntimeIsMagpie
                    ? m.sourceMagpie
                    : m.sourceDirect
                  : m.sourceSubscription,
                { runtime: activeRuntimeLabel },
              )}
            </StatusPill>
          ) : null}
        </div>

        {/* Live Agent scope & status banner */}
        {hasAgentsList ? (
          <div
            className="mt-4 rounded-xl border border-border/60 bg-muted/35 px-3.5 py-2.5 text-xs text-foreground"
            data-subscription-agent-summary=""
          >
            {computerAgents.length > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  {t(m.subscriptionAgentSummary, {
                    busy: targetedBusyAgents.length,
                    computer: computerName,
                    count: targetedAgents.length,
                    idle: targetedIdleCount,
                  })}
                </span>
                <div className="flex items-center gap-2">
                  <StatusPill tone="success">
                    <span className="tabular-nums">
                      {t(m.subscriptionAgentIdleBadge)} · {targetedIdleCount}
                    </span>
                  </StatusPill>
                  {targetedBusyAgents.length > 0 ? (
                    <StatusPill tone="warning">
                      <span className="tabular-nums">
                        {t(m.subscriptionAgentBusyBadge)} ·{" "}
                        {targetedBusyAgents.length}
                      </span>
                    </StatusPill>
                  ) : null}
                </div>
              </div>
            ) : (
              <p className="text-muted-foreground">
                {t(m.subscriptionAgentSummaryNone, { computer: computerName })}
              </p>
            )}

            {pendingQueuedAgents.length > 0 ? (
              <div
                className="mt-2 border-t border-border/50 pt-2 text-xs text-muted-foreground"
                data-subscription-pending-queue=""
              >
                <p className="font-medium text-foreground">
                  {t(m.subscriptionPendingQueueLabel, {
                    count: pendingQueuedAgents.length,
                  })}
                </p>
                <ul className="mt-1 flex flex-wrap gap-1.5">
                  {pendingQueuedAgents.map((agent) => (
                    <li key={agent.actor_id} className="inline-flex">
                      <StatusPill tone="warning">
                        <span className="inline-flex items-center gap-1">
                          <span>{agent.name}</span>
                          <span>·</span>
                          <span>
                            {t(m.subscriptionAgentPendingBadge, {
                              target: formatPendingTarget(
                                agent.pending_switch,
                                t,
                              ),
                            })}
                          </span>
                        </span>
                      </StatusPill>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Target Runtime Selector (split into Magpie vs Direct when Magpie is active) */}
        {magpieActive ? (
          <div className="mt-4 space-y-3.5">
            {magpieVisibleRuntimes.length > 0 ? (
              <div data-runtime-group="magpie">
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  {t(m.subscriptionRuntimeGroupMagpie)}
                </p>
                <div className="divide-y divide-border/55 overflow-hidden rounded-xl border border-border/60">
                  {magpieVisibleRuntimes.map(renderRuntimeRow)}
                </div>
              </div>
            ) : null}
            {directVisibleRuntimes.length > 0 ? (
              <div data-runtime-group="direct">
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  {t(m.subscriptionRuntimeGroupDirect)}
                </p>
                <div className="divide-y divide-border/55 overflow-hidden rounded-xl border border-border/60">
                  {directVisibleRuntimes.map(renderRuntimeRow)}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="mt-4">
            <p className="mb-2 text-xs font-medium text-muted-foreground">
              {t(m.subscriptionRuntimeSectionLabel)}
            </p>
            <div className="divide-y divide-border/55 overflow-hidden rounded-xl border border-border/60">
              {visibleRuntimes.map(renderRuntimeRow)}
            </div>
          </div>
        )}

        {/* Model + Thinking Depth + Collapsible Batch Scope & Busy Policy Controls */}
        {selectedRuntime ? (
          <div className="mt-4 space-y-4 rounded-xl border border-border/60 bg-muted/20 p-4">
            {/* Model & Thinking Depth */}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label
                  className="mb-1.5 block text-xs font-medium text-foreground"
                  htmlFor={modelSelectId}
                >
                  {t(m.subscriptionModelLabel)}
                </label>
                <Select
                  aria-label={t(m.subscriptionModelLabel)}
                  className="h-9 w-full rounded-lg border border-input px-3 text-sm hover:border-border-hover focus-visible:border-foreground/70 aria-expanded:border-foreground/70"
                  disabled={disabled || offline || isSwitching}
                  id={modelSelectId}
                  onValueChange={(next) =>
                    setChosenModelByRuntime((prev) => ({
                      ...prev,
                      [selectedRuntime]:
                        next === DEFAULT_MODEL_VALUE ? "" : next,
                    }))
                  }
                  value={
                    discoveredModels.length > 0
                      ? selectedModelId || DEFAULT_MODEL_VALUE
                      : DEFAULT_MODEL_VALUE
                  }
                  variant="field"
                >
                  {discoveredModels.length > 0 ? (
                    discoveredModels.map((modelItem) => (
                      <SelectItem key={modelItem.id} value={modelItem.id}>
                        {`${modelItem.label || modelItem.id}${
                          modelItem.is_default
                            ? ` (${t(m.subscriptionModelDefaultTag)})`
                            : ""
                        }`}
                      </SelectItem>
                    ))
                  ) : (
                    <SelectItem value={DEFAULT_MODEL_VALUE}>
                      {t(m.subscriptionModelDefaultOption, {
                        runtime: appNames[selectedRuntime],
                      })}
                    </SelectItem>
                  )}
                </Select>
              </div>

              {allowedEfforts.length > 0 ? (
                <div>
                  <span className="mb-1.5 block text-xs font-medium text-foreground">
                    {t(m.subscriptionEffortLabel)}
                  </span>
                  <div
                    aria-label={t(m.subscriptionEffortLabel)}
                    className="flex flex-wrap gap-1.5"
                    role="group"
                  >
                    {allowedEfforts.map((effort) => {
                      const active = selectedEffort === effort;
                      return (
                        <button
                          key={effort}
                          aria-pressed={active}
                          className={cn(
                            "h-9 rounded-lg border px-3 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                            active
                              ? "border-foreground/30 bg-foreground text-background"
                              : "border-border/70 bg-card text-foreground hover:bg-muted/70",
                          )}
                          disabled={disabled || offline || isSwitching}
                          onClick={() =>
                            setChosenEffortByModel((prev) => ({
                              ...prev,
                              [effortKey]: effort,
                            }))
                          }
                          type="button"
                        >
                          {formatEffortLabel(effort, t)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>

            {magpieActive ? (
              <p className="text-xs text-muted-foreground">
                {t(
                  selectedRuntimeIsMagpie
                    ? m.subscriptionModelMagpieHint
                    : m.subscriptionModelDirectHint,
                  { runtime: appNames[selectedRuntime] },
                )}
              </p>
            ) : null}

            {/* Collapsible Batch Scope & Busy Agent Handling Policy */}
            <div className="border-t border-border/50 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  {scopeSummaryLabel
                    ? t(m.subscriptionBatchOptionsSummary, {
                        policy: busySummaryLabel,
                        scope: scopeSummaryLabel,
                      })
                    : busySummaryLabel}
                </span>
                <button
                  aria-controls={batchOptionsId}
                  aria-expanded={batchOptionsOpen}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                  disabled={disabled || offline || isSwitching}
                  onClick={() => setBatchOptionsOpen((open) => !open)}
                  type="button"
                >
                  <span>{t(m.subscriptionBatchOptionsToggle)}</span>
                  <Icon
                    className={cn(
                      "transition-transform duration-150 motion-reduce:transition-none",
                      batchOptionsOpen && "rotate-180",
                    )}
                    icon={ArrowDown01Icon}
                    size={13}
                  />
                </button>
              </div>

              {batchOptionsOpen ? (
                <div className="mt-3 space-y-4" id={batchOptionsId}>
                  {/* Agent Scope Selector */}
                  {hasAgentsList && computerAgents.length > 0 ? (
                    <div>
                      <span className="mb-1.5 block text-xs font-medium text-foreground">
                        {t(m.subscriptionScopeLabel)}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {(
                          [
                            {
                              id: "all",
                              label: t(m.subscriptionScopeAll, {
                                count: computerAgents.length,
                              }),
                            },
                            {
                              id: "follow_default",
                              label: t(m.subscriptionScopeFollowDefault, {
                                count: followDefaultAgents.length,
                              }),
                            },
                            {
                              id: "selected",
                              label: t(m.subscriptionScopeSelected, {
                                selected: validSelectedActorIds.length,
                                total: computerAgents.length,
                              }),
                            },
                          ] as const
                        ).map((option) => {
                          const active = agentScope === option.id;
                          return (
                            <button
                              key={option.id}
                              aria-pressed={active}
                              className={cn(
                                "h-8 rounded-lg border px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                active
                                  ? "border-foreground/30 bg-foreground text-background"
                                  : "border-border/70 bg-card text-foreground hover:bg-muted/70",
                              )}
                              disabled={disabled || offline || isSwitching}
                              onClick={() => setAgentScope(option.id)}
                              type="button"
                            >
                              {option.label}
                            </button>
                          );
                        })}
                      </div>

                      {agentScope === "selected" ? (
                        <div className="mt-2.5 rounded-xl border border-border/60 bg-card p-3">
                          <div className="mb-2 flex items-center justify-end gap-3 text-xs">
                            <button
                              className="font-medium text-app-link underline-offset-2 hover:underline"
                              onClick={() =>
                                setSelectedActorIds(
                                  computerAgents.map((agent) => agent.actor_id),
                                )
                              }
                              type="button"
                            >
                              {t(m.subscriptionScopeSelectAll)}
                            </button>
                            <button
                              className="font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                              onClick={() => setSelectedActorIds([])}
                              type="button"
                            >
                              {t(m.subscriptionScopeClearAll)}
                            </button>
                          </div>
                          <ul className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                            {computerAgents.map((agent) => {
                              const checked = validSelectedActorIds.includes(
                                agent.actor_id,
                              );
                              return (
                                <li key={agent.actor_id}>
                                  <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-muted/50">
                                    <span className="flex min-w-0 items-center gap-2">
                                      <input
                                        checked={checked}
                                        className="size-3.5 accent-foreground"
                                        disabled={
                                          disabled || offline || isSwitching
                                        }
                                        onChange={() =>
                                          toggleAgentSelection(agent.actor_id)
                                        }
                                        type="checkbox"
                                      />
                                      <span className="truncate font-medium text-foreground">
                                        {agent.name}
                                      </span>
                                      {agent.agent_type === "anotherme" ? (
                                        <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                          {t(m.subscriptionAgentAnotherMeTag)}
                                        </span>
                                      ) : null}
                                    </span>
                                    <span className="flex shrink-0 items-center gap-1.5">
                                      <span className="font-mono text-[11px] text-muted-foreground">
                                        {runtimeDisplayLabel(agent.runtime)} ·{" "}
                                        {agent.model}
                                      </span>
                                      <StatusPill
                                        tone={
                                          agent.busy ? "warning" : "success"
                                        }
                                      >
                                        {agent.busy
                                          ? t(m.subscriptionAgentBusyBadge)
                                          : t(m.subscriptionAgentIdleBadge)}
                                      </StatusPill>
                                    </span>
                                  </label>
                                </li>
                              );
                            })}
                          </ul>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {/* Busy Agent Handling Policy */}
                  <fieldset className="space-y-2">
                    <legend className="text-xs font-medium text-foreground">
                      {t(m.subscriptionOnBusyLabel)}
                    </legend>
                    <div className="space-y-2">
                      {(
                        [
                          {
                            hint: t(m.subscriptionOnBusyDeferHint),
                            recommended: true,
                            title: t(m.subscriptionOnBusyDeferTitle),
                            tone: "default",
                            value: "defer",
                          },
                          {
                            hint: t(m.subscriptionOnBusySkipHint),
                            recommended: false,
                            title: t(m.subscriptionOnBusySkipTitle),
                            tone: "default",
                            value: "skip",
                          },
                          {
                            hint: t(m.subscriptionOnBusyTerminateHint),
                            recommended: false,
                            title: t(m.subscriptionOnBusyTerminateTitle),
                            tone: "danger",
                            value: "terminate",
                          },
                        ] as const
                      ).map((policy) => {
                        const selected = onBusy === policy.value;
                        const radioId = `${busyGroupName}-${policy.value}`;
                        return (
                          <label
                            key={policy.value}
                            className={cn(
                              "flex cursor-pointer items-start gap-2.5 rounded-xl border px-3 py-2.5 text-xs transition-colors",
                              selected
                                ? policy.tone === "danger"
                                  ? "border-[var(--app-status-danger-text)]/40 bg-[var(--app-status-danger-surface)]/45"
                                  : "border-foreground/25 bg-card"
                                : "border-border/60 bg-card/60 hover:bg-card",
                            )}
                            htmlFor={radioId}
                          >
                            <input
                              checked={selected}
                              className="mt-0.5 size-3.5 shrink-0 accent-foreground"
                              disabled={disabled || offline || isSwitching}
                              id={radioId}
                              name={busyGroupName}
                              onChange={() => setOnBusy(policy.value)}
                              type="radio"
                              value={policy.value}
                            />
                            <span className="min-w-0 flex-1 font-medium text-foreground">
                              {policy.title}
                              {policy.recommended ? (
                                <span className="ml-1.5 inline-flex align-middle">
                                  <StatusPill tone="success">
                                    {t(m.subscriptionRecommendedBadge)}
                                  </StatusPill>
                                </span>
                              ) : null}
                              <span className="mt-0.5 block font-normal text-[11px] text-muted-foreground">
                                {policy.hint}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                </div>
              ) : null}
            </div>

            {/* Primary Submit Action */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="text-xs text-muted-foreground">
                <span>{appNames[selectedRuntime]}</span>
                {selectedModel ? (
                  <span> · {selectedModel.label || selectedModel.id}</span>
                ) : null}
                {selectedEffort ? (
                  <span> · {formatEffortLabel(selectedEffort, t)}</span>
                ) : null}
              </div>
              <Button
                data-voice-risk="never"
                disabled={!canSubmit}
                loading={isSwitching}
                onClick={handleApply}
                size="compact"
                tone={onBusy === "terminate" ? "danger" : "primary"}
              >
                {hasAgentsList && targetedAgents.length > 0
                  ? t(m.subscriptionApplyButton, {
                      count: targetedAgents.length,
                    })
                  : t(m.subscriptionSwitchTo, {
                      runtime: appNames[selectedRuntime],
                    })}
              </Button>
            </div>
          </div>
        ) : (
          <div className="mt-4">
            <FormFeedback tone="info">
              {t(m.subscriptionNoReadyRuntime, { computer: computerName })}
            </FormFeedback>
          </div>
        )}

        {effectiveStatus.mode === "local" ? (
          <div className="mt-4">
            <FormFeedback tone="info">
              {t(m.subscriptionStandbyHint)}
            </FormFeedback>
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{t(m.subscriptionManageHint)}</span>
          <Link
            className="font-medium text-app-link underline-offset-2 hover:underline"
            to={computersHref}
          >
            {t(m.subscriptionOpenComputers)}
          </Link>
        </div>
      </div>

      {/* Read-only Antigravity account status (Orca accounts or single agy CLI) */}
      {antigravityAvailable && computer?.computer_id ? (
        <AntigravityAccountsCard
          computerId={computer.computer_id}
          offline={offline}
          runtime={antigravityRuntime}
          simpleMode={simpleMode}
          tenantId={tenantId}
        />
      ) : null}

      {footerSlot}

      {confirmTerminateOpen ? (
        <ModalDialog
          footer={
            <>
              <Button
                onClick={() => setConfirmTerminateOpen(false)}
                size="compact"
                tone="secondary"
              >
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                disabled={!canSubmit}
                onClick={() => {
                  setConfirmTerminateOpen(false);
                  const payload = buildRequestPayload();
                  if (payload) switcher.request(payload);
                }}
                size="compact"
                tone="danger"
              >
                {t(m.subscriptionTerminateConfirmAction)}
              </Button>
            </>
          }
          onClose={() => setConfirmTerminateOpen(false)}
          size="md"
          title={t(m.subscriptionTerminateConfirmTitle)}
        >
          <p className="px-5 py-4 text-sm text-muted-foreground">
            {t(m.subscriptionTerminateConfirmDescription, {
              computer: computerName,
              count: targetedBusyAgents.length,
              names: joinList(
                targetedBusyAgents.map((agent) => agent.name),
                t,
              ),
            })}
          </p>
        </ModalDialog>
      ) : null}
    </section>
  );
}
