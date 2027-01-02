import {
  Alert02Icon,
  FlashIcon,
  RotateClockwiseIcon,
} from "@hugeicons/core-free-icons";
import {
  recommendedEffortForWorkload,
  resolveEffectiveTemperature,
  resolveModelSamplingCapabilities,
  resolveTieredPresetPlan,
  type TieredPresetPlan,
  type BackgroundPresetStrategy,
} from "@linger/service-kit/local-model-sampling";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import {
  runtimeLabels,
  type LocalComputer,
} from "@/features/rooms/members/agent-move-target";
import { confirmSystemModelRoutePreset } from "@/features/teamhub/teamhub-agent-client";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
  TeamHubLocalRuntimeType,
  TeamHubSystemModelReasoningEffort,
  TeamHubSystemModelRouteItem,
  TeamHubSystemWorkloadKind,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatSystemModelTarget,
  TOKEN_SAVING_BACKGROUND_WORKLOADS,
} from "./system-model-routes-queries";
import {
  formatEffortLabel,
  formatParameterSizeLabel,
  formatParameterTierBadge,
  formatSamplingRationale,
  formatTemperatureSummary,
  formatTemperatureUnsupportedReason,
  formatTemperatureValue,
  isLocalPiTarget,
  resolveRuntimeSelectOptions,
  RUNTIME_DEFAULT_SENTINEL,
  WORKLOAD_COPY,
} from "./system-models-shared";
import { systemModelsMessages as m } from "./system-models.messages";

interface PresetDraft {
  readonly computerId: string;
  readonly model: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
}

/**
 * Returns whether the saved routes exactly represent the selected preset.
 *
 * A runtime-default selection is sent without `runtime_model`. TeamHub may
 * return that value as empty or may resolve it to the runtime's default model,
 * so both representations are equivalent here. Explicit model selections
 * must match the configured model id exactly.
 */
export function isTokenSavingPresetActive(
  items: readonly TeamHubSystemModelRouteItem[],
  draft: PresetDraft,
  effectiveModelId: string | undefined,
  plan: TieredPresetPlan,
): boolean {
  const routeByKind = new Map(items.map((item) => [item.workload_kind, item]));
  const targetModelId =
    typeof effectiveModelId === "string" ? effectiveModelId.trim() : "";
  const targetMatches = (item: TeamHubSystemModelRouteItem): boolean => {
    if (
      item.mode !== "custom" ||
      !item.configured ||
      item.configured.computer_id !== draft.computerId ||
      item.configured.local_runtime_type !== draft.runtimeType
    ) {
      return false;
    }

    const configuredModel =
      typeof item.configured.runtime_model === "string"
        ? item.configured.runtime_model.trim()
        : "";
    if (configuredModel !== "") return configuredModel === targetModelId;
    if (draft.model !== RUNTIME_DEFAULT_SENTINEL) return false;

    const effectiveRouteModel =
      typeof item.effective?.runtime_model === "string"
        ? item.effective.runtime_model.trim()
        : "";
    return effectiveRouteModel === "" || effectiveRouteModel === targetModelId;
  };

  const expectedRouted = new Set(plan.routedWorkloads);
  const expectedFollowing = new Set(plan.keptOnAnotherMeWorkloads);
  return TOKEN_SAVING_BACKGROUND_WORKLOADS.every((kind) => {
    const item = routeByKind.get(kind);
    if (!item) return false;
    if (expectedRouted.has(kind)) return targetMatches(item);
    if (expectedFollowing.has(kind)) return item.mode === "follow_another_me";
    return false;
  });
}

type RuntimeEntry = LocalComputer["runtimes"][number];
type RuntimeModelEntry = RuntimeEntry["models"][number];

function safeRuntimes(computer: LocalComputer | undefined): RuntimeEntry[] {
  if (!Array.isArray(computer?.runtimes)) return [];
  return computer.runtimes.filter(
    (runtime): runtime is RuntimeEntry =>
      Boolean(runtime) &&
      typeof runtime === "object" &&
      typeof runtime.type === "string",
  );
}

function safeRuntimeModels(
  runtime: RuntimeEntry | undefined,
): RuntimeModelEntry[] {
  if (!Array.isArray(runtime?.models)) return [];
  return runtime.models.filter(
    (item): item is RuntimeModelEntry =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof item.id === "string" &&
      item.id.trim().length > 0,
  );
}

