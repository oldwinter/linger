import {
  Activity01Icon,
  ArrowUpRight01Icon,
  RotateClockwiseIcon,
} from "@hugeicons/core-free-icons";
import {
  normalizeTemperature,
  resolveEffectiveTemperature,
  resolveModelSamplingCapabilities,
} from "@linger/service-kit/local-model-sampling";
import { useQuery } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { LocalComputer } from "@/features/rooms/members/agent-move-target";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubLocalRuntimeType,
  TeamHubSystemModelReasoningEffort,
  TeamHubSystemModelRouteItem,
  TeamHubSystemModelRouteMode,
  TeamHubSystemWorkloadKind,
  TeamHubUpdateSystemModelRouteRequest,
} from "@/features/teamhub/teamhub-types";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { BackgroundSavingsSection } from "./background-savings-section";
import { SettingsPageHeading } from "./settings-page-heading";
import {
  affectedPresetWorkloads,
  formatSystemModelTarget,
  TOKEN_SAVING_BACKGROUND_WORKLOADS,
  useApplySystemModelRoutePreset,
  useSystemModelRoutes,
  useUpdateSystemModelRoute,
} from "./system-model-routes-queries";
import {
  formatEffortLabel,
  formatSamplingRationale,
  formatTemperatureSourceBadge,
  formatTemperatureSummary,
  formatTemperatureUnsupportedReason,
  formatTemperatureValue,
  resolveRuntimeSelectOptions,
  RUNTIME_DEFAULT_SENTINEL,
  supportsSystemModelInvoke,
  WORKLOAD_COPY,
} from "./system-models-shared";
import { systemModelsMessages as m } from "./system-models.messages";
import { TokenSavingPresetCard } from "./token-saving-preset-card";

const TASK_DEFAULT_EFFORT_SENTINEL = "__task_default__";

const EFFORT_OPTIONS: readonly {
  readonly label: Message<string>;
  readonly value: TeamHubSystemModelReasoningEffort;
}[] = [
  { label: m.effortNone, value: "none" },
  { label: m.effortLow, value: "low" },
  { label: m.effortMedium, value: "medium" },
  { label: m.effortHigh, value: "high" },
];

interface DraftRoute {
  computerId: string;
  customTemperature: number | null;
  effort: string;
  mode: TeamHubSystemModelRouteMode;
  model: string;
  runtimeType: TeamHubLocalRuntimeType;
}

