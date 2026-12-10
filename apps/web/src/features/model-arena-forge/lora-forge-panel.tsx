import {
  Activity01Icon,
  AiChipIcon,
  AiLockIcon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  CpuIcon,
  Database01Icon,
  FlashIcon,
  HardDriveIcon,
  PauseIcon,
  PlayIcon,
  Rocket01Icon,
  ThermometerIcon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { errorMessage as formatErrorMessage } from "@linger/service-kit";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { ModelArenaForgeClient } from "./api";
import { formatArenaForgeError, formatIdleGateCheckDetail } from "./formatters";
import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import {
  useActivateAdapterMutation,
  useBuildDatasetMutation,
  useCancelTrainingMutation,
  useLoraForgeOverviewQuery,
  useRateSandboxMutation,
  useRollbackAdapterMutation,
  useRunSandboxMutation,
  useStartTrainingMutation,
} from "./queries";
import type {
  DatasetFormat,
  IdleGateCheckView,
  LoraBackendKind,
  SandboxRunView,
  SandboxVote,
} from "./types";

export interface LoraForgePanelProps {
  readonly client: ModelArenaForgeClient;
  readonly availableModels: readonly string[];
}

function gateCheckIcon(id: IdleGateCheckView["id"]): IconSvgElement {
  switch (id) {
    case "power":
      return FlashIcon;
    case "idle_slots":
      return CpuIcon;
    case "user_idle":
      return Activity01Icon;
    case "thermal":
      return ThermometerIcon;
    case "memory":
      return HardDriveIcon;
    default:
      return Activity01Icon;
  }
}

export function LoraForgePanel({
  client,
  availableModels,
}: LoraForgePanelProps) {
  const t = useT();
  const formatId = useId();
  const backendId = useId();
  const baseModelSelectId = useId();
  const sandboxAdapterId = useId();
  const sandboxPromptId = useId();

  const models = availableModels;

  const overviewQuery = useLoraForgeOverviewQuery(client);
  const buildDatasetMutation = useBuildDatasetMutation(client);
  const startTrainingMutation = useStartTrainingMutation(client);
  const cancelTrainingMutation = useCancelTrainingMutation(client);
  const activateAdapterMutation = useActivateAdapterMutation(client);
  const rollbackAdapterMutation = useRollbackAdapterMutation(client);
  const runSandboxMutation = useRunSandboxMutation(client);
  const rateSandboxMutation = useRateSandboxMutation(client);

  const [datasetFormat, setDatasetFormat] = useState<DatasetFormat>("sft");
  const [sourceWiki, setSourceWiki] = useState(true);
  const [sourcePocket, setSourcePocket] = useState(true);
  const [sourceRules, setSourceRules] = useState(true);
  const [sourceBattles, setSourceBattles] = useState(true);

  const [backend, setBackend] = useState<LoraBackendKind>("mlx");
  const [baseModelId, setBaseModelId] = useState(models[0] ?? "");
  const effectiveBaseModelId = models.includes(baseModelId)
    ? baseModelId
    : (models[0] ?? "");

  const [selectedSandboxAdapterId, setSelectedSandboxAdapterId] = useState("");
  const [sandboxPrompt, setSandboxPrompt] = useState("");
  const [sandboxRun, setSandboxRun] = useState<SandboxRunView | null>(null);
  const [pendingAdapterId, setPendingAdapterId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const overview = overviewQuery.data;
  const idleGate = overview?.idleGate;
  const idleGateChecks = Array.isArray(idleGate?.checks) ? idleGate.checks : [];
  const dataset = overview?.latestDataset ?? null;
  const activeJob = overview?.activeJob ?? null;
  const adapters = Array.isArray(overview?.adapters) ? overview.adapters : [];

  const resolvedSandboxAdapterId =
    selectedSandboxAdapterId || adapters[0]?.id || "";

  function gateCheckLabel(id: IdleGateCheckView["id"]): string {
    switch (id) {
      case "power":
        return t(m.forgeCheckPower);
      case "idle_slots":
        return t(m.forgeCheckIdleSlots);
      case "user_idle":
        return t(m.forgeCheckUserIdle);
      case "thermal":
        return t(m.forgeCheckThermal);
      case "memory":
        return t(m.forgeCheckMemory);
      default:
        return String(id ?? "");
    }
  }

  async function handleBuildDataset() {
    setErrorMessage(null);
    try {
      await buildDatasetMutation.mutateAsync({
        format: datasetFormat,
        sources: {
          wiki: sourceWiki,
          pocketNotes: sourcePocket,
          myRules: sourceRules,
          blindBattles: sourceBattles,
        },
      });
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.forgeBuildDatasetErrorFallback), t),
      );
    }
  }

  async function handleStartTraining() {
    if (!effectiveBaseModelId) return;
    setErrorMessage(null);
    try {
      await startTrainingMutation.mutateAsync({
        backend,
        baseModelId: effectiveBaseModelId,
        datasetFormat,
      });
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.forgeStartTrainingErrorFallback), t),
      );
    }
  }

  async function handleCancelTraining(jobId: string) {
    setErrorMessage(null);
    try {
      await cancelTrainingMutation.mutateAsync(jobId);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.forgeCancelTrainingErrorFallback), t),
      );
    }
  }

  async function handleActivate(adapterId: string) {
    setErrorMessage(null);
    setPendingAdapterId(adapterId);
    try {
      await activateAdapterMutation.mutateAsync(adapterId);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.forgeActivateAdapterErrorFallback), t),
      );
    } finally {
      setPendingAdapterId((current) =>
        current === adapterId ? null : current,
      );
    }
  }

  async function handleRollback(adapterId: string, modelId: string) {
    setErrorMessage(null);
    setPendingAdapterId(adapterId);
    try {
      await rollbackAdapterMutation.mutateAsync(modelId);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.forgeRollbackAdapterErrorFallback), t),
      );
    } finally {
      setPendingAdapterId((current) =>
        current === adapterId ? null : current,
      );
    }
  }

  async function handleRunSandbox() {
    if (!resolvedSandboxAdapterId || sandboxPrompt.trim().length === 0) return;
    setErrorMessage(null);
    try {
      const run = await runSandboxMutation.mutateAsync({
        adapterId: resolvedSandboxAdapterId,
        prompts: [sandboxPrompt.trim()],
      });
      setSandboxRun(run);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.forgeSandboxErrorFallback), t),
      );
    }
  }

  async function handleRateSandbox(promptId: string, rating: SandboxVote) {
    if (!sandboxRun) return;
    setErrorMessage(null);
    try {
      const updated = await rateSandboxMutation.mutateAsync({
        runId: sandboxRun.runId,
        promptId,
        rating,
      });
      setSandboxRun(updated);
    } catch (error) {
      setErrorMessage(
        formatArenaForgeError(error, t(m.forgeRateSandboxErrorFallback), t),
      );
    }
  }

  const gatePermitted = idleGate?.permitted ?? false;
  const jobIsRunning = activeJob?.status === "running";
  const hasSelectedDatasetSource =
    sourceWiki || sourcePocket || sourceRules || sourceBattles;

  if (overviewQuery.isLoading) {
    return (
      <div
        aria-busy="true"
        aria-label={t(m.forgeLoading)}
        className="space-y-4"
        data-arena-panel="lora-forge"
        data-lora-forge-loading="true"
        role="status"
      >
        <span className="sr-only">{t(m.forgeLoading)}…</span>
        <Skeleton className="h-36 w-full rounded-xl" />
        <Skeleton className="h-36 w-full rounded-xl" />
        <Skeleton className="h-36 w-full rounded-xl" />
      </div>
    );
  }

  if (overviewQuery.isError) {
    return (
      <div
        className="space-y-3"
        data-arena-panel="lora-forge"
        data-lora-forge-error="true"
      >
        <FormFeedback tone="danger">
          {formatErrorMessage(overviewQuery.error) || t(m.forgeLoadError)}
        </FormFeedback>
        <div>
          <Button
            onClick={() => void overviewQuery.refetch()}
            size="compact"
            tone="secondary"
          >
            {t(m.retryAction)}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-arena-panel="lora-forge">
      <div data-lora-experimental-notice="true">
        <FormFeedback tone="info">{t(m.forgeExperimentalNotice)}</FormFeedback>
      </div>

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {/* Idle-Gate Hardware Readiness */}
      <section
        className="rounded-xl border border-border bg-app-surface p-4 shadow-outline"
        data-lora-idle-gate={gatePermitted ? "ready" : "blocked"}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-app-ink">
              <Icon icon={AiChipIcon} size={16} />
              <span>{t(m.forgeIdleGateHeading)}</span>
            </h2>
            <p className="mt-1 text-xs text-app-muted">{t(m.forgeSubtitle)}</p>
          </div>
          <StatusPill tone={gatePermitted ? "success" : "warning"}>
            {gatePermitted ? t(m.forgeGateReady) : t(m.forgeGateBlocked)}
          </StatusPill>
        </div>

        {idleGate ? (
          <div
            className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5"
            data-testid="idle-gate-checks-grid"
          >
            {idleGateChecks.map((check) => (
              <div
                className={cn(
                  "min-w-0 rounded-lg border p-2.5",
                  check.passed
                    ? "border-border bg-card"
                    : "border-destructive/40 bg-app-surface-soft",
                )}
                data-gate-check={check.id}
                key={check.id}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-app-ink">
                    <Icon
                      className="shrink-0"
                      icon={gateCheckIcon(check.id)}
                      size={14}
                    />
                    <span className="truncate">{gateCheckLabel(check.id)}</span>
                  </span>
                  <StatusPill tone={check.passed ? "success" : "danger"}>
                    {check.passed ? t(m.forgeCheckPassed) : t(m.forgeCheckHold)}
                  </StatusPill>
                </div>
                <p className="mt-1.5 break-words text-xs text-muted-foreground">
                  {formatIdleGateCheckDetail(check, t)}
                </p>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {/* Dataset Sources & Privacy Scrub Summary */}
      <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-app-ink">
            <Icon icon={Database01Icon} size={16} />
            <span>{t(m.forgeDatasetHeading)}</span>
          </h3>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <label
              className="text-xs font-medium text-app-muted"
              htmlFor={formatId}
            >
              {t(m.forgeFormatLabel)}
            </label>
            <div className="relative inline-flex max-w-full min-w-0 items-center">
              <select
                className="max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id={formatId}
                onChange={(event) =>
                  setDatasetFormat(event.target.value as DatasetFormat)
                }
                value={datasetFormat}
              >
                <option value="sft">{t(m.forgeFormatSft)}</option>
                <option value="dpo">{t(m.forgeFormatDpo)}</option>
              </select>
              <Icon
                className="pointer-events-none absolute right-2 shrink-0 text-muted-foreground"
                icon={ArrowDown01Icon}
                size={12}
              />
            </div>
            <Button
              disabled={
                !hasSelectedDatasetSource || buildDatasetMutation.isPending
              }
              loading={buildDatasetMutation.isPending}
              onClick={() => void handleBuildDataset()}
              size="compact"
              tone="secondary"
            >
              {t(m.forgeBuildDataset)}
            </Button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap gap-3 text-xs text-foreground">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              checked={sourceWiki}
              className="accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setSourceWiki(event.target.checked)}
              type="checkbox"
            />
            <span>{t(m.forgeSourceWiki)}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              checked={sourcePocket}
              className="accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setSourcePocket(event.target.checked)}
              type="checkbox"
            />
            <span>{t(m.forgeSourcePocket)}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              checked={sourceRules}
              className="accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setSourceRules(event.target.checked)}
              type="checkbox"
            />
            <span>{t(m.forgeSourceRules)}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              checked={sourceBattles}
              className="accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => setSourceBattles(event.target.checked)}
              type="checkbox"
            />
            <span>{t(m.forgeSourceBattles)}</span>
          </label>
        </div>

        {dataset ? (
          <div className="mt-3 rounded-lg border border-border bg-card p-3">
            <div className="flex items-center gap-2 text-xs font-medium text-app-ink">
              <Icon icon={AiLockIcon} size={14} />
              <span>
                {t(m.forgeScrubSummary, {
                  total: dataset.totalRedactions,
                  train: dataset.trainCount,
                  eval: dataset.evalCount,
                })}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
              <StatusPill tone="neutral">
                {t(m.forgeScrubApiKeys, {
                  count: dataset.byCategory?.api_key ?? 0,
                })}
              </StatusPill>
              <StatusPill tone="neutral">
                {t(m.forgeScrubPrivateKeys, {
                  count: dataset.byCategory?.private_key ?? 0,
                })}
              </StatusPill>
              <StatusPill tone="neutral">
                {t(m.forgeScrubJwts, { count: dataset.byCategory?.jwt ?? 0 })}
              </StatusPill>
              <StatusPill tone="neutral">
                {t(m.forgeScrubCredentials, {
                  count: dataset.byCategory?.credential ?? 0,
                })}
              </StatusPill>
              <StatusPill tone="neutral">
                {t(m.forgeScrubEmails, {
                  count: dataset.byCategory?.email ?? 0,
                })}
              </StatusPill>
              <StatusPill tone="neutral">
                {t(m.forgeScrubPhones, {
                  count: dataset.byCategory?.phone ?? 0,
                })}
              </StatusPill>
            </div>
          </div>
        ) : null}
      </section>

      {/* Training Job Progress */}
      <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-app-ink">
            <Icon icon={Rocket01Icon} size={16} />
            <span>{t(m.forgeTrainingHeading)}</span>
          </h3>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <label className="sr-only" htmlFor={backendId}>
              {t(m.forgeBackendLabel)}
            </label>
            <div className="relative inline-flex w-full max-w-full min-w-0 items-center sm:w-auto">
              <select
                className="w-full max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-auto"
                id={backendId}
                onChange={(event) =>
                  setBackend(event.target.value as LoraBackendKind)
                }
                value={backend}
              >
                <option value="mlx">{t(m.forgeBackendMlx)}</option>
                <option value="unsloth_peft">{t(m.forgeBackendPeft)}</option>
              </select>
              <Icon
                className="pointer-events-none absolute right-2 shrink-0 text-muted-foreground"
                icon={ArrowDown01Icon}
                size={12}
              />
            </div>

            <label className="sr-only" htmlFor={baseModelSelectId}>
              {t(m.forgeBaseModelLabel)}
            </label>
            <div className="relative inline-flex w-full max-w-full min-w-0 items-center sm:w-auto sm:max-w-64">
              <select
                className="w-full max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:w-auto sm:max-w-64"
                disabled={models.length === 0}
                id={baseModelSelectId}
                onChange={(event) => setBaseModelId(event.target.value)}
                value={effectiveBaseModelId}
              >
                {models.length === 0 ? (
                  <option value="">{t(m.noLocalModelsOption)}</option>
                ) : (
                  models.map((modelId) => (
                    <option key={modelId} value={modelId}>
                      {modelId}
                    </option>
                  ))
                )}
              </select>
              <Icon
                className="pointer-events-none absolute right-2 shrink-0 text-muted-foreground"
                icon={ArrowDown01Icon}
                size={12}
              />
            </div>

            {jobIsRunning && activeJob ? (
              <Button
                loading={cancelTrainingMutation.isPending}
                onClick={() => void handleCancelTraining(activeJob.jobId)}
                tone="danger"
              >
                {cancelTrainingMutation.isPending ? null : (
                  <Icon icon={PauseIcon} size={14} />
                )}
                <span>{t(m.forgeCancelTraining)}</span>
              </Button>
            ) : (
              <Button
                disabled={
                  !gatePermitted ||
                  !effectiveBaseModelId ||
                  startTrainingMutation.isPending
                }
                loading={startTrainingMutation.isPending}
                onClick={() => void handleStartTraining()}
                tone="primary"
              >
                {startTrainingMutation.isPending ? null : (
                  <Icon icon={PlayIcon} size={14} />
                )}
                <span>{t(m.forgeStartTraining)}</span>
              </Button>
            )}
          </div>
        </div>

        {activeJob ? (
          <div
            className="mt-3 rounded-lg border border-border bg-card p-3"
            data-training-job={activeJob.jobId}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium tabular-nums text-app-ink">
                {t(m.forgeJobProgress, {
                  step: activeJob.step,
                  total: activeJob.totalSteps,
                  pct: Math.round(activeJob.progressPercent),
                })}
              </span>
              <span className="tabular-nums text-muted-foreground">
                {t(m.forgeJobMetrics, {
                  loss: activeJob.loss.toFixed(3),
                  eta: activeJob.etaSeconds ?? 0,
                })}
              </span>
            </div>
            <div
              aria-label={t(m.forgeTrainingHeading)}
              aria-valuemax={100}
              aria-valuemin={0}
              aria-valuenow={Math.round(activeJob.progressPercent)}
              className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
            >
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-200 motion-reduce:transition-none"
                style={{
                  width: `${String(Math.min(100, Math.max(0, activeJob.progressPercent)))}%`,
                }}
              />
            </div>
          </div>
        ) : null}
      </section>

      {/* LoRA Adapter Version Registry */}
      <section className="rounded-xl border border-border bg-app-surface p-4 shadow-outline">
        <h3 className="text-sm font-semibold text-app-ink">
          {t(m.forgeAdaptersHeading)}
        </h3>

        {adapters.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {t(m.forgeAdaptersEmpty)}
          </p>
        ) : (
          <div className="mt-3 space-y-2">
            {adapters.map((adapter) => (
              <div
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3"
                data-lora-adapter={adapter.id}
                key={adapter.id}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-app-ink">
                      {adapter.name}
                    </span>
                    <StatusPill tone={adapter.active ? "success" : "neutral"}>
                      {adapter.active
                        ? t(m.forgeAdapterActive)
                        : t(m.forgeAdapterStandby)}
                    </StatusPill>
                    <span className="break-all font-mono text-xs text-muted-foreground">
                      {adapter.baseModelId}
                    </span>
                  </div>
                  <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                    {t(m.forgeAdapterMeta, {
                      version: adapter.version,
                      backend: adapter.backend,
                      loss:
                        typeof adapter.finalTrainLoss === "number" &&
                        Number.isFinite(adapter.finalTrainLoss)
                          ? adapter.finalTrainLoss.toFixed(3)
                          : "—",
                      trainCount:
                        adapter.trainCount ??
                        adapter.datasetProvenance?.trainCount ??
                        0,
                    })}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {adapter.active ? (
                    <Button
                      data-voice-risk="never"
                      disabled={pendingAdapterId !== null}
                      loading={pendingAdapterId === adapter.id}
                      onClick={() =>
                        void handleRollback(adapter.id, adapter.baseModelId)
                      }
                      size="compact"
                      tone="secondary"
                    >
                      {pendingAdapterId === adapter.id ? null : (
                        <Icon icon={Undo02Icon} size={14} />
                      )}
                      <span>{t(m.forgeAdapterRollback)}</span>
                    </Button>
                  ) : (
                    <Button
                      data-voice-risk="never"
                      disabled={pendingAdapterId !== null}
                      loading={pendingAdapterId === adapter.id}
                      onClick={() => void handleActivate(adapter.id)}
                      size="compact"
                      tone="primary"
                    >
                      {pendingAdapterId === adapter.id ? null : (
                        <Icon icon={CheckmarkCircle02Icon} size={14} />
                      )}
                      <span>{t(m.forgeAdapterActivate)}</span>
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Base-vs-LoRA A/B Sandbox */}
      <section
        className="rounded-xl border border-border bg-app-surface p-4 shadow-outline"
        data-lora-sandbox="true"
      >
        <h3 className="text-sm font-semibold text-app-ink">
          {t(m.forgeSandboxHeading)}
        </h3>
        <p className="mt-1 text-xs text-app-muted">
          {t(m.forgeSandboxSubtitle)}
        </p>

        <div className="mt-3 grid gap-3 md:grid-cols-[240px_1fr]">
          <div className="min-w-0">
            <label
              className="mb-1 block text-xs font-medium text-app-muted"
              htmlFor={sandboxAdapterId}
            >
              {t(m.forgeSandboxAdapterLabel)}
            </label>
            <div className="relative flex w-full min-w-0 items-center">
              <select
                className="w-full max-w-full min-w-0 appearance-none rounded-md border border-border bg-card py-1.5 pl-2.5 pr-7 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                disabled={adapters.length === 0}
                id={sandboxAdapterId}
                onChange={(event) =>
                  setSelectedSandboxAdapterId(event.target.value)
                }
                value={resolvedSandboxAdapterId}
              >
                {adapters.length === 0 ? (
                  <option value="">{t(m.forgeNoAdaptersOption)}</option>
                ) : (
                  adapters.map((adapter) => (
                    <option key={adapter.id} value={adapter.id}>
                      {adapter.name} (v{String(adapter.version)})
                    </option>
                  ))
                )}
              </select>
              <Icon
                className="pointer-events-none absolute right-2 shrink-0 text-muted-foreground"
                icon={ArrowDown01Icon}
                size={12}
              />
            </div>
          </div>
          <div className="min-w-0">
            <label
              className="mb-1 block text-xs font-medium text-app-muted"
              htmlFor={sandboxPromptId}
            >
              {t(m.forgeSandboxPromptLabel)}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                className="min-w-0 flex-1 rounded-md border border-border bg-card px-3 py-1.5 text-xs text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                id={sandboxPromptId}
                onChange={(event) => setSandboxPrompt(event.target.value)}
                placeholder={t(m.forgeSandboxPromptPlaceholder)}
                value={sandboxPrompt}
              />
              <Button
                disabled={
                  !resolvedSandboxAdapterId ||
                  sandboxPrompt.trim().length === 0 ||
                  runSandboxMutation.isPending
                }
                loading={runSandboxMutation.isPending}
                onClick={() => void handleRunSandbox()}
                size="compact"
                tone="primary"
              >
                {runSandboxMutation.isPending
                  ? t(m.forgeSandboxRunning)
                  : t(m.forgeSandboxRun)}
              </Button>
            </div>
          </div>
        </div>

        {sandboxRun ? (
          <div className="mt-4 space-y-3">
            <FormFeedback
              tone={
                sandboxRun.summary.recommendation === "activate"
                  ? "success"
                  : sandboxRun.summary.recommendation === "keep_base"
                    ? "warning"
                    : "info"
              }
            >
              {sandboxRun.summary.recommendation === "activate"
                ? t(m.forgeSandboxRecActivate, {
                    wins: sandboxRun.summary.loraWins,
                  })
                : sandboxRun.summary.recommendation === "keep_base"
                  ? t(m.forgeSandboxRecKeepBase, {
                      wins: sandboxRun.summary.baseWins,
                    })
                  : t(m.forgeSandboxRecMoreSamples)}
            </FormFeedback>

            {(Array.isArray(sandboxRun.items) ? sandboxRun.items : []).map(
              (item) => (
                <div
                  className="rounded-xl border border-border bg-card p-3"
                  key={item.promptId}
                >
                  <div className="text-xs font-semibold text-app-ink">
                    {item.prompt}
                  </div>
                  <div className="mt-2.5 grid gap-3 md:grid-cols-2">
                    <div className="min-w-0 rounded-lg border border-border bg-app-surface-soft p-3">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-app-ink">
                          {t(m.forgeSandboxBaseTitle)}
                        </span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          {t(m.battleLatencyLabel, { ms: item.baseLatencyMs })}
                        </span>
                      </div>
                      <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-5 text-foreground">
                        {item.baseOutput}
                      </p>
                    </div>
                    <div className="min-w-0 rounded-lg border border-app-accent-border bg-app-surface-soft p-3">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-app-accent-text">
                          {t(m.forgeSandboxLoraTitle)}
                        </span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          {t(m.battleLatencyLabel, { ms: item.loraLatencyMs })}
                        </span>
                      </div>
                      <p className="mt-2 whitespace-pre-wrap break-words text-xs leading-5 text-foreground">
                        {item.loraOutput}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap justify-end gap-2">
                    <Button
                      aria-pressed={item.rating === "base_better"}
                      disabled={rateSandboxMutation.isPending}
                      onClick={() =>
                        void handleRateSandbox(item.promptId, "base_better")
                      }
                      size="compact"
                      tone={
                        item.rating === "base_better" ? "primary" : "secondary"
                      }
                    >
                      {t(m.forgeSandboxPreferBase)}
                    </Button>
                    <Button
                      aria-pressed={item.rating === "tie"}
                      disabled={rateSandboxMutation.isPending}
                      onClick={() =>
                        void handleRateSandbox(item.promptId, "tie")
                      }
                      size="compact"
                      tone={item.rating === "tie" ? "primary" : "secondary"}
                    >
                      {t(m.forgeSandboxTie)}
                    </Button>
                    <Button
                      aria-pressed={item.rating === "lora_better"}
                      disabled={rateSandboxMutation.isPending}
                      onClick={() =>
                        void handleRateSandbox(item.promptId, "lora_better")
                      }
                      size="compact"
                      tone={
                        item.rating === "lora_better" ? "primary" : "secondary"
                      }
                    >
                      {t(m.forgeSandboxPreferLora)}
                    </Button>
                  </div>
                </div>
              ),
            )}
          </div>
        ) : null}
      </section>
    </div>
  );
}