function defaultModelForRuntime(runtime: RuntimeEntry | undefined): string {
  const models = safeRuntimeModels(runtime);
  const defaultModel = models.find((item) => item.is_default === true);
  if (defaultModel) return defaultModel.id;
  return models[0]?.id ?? RUNTIME_DEFAULT_SENTINEL;
}

function pickDefaultPresetDraft(
  computers: readonly LocalComputer[],
): PresetDraft {
  // Match TeamHub's default preference: online Computer with a ready Pi runtime
  // (local oMLX / Ollama / LM Studio or Pi BYOK), then any ready runtime.
  for (const computer of computers) {
    if (computer.status !== "online") continue;
    const readyPi = safeRuntimes(computer).find(
      (runtime) => runtime.type === "pi" && runtime.status === "ready",
    );
    if (readyPi) {
      return {
        computerId: computer.computer_id,
        model: defaultModelForRuntime(readyPi),
        runtimeType: "pi",
      };
    }
  }
  const fallbackComputer =
    computers.find((computer) => computer.status === "online") ?? computers[0];
  const fallbackRuntimes = safeRuntimes(fallbackComputer);
  const fallbackRuntime =
    fallbackRuntimes.find((runtime) => runtime.status === "ready") ??
    fallbackRuntimes[0];
  return {
    computerId: fallbackComputer?.computer_id ?? "",
    model: defaultModelForRuntime(fallbackRuntime),
    runtimeType: fallbackRuntime?.type ?? "pi",
  };
}

export interface TokenSavingPresetCardProps {
  readonly computers: readonly LocalComputer[];
  readonly items: readonly TeamHubSystemModelRouteItem[];
  readonly onApplyPreset: (
    input: TeamHubApplySystemModelRoutePresetRequest,
  ) => Promise<TeamHubApplySystemModelRoutePresetResponse>;
  readonly onSelectedComputerChange?: (computerId: string) => void;
  readonly pending: boolean;
}

/**
 * Capability-tiered one-click preset card that routes background workloads to
 * a local or lower-cost model with explicit per-model recommended temperature
 * and thinking effort controls, or resets everything to follow Another Me.
 */
