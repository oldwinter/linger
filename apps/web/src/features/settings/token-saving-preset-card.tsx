import { FlashIcon, RotateClockwiseIcon } from "@hugeicons/core-free-icons";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { StatusPill } from "@/components/ui/status-pill";
import {
  runtimeLabels,
  type LocalComputer,
} from "@/features/rooms/members/agent-move-target";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
  TeamHubLocalRuntimeType,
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

function defaultModelForRuntime(
  runtime: LocalComputer["runtimes"][number] | undefined,
): string {
  const models = Array.isArray(runtime?.models) ? runtime.models : [];
  const defaultModel = models.find((item) => item.is_default && item.id.trim());
  if (defaultModel) return defaultModel.id;
  const firstModel = models.find((item) => item.id.trim());
  return firstModel?.id ?? RUNTIME_DEFAULT_SENTINEL;
}

function pickDefaultPresetDraft(
  computers: readonly LocalComputer[],
): PresetDraft {
  // Match TeamHub's default preference: online Computer with a ready Pi runtime
  // (local oMLX / Ollama / LM Studio or Pi BYOK), then any ready runtime.
  for (const computer of computers) {
    if (computer.status !== "online") continue;
    const readyPi = (computer.runtimes ?? []).find(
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
  const fallbackRuntime =
    fallbackComputer?.runtimes.find((runtime) => runtime.status === "ready") ??
    fallbackComputer?.runtimes[0];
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
 * One-click control to route all 9 background workloads to a lower-cost cloud
 * or local (oMLX / Ollama / LM Studio) Runtime target, or reset to Another Me.
 */
export function TokenSavingPresetCard({
  computers,
  items,
  onApplyPreset,
  onSelectedComputerChange,
  pending,
}: TokenSavingPresetCardProps) {
  const t = useT();
  const idPrefix = useId();
  const computerFieldId = `${idPrefix}-preset-computer`;
  const runtimeFieldId = `${idPrefix}-preset-runtime`;
  const modelFieldId = `${idPrefix}-preset-model`;

  const [customDraft, setCustomDraft] = useState<PresetDraft | null>(null);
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
  const selectedRuntime = (selectedComputer?.runtimes ?? []).find(
    (runtime) => runtime.type === draft.runtimeType,
  );
  const discoveredModels = Array.isArray(selectedRuntime?.models)
    ? selectedRuntime.models
    : [];
  const hasSelectedModel =
    draft.model === RUNTIME_DEFAULT_SENTINEL ||
    discoveredModels.some((model) => model.id === draft.model);

  const routeByKind = new Map<
    TeamHubSystemWorkloadKind,
    TeamHubSystemModelRouteItem
  >(items.map((item) => [item.workload_kind, item]));
  const routedBackgroundCount = TOKEN_SAVING_BACKGROUND_WORKLOADS.filter(
    (kind) => routeByKind.get(kind)?.mode === "custom",
  ).length;
  const anyCustomRoute = items.some((item) => item.mode === "custom");
  const allBackgroundRouted =
    routedBackgroundCount === TOKEN_SAVING_BACKGROUND_WORKLOADS.length;

  const busy = pending || pendingAction !== null;
  const canApply = Boolean(draft.computerId && draft.runtimeType);

  const badgeTone = allBackgroundRouted
    ? "success"
    : routedBackgroundCount > 0
      ? "info"
      : "neutral";
  const badgeText = allBackgroundRouted
    ? t(m.presetBadgeActive)
    : routedBackgroundCount > 0
      ? t(m.presetBadgePartial, {
          routed: routedBackgroundCount,
          total: TOKEN_SAVING_BACKGROUND_WORKLOADS.length,
        })
      : t(m.presetBadgeFollowing);

  function handleComputerChange(nextComputerId: string) {
    const nextComputer = computers.find(
      (computer) => computer.computer_id === nextComputerId,
    );
    const nextRuntimes = Array.isArray(nextComputer?.runtimes)
      ? nextComputer.runtimes
      : [];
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
    const nextRuntime = (selectedComputer?.runtimes ?? []).find(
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
      const response = await onApplyPreset({
        computer_id: draft.computerId,
        local_runtime_type: draft.runtimeType,
        preset: "token_saving",
        ...(draft.model !== RUNTIME_DEFAULT_SENTINEL
          ? { runtime_model: draft.model }
          : {}),
        workloads: [...TOKEN_SAVING_BACKGROUND_WORKLOADS],
      });
      const updatedCount = Array.isArray(response.updated_workloads)
        ? response.updated_workloads.length
        : 0;
      if (updatedCount === 0) {
        setFeedback({ text: t(m.presetNoTargetNotice) });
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
            t(m.runtimeDefaultModel),
            { includeComputer: true },
          ) ?? runtimeLabels[draft.runtimeType];
        setFeedback({
          text: t(m.presetAppliedNotice, {
            count: updatedCount,
            target: targetText,
          }),
        });
      }
    } catch {
      setFeedback({ error: true, text: t(m.presetApplyFailed) });
    } finally {
      actionInFlightRef.current = false;
      setPendingAction(null);
    }
  }

  async function handleReset() {
    if (busy || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setFeedback(null);
    setPendingAction("reset");
    try {
      const response = await onApplyPreset({ preset: "follow_another_me" });
      const updatedCount = Array.isArray(response.updated_workloads)
        ? response.updated_workloads.length
        : items.length;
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
              {t(m.presetHeading)}
            </h2>
            <StatusPill tone={badgeTone}>{badgeText}</StatusPill>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(m.presetDescription)}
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
            {t(m.runtimeFieldLabel)}
          </label>
          <Select
            aria-label={t(m.presetRuntimeLabel)}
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

        <div className="flex min-w-0 flex-col gap-1.5">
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
              {t(m.runtimeDefaultModel)}
            </SelectItem>
            {discoveredModels.map((model) => (
              <SelectItem key={model.id} value={model.id}>
                {model.label || model.id}
              </SelectItem>
            ))}
            {!hasSelectedModel ? (
              <SelectItem value={draft.model}>{draft.model}</SelectItem>
            ) : null}
          </Select>
        </div>
      </div>

      <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
        <span className="text-[11px] font-medium text-muted-foreground">
          {t(m.presetWorkloadsLabel, {
            count: TOKEN_SAVING_BACKGROUND_WORKLOADS.length,
          })}
        </span>
        <ul
          className="flex flex-wrap gap-1.5"
          data-preset-workloads-list="true"
        >
          {TOKEN_SAVING_BACKGROUND_WORKLOADS.map((kind) => {
            const routed = routeByKind.get(kind)?.mode === "custom";
            return (
              <li
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px]",
                  routed
                    ? "border-border-hover bg-muted/60 text-foreground"
                    : "border-border/70 bg-muted/25 text-muted-foreground",
                )}
                data-preset-workload={kind}
                data-routed={routed ? "true" : "false"}
                key={kind}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-block size-1.5 shrink-0 rounded-full",
                    routed ? "bg-telemetry-ok" : "bg-muted-foreground/45",
                  )}
                />
                <span>{t(WORKLOAD_COPY[kind].title)}</span>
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
            {t(m.presetApplyAction, {
              count: TOKEN_SAVING_BACKGROUND_WORKLOADS.length,
            })}
          </span>
        </Button>
        <Button
          data-testid="reset-token-saving-preset-btn"
          data-voice-risk="confirm"
          disabled={busy || !anyCustomRoute}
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