function formatFallbackWorkloadTitle(workloadKind: string): string {
  const words = workloadKind.trim().split(/[_-]+/u).filter(Boolean);
  if (words.length === 0) return workloadKind;
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function resolveWorkloadCopy(
  workloadKind: TeamHubSystemWorkloadKind,
  t: ReturnType<typeof useT>,
): { readonly description: string; readonly title: string } {
  const key = typeof workloadKind === "string" ? workloadKind : "";
  const copy = Object.prototype.hasOwnProperty.call(WORKLOAD_COPY, key)
    ? WORKLOAD_COPY[key as keyof typeof WORKLOAD_COPY]
    : undefined;
  if (copy) {
    return {
      description: t(copy.description),
      title: t(copy.title),
    };
  }
  return {
    description: "",
    title: formatFallbackWorkloadTitle(key),
  };
}

function initialDraft(
  item: TeamHubSystemModelRouteItem,
  computers: readonly LocalComputer[],
): DraftRoute {
  const fallbackComputer =
    computers.find((computer) => computer.status === "online") ?? computers[0];
  const preferredComputerId =
    item.configured?.computer_id ??
    item.effective?.computer_id ??
    fallbackComputer?.computer_id ??
    "";
  const selectedComputer =
    computers.find(
      (computer) => computer.computer_id === preferredComputerId,
    ) ?? fallbackComputer;
  const selectedRuntimes = Array.isArray(selectedComputer?.runtimes)
    ? selectedComputer.runtimes.filter(
        (r) =>
          Boolean(r) &&
          typeof r === "object" &&
          supportsSystemModelInvoke(r.type),
      )
    : [];
  const configuredRuntime = item.configured?.local_runtime_type;
  const effectiveRuntime =
    item.effective?.local_runtime_type &&
    supportsSystemModelInvoke(item.effective.local_runtime_type)
      ? item.effective.local_runtime_type
      : undefined;
  const preferredRuntime =
    (configuredRuntime && supportsSystemModelInvoke(configuredRuntime)
      ? configuredRuntime
      : undefined) ??
    effectiveRuntime ??
    selectedRuntimes.find((runtime) => runtime.status === "ready")?.type ??
    selectedRuntimes[0]?.type ??
    "codex";
  return {
    computerId: selectedComputer?.computer_id ?? preferredComputerId,
    customTemperature:
      normalizeTemperature(item.configured?.runtime_temperature) ?? null,
    effort:
      typeof item.configured?.runtime_reasoning_effort === "string"
        ? item.configured.runtime_reasoning_effort
        : TASK_DEFAULT_EFFORT_SENTINEL,
    mode: item.mode,
    model:
      typeof item.configured?.runtime_model === "string" &&
      item.configured.runtime_model.trim()
        ? item.configured.runtime_model
        : RUNTIME_DEFAULT_SENTINEL,
    runtimeType: preferredRuntime,
  };
}

function isDraftDirty(
  item: TeamHubSystemModelRouteItem,
  draft: DraftRoute,
): boolean {
  if (draft.mode !== item.mode) return true;
  if (draft.mode === "follow_another_me") return false;
  const configuredModel =
    item.configured?.runtime_model ?? RUNTIME_DEFAULT_SENTINEL;
  const configuredEffort =
    item.configured?.runtime_reasoning_effort ?? TASK_DEFAULT_EFFORT_SENTINEL;
  const configuredTemperature =
    normalizeTemperature(item.configured?.runtime_temperature) ?? null;
  return (
    draft.computerId !== (item.configured?.computer_id ?? "") ||
    draft.runtimeType !== item.configured?.local_runtime_type ||
    draft.model !== configuredModel ||
    draft.effort !== configuredEffort ||
    draft.customTemperature !== configuredTemperature
  );
}

/** Unified visibility and per-workload model routing for built-in system tasks. */
export function SystemModelsPage() {
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  return <SystemModelsPageBody key={tenantId} tenantId={tenantId} />;
}

function SystemModelsPageBody({ tenantId }: { tenantId: string }) {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const isSimple = Boolean(interfaceMode?.simple);
  const { client } = useTeamHubRuntime();
  const routes = useSystemModelRoutes(tenantId);
  const computersQuery = useQuery({
    ...localComputersQueryOptions(client, tenantId),
    enabled: Boolean(tenantId),
  });
  const updateRoute = useUpdateSystemModelRoute(tenantId);
  const applyPreset = useApplySystemModelRoutePreset(tenantId);
  const [selectedPresetComputerId, setSelectedPresetComputerId] = useState<
    string | undefined
  >(undefined);
  const [feedbackByWorkload, setFeedbackByWorkload] = useState<
    Partial<
      Record<TeamHubSystemWorkloadKind, { error?: boolean; text: string }>
    >
  >({});

  const computers = Array.isArray(computersQuery.data?.items)
    ? computersQuery.data.items
    : [];
  const savingsComputer =
    computers.find(
      (computer) =>
        computer.computer_id === selectedPresetComputerId &&
        computer.status === "online",
    ) ?? computers.find((computer) => computer.status === "online");
  const defaultModelLabel = isSimple
    ? t(m.runtimeDefaultModelSimple)
    : t(m.runtimeDefaultModel);
  const anotherMeTarget = formatSystemModelTarget(
    routes.data?.another_me,
    defaultModelLabel,
    { includeComputer: true },
  );
  const workloadItems = Array.isArray(routes.data?.items)
    ? routes.data.items.filter(
        (item): item is TeamHubSystemModelRouteItem =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof item.workload_kind === "string" &&
          item.workload_kind.trim().length > 0,
      )
    : [];
  const customCount = workloadItems.filter(
    (item) => item.mode === "custom",
  ).length;
  const fallbackCount = workloadItems.filter(
    (item) => item.effective?.source === "another_me_fallback",
  ).length;
  const followingCount = Math.max(0, workloadItems.length - customCount);
  const topologyUrl = `/t/${encodeURIComponent(tenantId)}/settings/models?tab=local&section=topology`;
  const systemMonitorUrl = `/t/${encodeURIComponent(tenantId)}/settings/system`;

  const inFlightWorkloadsRef = useRef(new Set<TeamHubSystemWorkloadKind>());
  const [inFlightWorkloads, setInFlightWorkloads] = useState<
    ReadonlySet<TeamHubSystemWorkloadKind>
  >(() => new Set());
  const bulkPendingWorkloadsRef = useRef(new Set<TeamHubSystemWorkloadKind>());
  const [bulkPendingWorkloads, setBulkPendingWorkloads] = useState<
    ReadonlySet<TeamHubSystemWorkloadKind>
  >(() => new Set());
  const hasBackgroundSingleSaveInFlight =
    TOKEN_SAVING_BACKGROUND_WORKLOADS.some((kind) =>
      inFlightWorkloads.has(kind),
    );

  async function saveWorkload(
    workloadKind: TeamHubSystemWorkloadKind,
    input: TeamHubUpdateSystemModelRouteRequest,
  ): Promise<boolean> {
    if (
      inFlightWorkloadsRef.current.has(workloadKind) ||
      bulkPendingWorkloadsRef.current.has(workloadKind)
    ) {
      return false;
    }
    inFlightWorkloadsRef.current.add(workloadKind);
    setInFlightWorkloads(new Set(inFlightWorkloadsRef.current));
    const { title: workloadTitle } = resolveWorkloadCopy(workloadKind, t);
    setFeedbackByWorkload((previous) => ({
      ...previous,
      [workloadKind]: undefined,
    }));
    try {
      await updateRoute.mutateAsync({ input, workloadKind });
      setFeedbackByWorkload((previous) => ({
        ...previous,
        [workloadKind]: {
          text: t(m.savedNotice, { workload: workloadTitle }),
        },
      }));
      return true;
    } catch {
      setFeedbackByWorkload((previous) => ({
        ...previous,
        [workloadKind]: {
          error: true,
          text: t(m.saveFailed),
        },
      }));
      return false;
    } finally {
      inFlightWorkloadsRef.current.delete(workloadKind);
      setInFlightWorkloads(new Set(inFlightWorkloadsRef.current));
    }
  }

  async function handleApplyPreset(
    input: TeamHubApplySystemModelRoutePresetRequest,
  ) {
    const affected = affectedPresetWorkloads(input);
    if (
      affected.some(
        (kind) =>
          inFlightWorkloadsRef.current.has(kind) ||
          bulkPendingWorkloadsRef.current.has(kind),
      )
    ) {
      throw new Error("A route update for an affected workload is in progress");
    }
    for (const kind of affected) {
      bulkPendingWorkloadsRef.current.add(kind);
    }
    setBulkPendingWorkloads(new Set(bulkPendingWorkloadsRef.current));
    try {
      return await applyPreset.mutateAsync(input);
    } finally {
      for (const kind of affected) {
        bulkPendingWorkloadsRef.current.delete(kind);
      }
      setBulkPendingWorkloads(new Set(bulkPendingWorkloadsRef.current));
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-6">
      <SettingsPageHeading
        description={isSimple ? t(m.descriptionSimple) : t(m.description)}
        title={t(m.title)}
      />

      {routes.isLoading ? (
        <div aria-busy="true" className="space-y-3" role="status">
          <Skeleton className="h-20 w-full rounded-2xl" />
          <Skeleton className="h-32 w-full rounded-2xl" />
          <Skeleton className="h-32 w-full rounded-2xl" />
        </div>
      ) : routes.isError ? (
        <section className="flex items-center justify-between gap-4 rounded-2xl border border-destructive/30 bg-destructive/5 p-5">
          <p className="text-sm text-foreground">{t(m.loadError)}</p>
          <Button
            onClick={() => void routes.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(m.retryLoad)}
          </Button>
        </section>
      ) : (
        <>
          <section
            aria-labelledby="system-models-default-heading"
            className="flex flex-col gap-1.5 rounded-2xl bg-card p-4 shadow-outline"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2
                className="text-sm font-medium text-foreground"
                id="system-models-default-heading"
              >
                {t(m.defaultTargetHeading)}
              </h2>
              {anotherMeTarget ? (
                <span className="rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] font-medium text-foreground">
                  {anotherMeTarget}
                </span>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {anotherMeTarget
                ? isSimple
                  ? t(m.defaultTargetHintSimple)
                  : t(m.defaultTargetHint)
                : isSimple
                  ? t(m.defaultTargetNotPlacedSimple)
                  : t(m.defaultTargetNotPlaced)}
            </p>
            <div
              className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-xs tabular-nums"
              data-system-models-topology-summary=""
            >
              <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
                <span className="font-medium text-foreground">
                  {t(m.topologySummaryHeading)}:
                </span>
                <span>
                  {t(m.topologySummaryCounts, {
                    custom: customCount,
                    following: followingCount,
                  })}
                </span>
                {fallbackCount > 0 ? (
                  <StatusPill tone="warning">
                    {t(m.topologySummaryFallbacks, { count: fallbackCount })}
                  </StatusPill>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/40 px-2 py-0.5 font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={topologyUrl}
                >
                  <span>{t(m.openLocalModelsTopology)}</span>
                  <Icon
                    className="text-muted-foreground"
                    icon={ArrowUpRight01Icon}
                    size={12}
                  />
                </Link>
                <Link
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/40 px-2 py-0.5 font-medium text-foreground transition-colors hover:border-border-hover hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={systemMonitorUrl}
                >
                  <Icon
                    className="text-muted-foreground"
                    icon={Activity01Icon}
                    size={12}
                  />
                  <span>{t(m.openSystemMonitor)}</span>
                  <Icon
                    className="text-muted-foreground"
                    icon={ArrowUpRight01Icon}
                    size={12}
                  />
                </Link>
              </div>
            </div>
          </section>

          {computers.length === 0 && !computersQuery.isLoading ? (
            <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-muted/35 px-4 py-3 text-xs text-muted-foreground shadow-outline">
              <span>{t(m.noComputersHint)}</span>
              <Link
                className="font-medium text-foreground underline underline-offset-2 hover:opacity-80"
                to={`/t/${encodeURIComponent(tenantId)}/settings/computers`}
              >
                {t(m.openComputers)}
              </Link>
            </section>
          ) : null}

          <TokenSavingPresetCard
            computers={computers}
            items={workloadItems}
            onApplyPreset={handleApplyPreset}
            onSelectedComputerChange={setSelectedPresetComputerId}
            pending={applyPreset.isPending || hasBackgroundSingleSaveInFlight}
          />

          <BackgroundSavingsSection
            computerId={savingsComputer?.computer_id}
            online={Boolean(savingsComputer)}
            tenantId={tenantId}
          />

          <section
            aria-labelledby="system-models-workloads-heading"
            className="flex flex-col gap-2"
          >
            <h2
              className="px-1 text-xs font-medium text-muted-foreground"
              id="system-models-workloads-heading"
            >
              {t(m.workloadsHeading)}
            </h2>
            <div className="divide-y divide-border/60 overflow-hidden rounded-2xl bg-card shadow-outline">
              {workloadItems.map((item) => (
                <WorkloadRouteCard
                  computers={computers}
                  feedback={feedbackByWorkload[item.workload_kind]}
                  item={item}
                  key={item.workload_kind}
                  onSave={(input) => saveWorkload(item.workload_kind, input)}
                  saving={
                    inFlightWorkloads.has(item.workload_kind) ||
                    bulkPendingWorkloads.has(item.workload_kind)
                  }
                />
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function routeServerSignature(item: TeamHubSystemModelRouteItem): string {
  return [
    item.mode,
    item.updated_at ?? "",
    item.configured?.computer_id ?? "",
    item.configured?.local_runtime_type ?? "",
    item.configured?.runtime_model ?? "",
    item.configured?.runtime_reasoning_effort ?? "",
    item.configured?.runtime_temperature ?? "",
  ].join("|");
}

function WorkloadRouteCard({
  computers,
  feedback,
  item,
  onSave,
  saving,
}: {
  computers: readonly LocalComputer[];
  feedback?: { error?: boolean; text: string };
  item: TeamHubSystemModelRouteItem;
  onSave: (input: TeamHubUpdateSystemModelRouteRequest) => Promise<boolean>;
  saving: boolean;
}) {
  const t = useT();
  const interfaceMode = useInterfaceMode();
  const isSimple = Boolean(interfaceMode?.simple);
  const fieldIdPrefix = useId();
  const computerSelectId = `${fieldIdPrefix}-computer`;
  const runtimeSelectId = `${fieldIdPrefix}-runtime`;
  const modelSelectId = `${fieldIdPrefix}-model`;
  const effortSelectId = `${fieldIdPrefix}-effort`;
  const temperatureInputId = `${fieldIdPrefix}-temperature`;
  const temperatureSliderId = `${fieldIdPrefix}-temperature-slider`;
  const [pendingAction, setPendingAction] = useState<"reset" | "save" | null>(
    null,
  );
  const actionInFlightRef = useRef(false);
  const busy = saving || pendingAction !== null;
  const serverSignature = routeServerSignature(item);
  const [draftState, setDraftState] = useState<{
    readonly draft: DraftRoute;
    readonly signature: string;
  }>(() => ({
    draft: initialDraft(item, computers),
    signature: serverSignature,
  }));
  const draft =
    draftState.signature === serverSignature
      ? draftState.draft
      : initialDraft(item, computers);
  const setDraft = (updater: (previous: DraftRoute) => DraftRoute) => {
    setDraftState((current) => {
      const base =
        current.signature === serverSignature
          ? current.draft
          : initialDraft(item, computers);
      return { draft: updater(base), signature: serverSignature };
    });
  };
  const { description: workloadDescription, title: workloadTitle } =
    resolveWorkloadCopy(item.workload_kind, t);

  const fallbackComputer =
    computers.find((computer) => computer.status === "online") ?? computers[0];
  const effectiveComputerId =
    draft.computerId || fallbackComputer?.computer_id || "";
  const selectedComputer = computers.find(
    (computer) => computer.computer_id === effectiveComputerId,
  );
  const computerRuntimes = Array.isArray(selectedComputer?.runtimes)
    ? selectedComputer.runtimes.filter(
        (r) => Boolean(r) && typeof r === "object",
      )
    : [];
  const effectiveRuntimeOptions = resolveRuntimeSelectOptions(
    selectedComputer,
    draft.runtimeType,
    t,
  );

  const selectedRuntime = computerRuntimes.find(
    (runtime) => runtime.type === draft.runtimeType,
  );
  const discoveredModels = Array.isArray(selectedRuntime?.models)
    ? selectedRuntime.models.filter(
        (m) =>
          Boolean(m) &&
          typeof m === "object" &&
          typeof m.id === "string" &&
          m.id.trim().length > 0,
      )
    : [];
  const hasSelectedModel =
    draft.model === RUNTIME_DEFAULT_SENTINEL ||
    discoveredModels.some((model) => model.id === draft.model);
  const selectedModelMeta =
    draft.model !== RUNTIME_DEFAULT_SENTINEL
      ? discoveredModels.find((model) => model.id === draft.model)
      : (discoveredModels.find((model) => model.is_default) ??
        discoveredModels[0]);
  const defaultModelLabel = isSimple
    ? t(m.runtimeDefaultModelSimple)
    : t(m.runtimeDefaultModel);
  const draftModelId =
    draft.model !== RUNTIME_DEFAULT_SENTINEL
      ? draft.model
      : selectedModelMeta?.id;
  const selectedModelLabel =
    typeof selectedModelMeta?.label === "string"
      ? selectedModelMeta.label.trim()
      : "";
  const draftModelLabel =
    selectedModelLabel || draftModelId || defaultModelLabel;

  const baseDraftCapabilities = resolveModelSamplingCapabilities({
    allowedEfforts: selectedModelMeta?.allowed_reasoning_effort,
    modelId: draftModelId,
    modelLabel: selectedModelMeta?.label,
    modelLink: selectedModelMeta?.link,
    runtimeType: draft.runtimeType,
    workloadKind: item.workload_kind,
  });
  const availableEffortOptions = baseDraftCapabilities.allowedEfforts
    ? EFFORT_OPTIONS.filter((option) =>
        baseDraftCapabilities.allowedEfforts!.includes(option.value),
      )
    : baseDraftCapabilities.supportsThinkingNone
      ? EFFORT_OPTIONS
      : EFFORT_OPTIONS.filter((option) => option.value !== "none");
  const effectiveDraftEffort =
    draft.effort === TASK_DEFAULT_EFFORT_SENTINEL ||
    availableEffortOptions.some((option) => option.value === draft.effort)
      ? draft.effort
      : TASK_DEFAULT_EFFORT_SENTINEL;

  const draftCapabilities = resolveModelSamplingCapabilities({
    allowedEfforts: selectedModelMeta?.allowed_reasoning_effort,
    modelId: draftModelId,
    modelLabel: selectedModelMeta?.label,
    modelLink: selectedModelMeta?.link,
    reasoningEffort:
      effectiveDraftEffort === TASK_DEFAULT_EFFORT_SENTINEL
        ? undefined
        : effectiveDraftEffort,
    runtimeType: draft.runtimeType,
    workloadKind: item.workload_kind,
  });

  const effectiveCustomTemperature =
    draftCapabilities.supportsTemperature &&
    draft.customTemperature !== null &&
    draft.customTemperature <= draftCapabilities.maxTemperature
      ? draft.customTemperature
      : null;

  const draftTemperatureResolution = resolveEffectiveTemperature({
    configuredTemperature: effectiveCustomTemperature,
    modelId: draftModelId,
    modelLabel: draftCapabilities.isLocalModel
      ? selectedModelMeta?.label
      : undefined,
    workloadKind: item.workload_kind,
  });
  const activeEffectiveModelId =
    typeof item.effective?.runtime_model === "string"
      ? item.effective.runtime_model
      : undefined;
  const activeEffectiveRuntime = computers
    .find((computer) => computer.computer_id === item.effective?.computer_id)
    ?.runtimes?.find(
      (r) =>
        Boolean(r) &&
        typeof r === "object" &&
        r.type === item.effective?.local_runtime_type,
    );
  const activeEffectiveModelMeta = activeEffectiveModelId
    ? activeEffectiveRuntime?.models?.find(
        (e) =>
          Boolean(e) &&
          typeof e === "object" &&
          e.id === activeEffectiveModelId,
      )
    : undefined;
  const activeCapabilities = resolveModelSamplingCapabilities({
    allowedEfforts: activeEffectiveModelMeta?.allowed_reasoning_effort,
    modelId: activeEffectiveModelId,
    modelLabel: activeEffectiveModelMeta?.label,
    modelLink: activeEffectiveModelMeta?.link,
    reasoningEffort: item.effective?.runtime_reasoning_effort,
    runtimeType: item.effective?.local_runtime_type,
    workloadKind: item.workload_kind,
  });
  const effectiveRuntimeTemp = normalizeTemperature(
    item.effective?.runtime_temperature,
    activeCapabilities.maxTemperature,
  );
  const activeTemperatureResolution = resolveEffectiveTemperature({
    configuredTemperature:
      activeCapabilities.supportsTemperature &&
      effectiveRuntimeTemp !== undefined
        ? effectiveRuntimeTemp
        : null,
    modelId: activeEffectiveModelId,
    modelLabel: activeCapabilities.isLocalModel
      ? activeEffectiveModelMeta?.label
      : undefined,
    workloadKind: item.workload_kind,
  });

  const isFollowingDefault =
    item.mode === "follow_another_me" &&
    item.effective?.source !== "another_me_fallback";
  const effectiveTarget = isFollowingDefault
    ? undefined
    : formatSystemModelTarget(item.effective, defaultModelLabel, {
        includeComputer: true,
      });
  const dirty = isDraftDirty(item, {
    ...draft,
    computerId: effectiveComputerId,
    customTemperature: effectiveCustomTemperature,
    effort: effectiveDraftEffort,
  });
  const canSaveCustom = Boolean(
    effectiveComputerId &&
    draft.runtimeType &&
    supportsSystemModelInvoke(draft.runtimeType),
  );

  const statusTone =
    item.effective?.source === "another_me_fallback" ? "warning" : "info";
  const statusLabel =
    item.effective?.source === "another_me_fallback"
      ? t(m.badgeFallback)
      : t(m.badgeCustom);

  function handleComputerChange(nextComputerId: string) {
    const nextComputer = computers.find(
      (computer) => computer.computer_id === nextComputerId,
    );
    const nextRuntimes = Array.isArray(nextComputer?.runtimes)
      ? nextComputer.runtimes.filter((runtime) =>
          supportsSystemModelInvoke(runtime.type),
        )
      : [];
    const keepsRuntime =
      supportsSystemModelInvoke(draft.runtimeType) &&
      nextRuntimes.some((runtime) => runtime.type === draft.runtimeType);
    const nextRuntimeType = keepsRuntime
      ? draft.runtimeType
      : (nextRuntimes.find((runtime) => runtime.status === "ready")?.type ??
        nextRuntimes[0]?.type ??
        "codex");
    setDraft((previous) => ({
      ...previous,
      computerId: nextComputerId,
      model: RUNTIME_DEFAULT_SENTINEL,
      runtimeType: nextRuntimeType,
    }));
  }

  function handleRuntimeChange(nextRuntime: string) {
    setDraft((previous) => ({
      ...previous,
      model: RUNTIME_DEFAULT_SENTINEL,
      runtimeType: nextRuntime as TeamHubLocalRuntimeType,
    }));
  }

  async function handleResetToAnotherMe() {
    if (busy || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setPendingAction("reset");
    try {
      const ok = await onSave({ mode: "follow_another_me" });
      if (!ok) {
        setDraftState({
          draft: initialDraft(item, computers),
          signature: serverSignature,
        });
      }
    } finally {
      actionInFlightRef.current = false;
      setPendingAction(null);
    }
  }

  function handleModeChange(nextMode: string) {
    const mode = nextMode as TeamHubSystemModelRouteMode;
    if (mode === "follow_another_me" && item.mode === "custom") {
      void handleResetToAnotherMe();
      return;
    }
    setDraft((previous) => ({ ...previous, mode }));
  }

  async function handleSave() {
    if (busy || actionInFlightRef.current) return;
    if (draft.mode === "follow_another_me") {
      await handleResetToAnotherMe();
      return;
    }
    if (!canSaveCustom) return;
    actionInFlightRef.current = true;
    setPendingAction("save");
    try {
      await onSave({
        computer_id: effectiveComputerId,
        local_runtime_type: draft.runtimeType,
        mode: "custom",
        ...(draft.model !== RUNTIME_DEFAULT_SENTINEL
          ? { runtime_model: draft.model }
          : {}),
        ...(effectiveDraftEffort !== TASK_DEFAULT_EFFORT_SENTINEL
          ? {
              runtime_reasoning_effort:
                effectiveDraftEffort as TeamHubSystemModelReasoningEffort,
            }
          : {}),
        ...(effectiveCustomTemperature !== null
          ? { runtime_temperature: effectiveCustomTemperature }
          : {}),
      });
    } finally {
      actionInFlightRef.current = false;
      setPendingAction(null);
    }
  }

  return (
    <article
      className={cn(
        "flex flex-col gap-2.5 px-4 py-4",
        !isFollowingDefault && "bg-muted/20",
      )}
      data-workload-kind={item.workload_kind}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">
              {workloadTitle}
            </h3>
            {!isFollowingDefault ? (
              <StatusPill tone={statusTone}>{statusLabel}</StatusPill>
            ) : null}
          </div>
          {workloadDescription ? (
            <p className="text-xs text-muted-foreground">
              {workloadDescription}
            </p>
          ) : null}
        </div>

        <div className="w-full sm:w-56">
          <Select
            aria-label={t(m.modeLabel, { workload: workloadTitle })}
            className="w-full"
            disabled={busy}
            onValueChange={handleModeChange}
            value={draft.mode}
          >
            <SelectItem value="follow_another_me">
              {t(m.modeFollowAnotherMe)}
            </SelectItem>
            <SelectItem disabled={computers.length === 0} value="custom">
              {isSimple ? t(m.modeCustomSimple) : t(m.modeCustom)}
            </SelectItem>
          </Select>
        </div>
      </div>

      {!isFollowingDefault ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            {t(m.effectiveTargetLabel)}
          </span>
          <span>{effectiveTarget ?? t(m.effectiveTargetUnresolved)}</span>
          {activeCapabilities.supportsTemperature &&
          (activeCapabilities.isLocalModel ||
            activeTemperatureResolution.source === "custom") ? (
            <StatusPill
              tone={
                activeTemperatureResolution.source === "custom"
                  ? "warning"
                  : activeTemperatureResolution.source === "model_recommended"
                    ? "info"
                    : "neutral"
              }
            >
              {formatTemperatureSummary(activeTemperatureResolution, t)}
            </StatusPill>
          ) : (
            <StatusPill tone="neutral">
              {t(m.temperatureSummaryUnsupported)}
            </StatusPill>
          )}
          <span className="rounded-md bg-muted/65 px-2 py-0.5 text-[11px] text-muted-foreground">
            {t(m.effortSummaryPill, {
              effort: formatEffortLabel(
                item.effective?.runtime_reasoning_effort,
                t,
              ),
            })}
          </span>
          {item.effective?.source === "another_me_fallback" ? (
            <span className="text-warning-foreground">
              {t(m.fallbackComputerRemoved)}
            </span>
          ) : null}
        </div>
      ) : null}

      {draft.mode === "custom" ? (
        <div className="grid grid-cols-1 gap-3 border-t border-border/70 pt-3 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              className="text-xs font-medium text-muted-foreground"
              htmlFor={computerSelectId}
            >
              {t(m.computerFieldLabel)}
            </label>
            <Select
              aria-label={t(m.computerLabel, { workload: workloadTitle })}
              className="w-full"
              disabled={busy || computers.length === 0}
              id={computerSelectId}
              onValueChange={handleComputerChange}
              value={effectiveComputerId}
            >
              {computers.map((computer) => (
                <SelectItem
                  key={computer.computer_id}
                  value={computer.computer_id}
                >
                  {computer.status === "online"
                    ? computer.display_name
                    : t(m.computerOfflineLabel, {
                        name: computer.display_name,
                      })}
                </SelectItem>
              ))}
            </Select>
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              className="text-xs font-medium text-muted-foreground"
              htmlFor={runtimeSelectId}
            >
              {isSimple ? t(m.runtimeFieldLabelSimple) : t(m.runtimeFieldLabel)}
            </label>
            <Select
              aria-label={
                isSimple
                  ? t(m.runtimeLabelSimple, { workload: workloadTitle })
                  : t(m.runtimeLabel, { workload: workloadTitle })
              }
              className="w-full"
              disabled={busy}
              id={runtimeSelectId}
              onValueChange={handleRuntimeChange}
              value={draft.runtimeType}
            >
              {effectiveRuntimeOptions.map((option) => (
                <SelectItem key={option.type} value={option.type}>
                  {option.label}
                </SelectItem>
              ))}
            </Select>
          </div>

          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              className="text-xs font-medium text-muted-foreground"
              htmlFor={modelSelectId}
            >
              {t(m.modelFieldLabel)}
            </label>
            <Select
              aria-label={t(m.modelLabel, { workload: workloadTitle })}
              className="w-full"
              disabled={busy}
              id={modelSelectId}
              onValueChange={(value) =>
                setDraft((previous) => ({ ...previous, model: value }))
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

          <div className="flex min-w-0 flex-col gap-1.5">
            <label
              className="text-xs font-medium text-muted-foreground"
              htmlFor={effortSelectId}
            >
              {isSimple ? t(m.effortFieldLabelSimple) : t(m.effortFieldLabel)}
            </label>
            <Select
              aria-label={t(m.effortLabel, { workload: workloadTitle })}
              className="w-full"
              disabled={busy}
              id={effortSelectId}
              onValueChange={(value) =>
                setDraft((previous) => ({ ...previous, effort: value }))
              }
              value={effectiveDraftEffort}
            >
              <SelectItem value={TASK_DEFAULT_EFFORT_SENTINEL}>
                {t(m.taskDefaultEffort)}
              </SelectItem>
              {availableEffortOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {t(option.label)}
                </SelectItem>
              ))}
            </Select>
          </div>

          <div
            className="flex flex-col gap-2 rounded-xl border border-border/70 bg-muted/25 p-3 sm:col-span-2"
            data-temperature-supported={
              draftCapabilities.supportsTemperature ? "true" : "false"
            }
            data-testid="workload-temperature-panel"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor={temperatureInputId}
                >
                  {isSimple
                    ? t(m.temperatureFieldLabelSimple)
                    : t(m.temperatureFieldLabel)}
                </label>
                {draftCapabilities.supportsTemperature &&
                (draftCapabilities.isLocalModel ||
                  draftTemperatureResolution.source === "custom") ? (
                  <StatusPill
                    tone={
                      draftTemperatureResolution.source === "custom"
                        ? "warning"
                        : draftTemperatureResolution.source ===
                            "model_recommended"
                          ? "info"
                          : "neutral"
                    }
                  >
                    {formatTemperatureSourceBadge(
                      draftTemperatureResolution,
                      t,
                    )}
                  </StatusPill>
                ) : (
                  <StatusPill tone="neutral">
                    {t(m.temperatureBadgeUnsupported)}
                  </StatusPill>
                )}
              </div>
              {draftCapabilities.supportsTemperature &&
              effectiveCustomTemperature !== null ? (
                <Button
                  data-testid="workload-temperature-reset"
                  data-voice-risk="confirm"
                  disabled={busy}
                  onClick={() =>
                    setDraft((previous) => ({
                      ...previous,
                      customTemperature: null,
                    }))
                  }
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={RotateClockwiseIcon} size={12} />
                  <span>
                    {draftCapabilities.isLocalModel
                      ? t(m.temperatureResetAction, {
                          temp: formatTemperatureValue(
                            draftTemperatureResolution.recommendedTemperature,
                          ),
                        })
                      : t(m.temperatureResetToDefaultAction)}
                  </span>
                </Button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {draftCapabilities.supportsTemperature &&
              (draftCapabilities.isLocalModel ||
                effectiveCustomTemperature !== null) ? (
                <input
                  aria-label={t(m.temperatureSliderLabel, {
                    workload: workloadTitle,
                  })}
                  className="h-2 min-w-36 flex-1 cursor-pointer accent-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={busy || !draftCapabilities.supportsTemperature}
                  id={temperatureSliderId}
                  max={draftCapabilities.maxTemperature}
                  min={0}
                  onChange={(event) => {
                    const parsed = Number.parseFloat(event.target.value);
                    const normalized = normalizeTemperature(
                      parsed,
                      draftCapabilities.maxTemperature,
                    );
                    if (normalized === undefined) return;
                    setDraft((previous) => ({
                      ...previous,
                      customTemperature: normalized,
                    }));
                  }}
                  step={0.05}
                  type="range"
                  value={draftTemperatureResolution.temperature}
                />
              ) : null}
              <input
                aria-label={t(m.temperatureInputLabel, {
                  workload: workloadTitle,
                })}
                className="h-8 w-20 rounded-lg border border-border bg-card px-2 text-right font-mono text-xs tabular-nums text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                data-testid="workload-temperature-input"
                disabled={busy || !draftCapabilities.supportsTemperature}
                id={temperatureInputId}
                max={draftCapabilities.maxTemperature}
                min={0}
                onChange={(event) => {
                  const raw = event.target.value.trim();
                  if (raw === "") {
                    setDraft((previous) => ({
                      ...previous,
                      customTemperature: null,
                    }));
                    return;
                  }
                  const parsed = Number.parseFloat(raw);
                  const normalized = normalizeTemperature(
                    parsed,
                    draftCapabilities.maxTemperature,
                  );
                  if (normalized === undefined) return;
                  setDraft((previous) => ({
                    ...previous,
                    customTemperature: normalized,
                  }));
                }}
                placeholder={
                  !draftCapabilities.isLocalModel &&
                  effectiveCustomTemperature === null
                    ? t(m.temperatureBadgeUnsupported)
                    : undefined
                }
                step={0.05}
                type="number"
                value={
                  draftCapabilities.supportsTemperature &&
                  (draftCapabilities.isLocalModel ||
                    effectiveCustomTemperature !== null)
                    ? formatTemperatureValue(
                        draftTemperatureResolution.temperature,
                      )
                    : ""
                }
              />
            </div>

            {draftCapabilities.supportsTemperature &&
            draftCapabilities.isLocalModel ? (
              <>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {isSimple
                    ? t(m.temperatureModelHintSimple, {
                        temp: formatTemperatureValue(
                          draftTemperatureResolution.recommendedTemperature,
                        ),
                      })
                    : t(m.temperatureModelHint, {
                        chatTemp: formatTemperatureValue(
                          draftTemperatureResolution.profile
                            .chatDefaultTemperature,
                        ),
                        model: draftModelLabel,
                        temp: formatTemperatureValue(
                          draftTemperatureResolution.recommendedTemperature,
                        ),
                      })}
                </p>
                {!isSimple ? (
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {formatSamplingRationale(
                      draftTemperatureResolution.profile.rationaleCode,
                      t,
                    )}
                  </p>
                ) : null}
              </>
            ) : draftCapabilities.supportsTemperature ? (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {isSimple
                  ? t(m.temperatureCloudHintSimple, {
                      maxTemp: formatTemperatureValue(
                        draftCapabilities.maxTemperature,
                      ),
                    })
                  : t(m.temperatureCloudHint, {
                      maxTemp: formatTemperatureValue(
                        draftCapabilities.maxTemperature,
                      ),
                      model: draftModelLabel,
                    })}
              </p>
            ) : (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {formatTemperatureUnsupportedReason(
                  draftCapabilities.temperatureUnsupportedReason,
                  t,
                  isSimple,
                )}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
            <Button
              aria-label={t(m.saveLabel, { workload: workloadTitle })}
              disabled={busy || !dirty || !canSaveCustom}
              loading={
                pendingAction === "save" || (saving && pendingAction === null)
              }
              onClick={() => void handleSave()}
              size="compact"
              tone="primary"
            >
              {t(m.saveAction)}
            </Button>
            {item.mode === "custom" ? (
              <Button
                aria-label={t(m.resetLabel, { workload: workloadTitle })}
                disabled={busy}
                loading={pendingAction === "reset"}
                onClick={() => void handleResetToAnotherMe()}
                size="compact"
                tone="secondary"
              >
                {t(m.resetAction)}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {feedback ? (
        <p
          className={`text-xs ${feedback.error ? "text-destructive" : "text-muted-foreground"}`}
          role={feedback.error ? "alert" : "status"}
        >
          {feedback.text}
        </p>
      ) : null}
    </article>
  );
}