export function TokenSavingPresetCard({
  computers,
  items,
  onApplyPreset,
  onSelectedComputerChange,
  pending,
}: TokenSavingPresetCardProps) {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const isSimple = Boolean(interfaceMode?.simple);
  const idPrefix = useId();
  const computerFieldId = `${idPrefix}-preset-computer`;
  const runtimeFieldId = `${idPrefix}-preset-runtime`;
  const modelFieldId = `${idPrefix}-preset-model`;

  const [customDraft, setCustomDraft] = useState<PresetDraft | null>(null);
  const [strategyOverride, setStrategyOverride] = useState<{
    readonly modelKey: string;
    readonly strategy: BackgroundPresetStrategy;
  } | null>(null);
  const [pendingAction, setPendingAction] = useState<"apply" | "reset" | null>(
    null,
  );
  const actionInFlightRef = useRef(false);
  const [feedback, setFeedback] = useState<{
    readonly error?: boolean;
    readonly text: string;
  } | null>(null);

  const defaultDraft = pickDefaultPresetDraft(computers);
  const customDraftValid =
    customDraft !== null &&
    (computers.length === 0 ||
      computers.some(
        (computer) => computer.computer_id === customDraft.computerId,
      ));
  const draft = customDraftValid ? customDraft : defaultDraft;

  const selectedComputer = computers.find(
    (computer) => computer.computer_id === draft.computerId,
  );
  const runtimeOptions = resolveRuntimeSelectOptions(
    selectedComputer,
    draft.runtimeType,
    t,
  );
  const selectedRuntime = safeRuntimes(selectedComputer).find(
    (runtime) => runtime.type === draft.runtimeType,
  );
  const discoveredModels = safeRuntimeModels(selectedRuntime);
  const hasSelectedModel =
    draft.model === RUNTIME_DEFAULT_SENTINEL ||
    discoveredModels.some((model) => model.id === draft.model);
  const selectedModelMeta =
    draft.model !== RUNTIME_DEFAULT_SENTINEL
      ? discoveredModels.find((model) => model.id === draft.model)
      : (discoveredModels.find((model) => model.is_default) ??
        discoveredModels[0]);
  const effectiveModelId =
    draft.model !== RUNTIME_DEFAULT_SENTINEL
      ? draft.model
      : selectedModelMeta?.id;
  const defaultModelLabel = isSimple
    ? t(m.runtimeDefaultModelSimple)
    : t(m.runtimeDefaultModel);
  const selectedModelLabel =
    typeof selectedModelMeta?.label === "string"
      ? selectedModelMeta.label.trim()
      : "";
  const effectiveModelLabel =
    selectedModelLabel || effectiveModelId || defaultModelLabel;
  const localModelSelected = isLocalPiTarget(
    draft.runtimeType,
    effectiveModelId,
    selectedModelMeta?.link,
  );
  const samplingCapabilities = resolveModelSamplingCapabilities({
    allowedEfforts: selectedModelMeta?.allowed_reasoning_effort,
    modelId: effectiveModelId,
    modelLabel: selectedModelMeta?.label,
    modelLink: selectedModelMeta?.link,
    runtimeType: draft.runtimeType,
  });
  const modelKey = `${draft.computerId}|${draft.runtimeType}|${effectiveModelId ?? ""}`;

  const defaultPlan = resolveTieredPresetPlan({
    allowedEfforts: selectedModelMeta?.allowed_reasoning_effort,
    isLocalModel: localModelSelected,
    modelId: effectiveModelId,
    modelLabel: selectedModelMeta?.label,
    strategy: "smart_tiered",
  });
  const activeStrategy: BackgroundPresetStrategy =
    strategyOverride?.modelKey === modelKey
      ? strategyOverride.strategy
      : defaultPlan.recommendedStrategy;
  const plan = resolveTieredPresetPlan({
    allowedEfforts: selectedModelMeta?.allowed_reasoning_effort,
    isLocalModel: localModelSelected,
    modelId: effectiveModelId,
    modelLabel: selectedModelMeta?.label,
    strategy: activeStrategy,
  });
  const bannerLightEffort = recommendedEffortForWorkload(
    plan.profile,
    "triage",
    selectedModelMeta?.allowed_reasoning_effort,
  );
  const bannerSynthesisEffort = recommendedEffortForWorkload(
    plan.profile,
    "memory",
    selectedModelMeta?.allowed_reasoning_effort,
  );
  const temperatureResolution = resolveEffectiveTemperature({
    modelId: effectiveModelId,
    modelLabel: localModelSelected ? selectedModelMeta?.label : undefined,
    workloadKind: "triage",
  });

  const routeByKind = new Map<
    TeamHubSystemWorkloadKind,
    TeamHubSystemModelRouteItem
  >(items.map((item) => [item.workload_kind, item]));
  const routedBackgroundCount = TOKEN_SAVING_BACKGROUND_WORKLOADS.filter(
    (kind) => routeByKind.get(kind)?.mode === "custom",
  ).length;
  const presetActive = isTokenSavingPresetActive(
    items,
    draft,
    effectiveModelId,
    plan,
  );

  const busy = pending || pendingAction !== null;
  const canApply = Boolean(draft.computerId && draft.runtimeType);

  const badgeTone = presetActive
    ? "success"
    : routedBackgroundCount > 0
      ? "info"
      : "neutral";
  const badgeText = presetActive
    ? t(m.presetBadgeActive)
    : routedBackgroundCount > 0
      ? t(m.presetBadgePartial, {
          routed: routedBackgroundCount,
          total: TOKEN_SAVING_BACKGROUND_WORKLOADS.length,
        })
      : t(m.presetBadgeFollowing);

  const plannedLocalSet = new Set<TeamHubSystemWorkloadKind>(
    plan.routedWorkloads as readonly TeamHubSystemWorkloadKind[],
  );
  const showTieredStrategyToggle = localModelSelected;
  const sizeLabel = formatParameterSizeLabel(plan.profile) ?? "<=6B";
  const smartDescription = isSimple
    ? t(m.presetStrategySmartSimpleDesc)
    : plan.profile.parameterTier === "small"
      ? t(m.presetStrategySmartSmallDesc)
      : plan.profile.parameterTier === "medium"
        ? t(m.presetStrategySmartMediumDesc)
        : plan.profile.parameterTier === "large"
          ? t(m.presetStrategySmartLargeDesc)
          : t(m.presetStrategySmartUnknownDesc);

  function handleComputerChange(nextComputerId: string) {
    const nextComputer = computers.find(
      (computer) => computer.computer_id === nextComputerId,
    );
    const nextRuntimes = safeRuntimes(nextComputer);
    const keepsRuntime = nextRuntimes.some(
      (runtime) => runtime.type === draft.runtimeType,
    );
    const nextRuntime = keepsRuntime
      ? nextRuntimes.find((runtime) => runtime.type === draft.runtimeType)
      : (nextRuntimes.find(
          (runtime) => runtime.type === "pi" && runtime.status === "ready",
        ) ??
        nextRuntimes.find((runtime) => runtime.status === "ready") ??
        nextRuntimes[0]);
    const nextRuntimeType = nextRuntime?.type ?? draft.runtimeType;
    setCustomDraft({
      computerId: nextComputerId,
      model: defaultModelForRuntime(nextRuntime),
      runtimeType: nextRuntimeType,
    });
    onSelectedComputerChange?.(nextComputerId);
  }

  function handleRuntimeChange(nextRuntimeValue: string) {
    const nextRuntimeType = nextRuntimeValue as TeamHubLocalRuntimeType;
    const nextRuntime = safeRuntimes(selectedComputer).find(
      (runtime) => runtime.type === nextRuntimeType,
    );
    setCustomDraft({
      computerId: draft.computerId,
      model: defaultModelForRuntime(nextRuntime),
      runtimeType: nextRuntimeType,
    });
  }

  async function handleApply() {
    if (busy || !canApply || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setFeedback(null);
    setPendingAction("apply");
    try {
      const targetWorkloads = [
        ...(plan.routedWorkloads as readonly TeamHubSystemWorkloadKind[]),
      ];
      const resetWorkloads = [
        ...(plan.keptOnAnotherMeWorkloads as readonly TeamHubSystemWorkloadKind[]),
      ];
      const workloadEfforts: Record<string, TeamHubSystemModelReasoningEffort> =
        {};
      if (localModelSelected) {
        for (const kind of targetWorkloads) {
          const effort = plan.perWorkloadEffort[kind];
          if (effort) {
            workloadEfforts[kind] = effort;
          }
        }
      }
      const request: TeamHubApplySystemModelRoutePresetRequest = {
        computer_id: draft.computerId,
        local_runtime_type: draft.runtimeType,
        preset: "token_saving",
        ...(draft.model !== RUNTIME_DEFAULT_SENTINEL
          ? { runtime_model: draft.model }
          : {}),
        workloads: targetWorkloads,
        ...(resetWorkloads.length > 0
          ? { reset_workloads: resetWorkloads }
          : {}),
        ...(Object.keys(workloadEfforts).length > 0
          ? { workload_efforts: workloadEfforts }
          : {}),
      };
      const response = confirmSystemModelRoutePreset(
        await onApplyPreset(request),
        request,
      );
      const updatedCount = response.updated_workloads.length;
      if (updatedCount === 0) {
        setFeedback({
          text: isSimple
            ? t(m.presetNoTargetNoticeSimple)
            : t(m.presetNoTargetNotice),
        });
      } else {
        const targetText =
          formatSystemModelTarget(
            {
              computer_name: selectedComputer?.display_name,
              local_runtime_type: draft.runtimeType,
              ...(draft.model !== RUNTIME_DEFAULT_SENTINEL
                ? { runtime_model: draft.model }
                : {}),
            },
            defaultModelLabel,
            { includeComputer: true },
          ) ?? runtimeLabels[draft.runtimeType];
        if (resetWorkloads.length > 0) {
          setFeedback({
            text: t(m.presetAppliedTieredNotice, {
              kept: resetWorkloads.length,
              routed: targetWorkloads.length,
              target: targetText,
            }),
          });
        } else {
          setFeedback({
            text: t(m.presetAppliedNotice, {
              count: updatedCount,
              target: targetText,
            }),
          });
        }
      }
    } catch {
      setFeedback({ error: true, text: t(m.presetApplyFailed) });
    } finally {
      actionInFlightRef.current = false;
      setPendingAction(null);
    }
  }

  async function handleReset() {
    if (busy || routedBackgroundCount === 0 || actionInFlightRef.current)
      return;
    actionInFlightRef.current = true;
    setFeedback(null);
    setPendingAction("reset");
    try {
      // Explicitly scope preset reset to the 9 background workloads so an
      // individually configured Voice & meeting notes route is never cleared.
      const request: TeamHubApplySystemModelRoutePresetRequest = {
        preset: "follow_another_me",
        workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
      };
      const response = confirmSystemModelRoutePreset(
        await onApplyPreset(request),
        request,
      );
      const updatedCount = response.updated_workloads.length;
      setFeedback({
        text: t(m.presetResetNotice, { count: updatedCount }),
      });
    } catch {
      setFeedback({ error: true, text: t(m.presetApplyFailed) });
    } finally {
      actionInFlightRef.current = false;
      setPendingAction(null);
    }
  }

  return (
    <section
      aria-labelledby="token-saving-preset-heading"
      className="flex flex-col gap-4 rounded-2xl bg-card p-4 shadow-outline"
      data-token-saving-preset-card="true"
      id="token-saving-preset"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Icon className="text-foreground" icon={FlashIcon} size={15} />
            <h2
              className="text-sm font-medium text-foreground"
              id="token-saving-preset-heading"
            >
              {isSimple ? t(m.presetHeadingSimple) : t(m.presetHeading)}
            </h2>
            <StatusPill tone={badgeTone}>{badgeText}</StatusPill>
          </div>
          <p className="text-xs text-muted-foreground">
            {isSimple ? t(m.presetDescriptionSimple) : t(m.presetDescription)}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <label
            className="text-xs font-medium text-muted-foreground"
            htmlFor={computerFieldId}
          >
            {t(m.computerFieldLabel)}
          </label>
          <Select
            aria-label={t(m.presetComputerLabel)}
            className="w-full"
            disabled={busy || computers.length === 0}
            id={computerFieldId}
            onValueChange={handleComputerChange}
            value={draft.computerId}
          >
            {computers.map((computer) => (
              <SelectItem
                key={computer.computer_id}
                value={computer.computer_id}
              >
                {computer.status === "online"
                  ? computer.display_name
                  : t(m.computerOfflineLabel, { name: computer.display_name })}
              </SelectItem>
            ))}
          </Select>
        </div>

        <div className="flex min-w-0 flex-col gap-1.5">
          <label
            className="text-xs font-medium text-muted-foreground"
            htmlFor={runtimeFieldId}
          >
            {isSimple ? t(m.runtimeFieldLabelSimple) : t(m.runtimeFieldLabel)}
          </label>
          <Select
            aria-label={
              isSimple ? t(m.presetRuntimeLabelSimple) : t(m.presetRuntimeLabel)
            }
            className="w-full"
            disabled={busy || computers.length === 0}
            id={runtimeFieldId}
            onValueChange={handleRuntimeChange}
            value={draft.runtimeType}
          >
            {runtimeOptions.map((option) => (
              <SelectItem key={option.type} value={option.type}>
                {option.label}
              </SelectItem>
            ))}
          </Select>
        </div>

        <div
          className="flex min-w-0 flex-col gap-1.5"
          data-testid="preset-model-select"
        >
          <label
            className="text-xs font-medium text-muted-foreground"
            htmlFor={modelFieldId}
          >
            {t(m.presetModelFieldLabel)}
          </label>
          <Select
            aria-label={t(m.presetModelLabel)}
            className="w-full"
            disabled={busy || computers.length === 0}
            id={modelFieldId}
            onValueChange={(value) =>
              setCustomDraft({ ...draft, model: value })
            }
            value={draft.model}
          >
            <SelectItem value={RUNTIME_DEFAULT_SENTINEL}>
              {defaultModelLabel}
            </SelectItem>
            {discoveredModels.map((model) => (
              <SelectItem key={model.id} value={model.id}>
                {(typeof model.label === "string" && model.label.trim()) ||
                  model.id}
              </SelectItem>
            ))}
            {!hasSelectedModel ? (
              <SelectItem value={draft.model}>{draft.model}</SelectItem>
            ) : null}
          </Select>
        </div>
      </div>

      {/* Explicit per-model recommended temperature & thinking profile banner */}
      <div
        className="flex flex-col gap-1.5 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2.5"
        data-testid="preset-sampling-profile"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusPill tone="neutral">
            {formatParameterTierBadge(plan.profile, t, {
              isLocalModel: localModelSelected,
            })}
          </StatusPill>
          {samplingCapabilities.supportsTemperature && localModelSelected ? (
            <StatusPill
              tone={
                temperatureResolution.source === "generic_default"
                  ? "neutral"
                  : "info"
              }
            >
              {formatTemperatureSummary(temperatureResolution, t)}
            </StatusPill>
          ) : (
            <StatusPill tone="neutral">
              {t(m.temperatureSummaryUnsupported)}
            </StatusPill>
          )}
          {localModelSelected ? (
            <span className="rounded-md bg-muted/65 px-2 py-0.5 text-[11px] text-muted-foreground">
              {isSimple
                ? t(m.effortLightSynthesisSummarySimple, {
                    light: formatEffortLabel(bannerLightEffort, t),
                    synthesis: formatEffortLabel(bannerSynthesisEffort, t),
                  })
                : t(m.effortLightSynthesisSummary, {
                    light: formatEffortLabel(bannerLightEffort, t),
                    synthesis: formatEffortLabel(bannerSynthesisEffort, t),
                  })}
            </span>
          ) : null}
        </div>
        {samplingCapabilities.supportsTemperature && localModelSelected ? (
          <>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {isSimple
                ? t(m.temperatureModelHintSimple, {
                    temp: formatTemperatureValue(
                      temperatureResolution.recommendedTemperature,
                    ),
                  })
                : t(m.temperatureModelHint, {
                    chatTemp: formatTemperatureValue(
                      plan.profile.chatDefaultTemperature,
                    ),
                    model: effectiveModelLabel,
                    temp: formatTemperatureValue(
                      temperatureResolution.recommendedTemperature,
                    ),
                  })}
            </p>
            {!isSimple ? (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {formatSamplingRationale(plan.profile.rationaleCode, t)}
              </p>
            ) : null}
          </>
        ) : samplingCapabilities.supportsTemperature ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {isSimple
              ? t(m.temperatureCloudHintSimple, {
                  maxTemp: formatTemperatureValue(
                    samplingCapabilities.maxTemperature,
                  ),
                })
              : t(m.temperatureCloudHint, {
                  maxTemp: formatTemperatureValue(
                    samplingCapabilities.maxTemperature,
                  ),
                  model: effectiveModelLabel,
                })}
          </p>
        ) : (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {formatTemperatureUnsupportedReason(
              samplingCapabilities.temperatureUnsupportedReason,
              t,
              isSimple,
            )}
          </p>
        )}
      </div>

      {showTieredStrategyToggle ? (
        <div
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
          data-testid="preset-strategy-selector"
        >
          <button
            aria-pressed={activeStrategy === "smart_tiered"}
            className={cn(
              "flex flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeStrategy === "smart_tiered"
                ? "border-foreground/45 bg-muted/45 text-foreground"
                : "border-border/70 bg-card text-muted-foreground hover:border-border-hover hover:bg-muted/20",
            )}
            data-testid="preset-strategy-smart-tiered"
            disabled={busy}
            onClick={() =>
              setStrategyOverride({ modelKey, strategy: "smart_tiered" })
            }
            type="button"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">
                {isSimple
                  ? t(m.presetStrategySmartTitleSimple)
                  : t(m.presetStrategySmartTitle)}
              </span>
              {plan.recommendedStrategy === "smart_tiered" ? (
                <StatusPill tone="success">
                  {t(m.presetRecommendedBadge)}
                </StatusPill>
              ) : null}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {smartDescription}
            </p>
          </button>

          <button
            aria-pressed={activeStrategy === "all_local"}
            className={cn(
              "flex flex-col items-start gap-1.5 rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeStrategy === "all_local"
                ? "border-foreground/45 bg-muted/45 text-foreground"
                : "border-border/70 bg-card text-muted-foreground hover:border-border-hover hover:bg-muted/20",
            )}
            data-testid="preset-strategy-all-local"
            disabled={busy}
            onClick={() =>
              setStrategyOverride({ modelKey, strategy: "all_local" })
            }
            type="button"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">
                {isSimple
                  ? t(m.presetStrategyAllTitleSimple)
                  : t(m.presetStrategyAllTitle)}
              </span>
              {plan.recommendedStrategy === "all_local" ? (
                <StatusPill tone="success">
                  {t(m.presetRecommendedBadge)}
                </StatusPill>
              ) : null}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {isSimple
                ? t(m.presetStrategyAllSimpleDesc)
                : t(m.presetStrategyAllDesc)}
            </p>
          </button>
        </div>
      ) : null}

      {plan.showSmallModelAllLocalWarning ? (
        <div
          className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-foreground"
          data-testid="preset-small-model-warning"
          role="note"
        >
          <Icon
            className="mt-0.5 shrink-0 text-warning-foreground"
            icon={Alert02Icon}
            size={14}
          />
          <span>
            {isSimple
              ? t(m.presetSmallModelAllWarningSimple, { size: sizeLabel })
              : t(m.presetSmallModelAllWarning, {
                  size: sizeLabel,
                  temp: formatTemperatureValue(
                    temperatureResolution.recommendedTemperature,
                  ),
                })}
          </span>
        </div>
      ) : null}

      <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
        <span className="text-[11px] font-medium text-muted-foreground">
          {plan.keptOnAnotherMeWorkloads.length > 0
            ? t(m.presetWorkloadsLabel, {
                kept: plan.keptOnAnotherMeWorkloads.length,
                routed: plan.routedWorkloads.length,
              })
            : t(m.presetWorkloadsAllLabel, {
                count: TOKEN_SAVING_BACKGROUND_WORKLOADS.length,
              })}
        </span>
        <ul
          className="flex flex-wrap gap-1.5"
          data-preset-workloads-list="true"
        >
          {TOKEN_SAVING_BACKGROUND_WORKLOADS.map((kind) => {
            const routed = routeByKind.get(kind)?.mode === "custom";
            const plannedLocal = plannedLocalSet.has(kind);
            const plannedEffort = plan.perWorkloadEffort[kind];
            return (
              <li
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px]",
                  plannedLocal
                    ? "border-border-hover bg-muted/60 text-foreground"
                    : "border-border/60 bg-muted/20 text-muted-foreground",
                )}
                data-planned-local={plannedLocal ? "true" : "false"}
                data-preset-workload={kind}
                data-routed={routed ? "true" : "false"}
                key={kind}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-block size-1.5 shrink-0 rounded-full",
                    routed
                      ? "bg-telemetry-ok"
                      : plannedLocal
                        ? "bg-foreground/50"
                        : "bg-muted-foreground/35",
                  )}
                />
                <span>{t(WORKLOAD_COPY[kind].title)}</span>
                {localModelSelected ? (
                  <span className="text-[10px] text-muted-foreground">
                    ·{" "}
                    {plannedLocal
                      ? t(m.presetWorkloadTagLocal, {
                          effort: formatEffortLabel(plannedEffort, t),
                        })
                      : t(m.presetWorkloadTagAnotherMe)}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
        <p className="text-[11px] text-muted-foreground">
          {t(m.presetVoiceExcludedNote)}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-testid="apply-token-saving-preset-btn"
          data-voice-risk="confirm"
          disabled={busy || !canApply}
          loading={pendingAction === "apply"}
          onClick={() => void handleApply()}
          size="compact"
          tone="primary"
          type="button"
        >
          {pendingAction === "apply" ? null : (
            <Icon icon={FlashIcon} size={13} />
          )}
          <span>
            {plan.keptOnAnotherMeWorkloads.length > 0
              ? t(m.presetApplySmartAction, {
                  kept: plan.keptOnAnotherMeWorkloads.length,
                  routed: plan.routedWorkloads.length,
                })
              : t(m.presetApplyAction, {
                  count: plan.routedWorkloads.length,
                })}
          </span>
        </Button>
        <Button
          data-testid="reset-token-saving-preset-btn"
          data-voice-risk="confirm"
          disabled={busy || routedBackgroundCount === 0}
          loading={pendingAction === "reset"}
          onClick={() => void handleReset()}
          size="compact"
          tone="secondary"
          type="button"
        >
          {pendingAction === "reset" ? null : (
            <Icon icon={RotateClockwiseIcon} size={13} />
          )}
          <span>{t(m.presetResetAction)}</span>
        </Button>
      </div>

      {feedback ? (
        <p
          className={cn(
            "text-xs",
            feedback.error ? "text-destructive" : "text-muted-foreground",
          )}
          role={feedback.error ? "alert" : "status"}
        >
          {feedback.text}
        </p>
      ) : null}
    </section>
  );
}
