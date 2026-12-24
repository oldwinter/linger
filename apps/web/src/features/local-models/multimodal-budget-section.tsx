import { type ComponentProps, useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormFeedback } from "@/components/ui/form-feedback";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsCustomHubMessages as ch } from "./multi-angle/custom-hub.messages";
import { useCheckupInterfaceMode } from "./health-checkup/checkup-command-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { localModelsUxMessages as ux } from "./locmodel-ux-lingerx/local-models-ux.messages";
import { formatSimpleModelName } from "./locmodel-ux-lingerx/simple-mode-copy";
import type {
  LocalModelsView,
  LocalMultimodalActionRequest,
  LocalMultimodalEngineView,
  LocalMultimodalModelView,
  LocalMultimodalStatusView,
} from "./local-models-queries";
import { formatGigabytes } from "./local-models-rules";
import { multimodalActionMessages as actions } from "./multimodal-actions.messages";
import {
  computeUnifiedMultimodalBudget,
  type MultimodalRuntimeLiveState,
  type MultimodalSchedulingStrategy,
  type UnifiedMultimodalBudget,
} from "./multimodal-budget";

const MB = 1024 * 1024;

function strategyBadgeTone(strategy: MultimodalSchedulingStrategy): string {
  switch (strategy) {
    case "coexist":
      return "bg-(--app-status-success-surface) text-(--app-status-success-text)";
    case "soft_yield":
      return "bg-(--app-status-warning-surface) text-(--app-status-warning-text)";
    case "exclusive_lease":
    case "over_budget":
      return "bg-(--app-status-danger-surface) text-(--app-status-danger-text)";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function strategyLabel(
  strategy: MultimodalSchedulingStrategy,
  t: Translate,
): string {
  switch (strategy) {
    case "coexist":
      return t(m.multimodalStrategyCoexist);
    case "soft_yield":
      return t(m.multimodalStrategySoftYield);
    case "exclusive_lease":
      return t(m.multimodalStrategyExclusive);
    case "over_budget":
      return t(m.multimodalStrategyOverBudget);
    default:
      return String(strategy ?? "");
  }
}

function StrategyPill({
  className,
  label,
}: {
  className: string;
  label: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[11px] font-medium",
        className,
      )}
    >
      {label}
    </span>
  );
}

function modalityLabel(modality: string, t: Translate): string {
  switch (modality.toLowerCase()) {
    case "image":
      return t(m.multimodalModalityImage);
    case "video":
      return t(m.multimodalModalityVideo);
    case "audio":
      return t(m.multimodalModalityAudio);
    default:
      return modality;
  }
}

function runtimePillProps(
  runtime: MultimodalRuntimeLiveState,
  t: Translate,
): { className: string; label: string } {
  if (runtime.running) {
    return {
      className:
        "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
      label: runtime.activeModel
        ? t(m.multimodalRuntimeRunningModel, { model: runtime.activeModel })
        : t(m.multimodalStrategyActive),
    };
  }
  if (runtime.installed) {
    return {
      className:
        "bg-(--app-status-success-surface) text-(--app-status-success-text)",
      label: t(m.multimodalRuntimeReady),
    };
  }
  return {
    className: "bg-muted text-muted-foreground",
    label: t(m.multimodalRuntimeNotInstalled),
  };
}

function enginePillProps(
  engine: LocalMultimodalEngineView,
  t: Translate,
): { className: string; text: string } {
  if (engine.state === "installing") {
    return {
      className:
        "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
      text: t(m.multimodalEngineInstalling),
    };
  }
  if (engine.state === "uninstalling") {
    return {
      className:
        "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
      text: t(m.multimodalEngineUninstalling),
    };
  }
  if (engine.running) {
    return {
      className:
        "bg-(--app-status-success-surface) text-(--app-status-success-text)",
      text: t(m.multimodalEngineRunning),
    };
  }
  if (engine.installed) {
    return {
      className:
        "bg-(--app-status-success-surface) text-(--app-status-success-text)",
      text:
        engine.origin === "managed"
          ? t(m.multimodalEngineInstalledManaged)
          : t(m.multimodalEngineInstalledExternal),
    };
  }
  if (engine.state === "failed") {
    return {
      className:
        "bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
      text: t(m.multimodalEngineFailed),
    };
  }
  return {
    className: "bg-muted text-muted-foreground",
    text: t(m.multimodalRuntimeNotInstalled),
  };
}

function targetActionKey(
  targetType: LocalMultimodalActionRequest["target_type"],
  targetId: string,
): string {
  return `${targetType}:${targetId}`;
}

function simpleEngineLabel(
  engineId: LocalMultimodalEngineView["id"],
  t: Translate,
): string {
  switch (engineId) {
    case "omlx":
      return t(m.multimodalSimpleServiceRetrieval);
    case "mflux":
      return t(m.multimodalSimpleServiceImage);
    case "mlx-video":
      return t(m.multimodalSimpleServiceVideo);
    default:
      return t(m.multimodalSimpleServiceDefault);
  }
}

function simpleEngineInstallPhaseText(
  phase: string | null | undefined,
  t: Translate,
): string {
  switch ((phase ?? "").trim().toLowerCase()) {
    case "venv":
      return t(m.multimodalSimpleEnginePhasePreparing);
    case "install":
      return t(m.multimodalSimpleEnginePhaseInstalling);
    case "verify":
      return t(m.multimodalSimpleEnginePhaseVerifying);
    default:
      return t(m.multimodalSimpleEnginePhaseGeneric);
  }
}

type Control = LocalMultimodalEngineView | LocalMultimodalModelView;
interface ControlLabel {
  name: string;
  target: string;
}

// Group the entire displayed catalog, including busy and non-actionable rows.
// Use IDs only for stable ordering. Never announce a path or an opaque ID.
function controlLabels(
  budget: UnifiedMultimodalBudget,
  simple: boolean,
  t: Translate,
) {
  const presets = [...budget.imagePresets, budget.videoPreset];
  const { omlx, mflux, "mlx-video": video } = budget.enginesById;
  const rows = [
    ...(omlx ? [omlx, ...budget.retrievalModels] : []),
    ...(mflux
      ? [
          mflux,
          ...budget.imagePresets.map((preset) => budget.modelsById[preset.id]),
        ]
      : []),
    ...(video ? [video, budget.modelsById[budget.videoPreset.id]] : []),
  ];
  const groups = new Map<string, Control[]>();
  const labels = new Map<Control, ControlLabel>();
  for (const row of rows) {
    if (!row) continue;
    const fallback =
      "engine" in row
        ? t(ux.simpleFallbackModelName)
        : simpleEngineLabel(row.id, t);
    const name = simple
      ? "engine" in row
        ? formatSimpleModelName(
            { id: row.id, name: row.name, quant: row.quantization },
            fallback,
          )
        : fallback
      : row.name.trim() || fallback;
    labels.set(row, { name, target: name });
    const key = name.replace(/\s+/gu, " ").toLowerCase();
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  function detail(row: Control) {
    if (!("engine" in row)) return simpleEngineLabel(row.id, t);
    if (row.role === "embedding") return t(ch.hubModalityEmbedding);
    if (row.role === "rerank") return t(ch.hubModalityReranker);
    return (
      presets.find((preset) => preset.id === row.id)?.name ??
      t(m.multimodalGroupResidentTitle)
    );
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const peers = new Map<string, Control[]>();
    for (const row of group) {
      const purpose = detail(row);
      const samePurpose = peers.get(purpose) ?? [];
      samePurpose.push(row);
      peers.set(purpose, samePurpose);
    }
    for (const [purpose, matching] of peers) {
      matching.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      matching.forEach((row, index) => {
        const label = labels.get(row)!;
        label.target = t(actions.qualified, {
          name: label.name,
          detail:
            matching.length === 1
              ? purpose
              : t(actions.numbered, { detail: purpose, number: index + 1 }),
        });
      });
    }
  }
  return labels;
}

function TargetButton({
  children,
  target,
  ...props
}: ComponentProps<typeof Button> & { children: string; target: string }) {
  const t = useT();
  return (
    <Button
      {...props}
      aria-label={t(actions.target, { action: children, target })}
    >
      {children}
    </Button>
  );
}

function EngineControlBar({
  canMutate,
  engine,
  isSimpleMode = false,
  label: { name, target },
  onManageAction,
  pendingTargetKey,
  t,
}: {
  canMutate: boolean;
  engine: LocalMultimodalEngineView;
  isSimpleMode?: boolean;
  label: ControlLabel;
  onManageAction?: (request: LocalMultimodalActionRequest) => void;
  pendingTargetKey?: string | null;
  t: Translate;
}) {
  const pill = enginePillProps(engine, t);
  const key = targetActionKey("engine", engine.id);
  const pending = pendingTargetKey === key;
  const busy =
    pending || engine.state === "installing" || engine.state === "uninstalling";

  return (
    <div
      className="mt-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2"
      data-multimodal-engine={engine.id}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-foreground/90">
            {isSimpleMode ? name : t(m.multimodalEngineLabel, { name })}
          </span>
          {!isSimpleMode && engine.version ? (
            <span className="text-[10px] tabular-nums text-muted-foreground">
              v{engine.version}
            </span>
          ) : null}
          <StrategyPill className={pill.className} label={pill.text} />
        </div>

        {canMutate && onManageAction ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {engine.state === "installing" ? (
              <TargetButton
                target={target}
                disabled={pending}
                loading={pending}
                onClick={() =>
                  onManageAction({
                    action: "cancel",
                    target_id: engine.id,
                    target_type: "engine",
                  })
                }
                size="compact"
                tone="subtle"
              >
                {t(m.multimodalActionCancel)}
              </TargetButton>
            ) : null}

            {!engine.installed &&
            engine.state !== "installing" &&
            engine.can_install ? (
              <TargetButton
                target={target}
                disabled={busy}
                loading={pending}
                onClick={() =>
                  onManageAction({
                    action: "install",
                    target_id: engine.id,
                    target_type: "engine",
                  })
                }
                size="compact"
                tone="primary"
              >
                {engine.state === "failed"
                  ? t(m.multimodalActionRetry)
                  : t(m.multimodalActionInstallEngine)}
              </TargetButton>
            ) : null}

            {engine.installed && engine.supports_service_control ? (
              engine.running ? (
                engine.origin === "managed" ? (
                  <TargetButton
                    target={target}
                    disabled={busy}
                    loading={pending}
                    onClick={() =>
                      onManageAction({
                        action: "stop",
                        target_id: engine.id,
                        target_type: "engine",
                      })
                    }
                    size="compact"
                    tone="subtle"
                  >
                    {t(m.multimodalActionStopEngine)}
                  </TargetButton>
                ) : null
              ) : (
                <TargetButton
                  target={target}
                  disabled={busy}
                  loading={pending}
                  onClick={() =>
                    onManageAction({
                      action: "start",
                      target_id: engine.id,
                      target_type: "engine",
                    })
                  }
                  size="compact"
                  tone="secondary"
                >
                  {t(m.multimodalActionStartEngine)}
                </TargetButton>
              )
            ) : null}

            {engine.installed && engine.can_uninstall ? (
              <TargetButton
                target={target}
                data-voice-risk="confirm"
                disabled={busy}
                loading={pending}
                onClick={() =>
                  onManageAction({
                    action: "uninstall",
                    target_id: engine.id,
                    target_type: "engine",
                  })
                }
                size="compact"
                tone="danger"
              >
                {t(m.multimodalActionUninstallEngine)}
              </TargetButton>
            ) : null}
          </div>
        ) : null}
      </div>

      {engine.state === "installing" &&
      (isSimpleMode ? Boolean(engine.job) : Boolean(engine.job?.message)) ? (
        <p className="mt-1 text-[11px] text-muted-foreground">
          {isSimpleMode
            ? simpleEngineInstallPhaseText(engine.job?.phase, t)
            : engine.job?.message}
        </p>
      ) : null}
      {engine.state === "failed" &&
      (isSimpleMode || Boolean(engine.error?.message)) ? (
        <p className="mt-1 text-[11px] text-(--app-status-danger-text)">
          {isSimpleMode
            ? t(m.multimodalSimpleEngineFailedNote)
            : engine.error?.message}
        </p>
      ) : null}
    </div>
  );
}

// Mirror DISK_HEADROOM_BYTES in localmodels_multimodal/models.py for the hint.
const DOWNLOAD_RESERVE_MIB = 512;

// The catalog estimates full weights. Neither installed disk usage nor a
// previous job's progress proves how many bytes the next download can reuse.
// Only the downloader resolves files and checks the destination volume.
function downloadSpaceHint(
  size: number,
  free: number | undefined,
  t: Translate,
) {
  if (free === undefined || !Number.isSafeInteger(size) || size <= 0)
    return null;
  const required = size + DOWNLOAD_RESERVE_MIB * MB;
  if (!Number.isSafeInteger(required) || free >= required) return null;
  // The storage card rounds to tenths of a GiB. Show exact counts when
  // that precision could make the estimate and free space look identical.
  const format = (bytes: number) =>
    required - free < (1024 * MB) / 10
      ? t(actions.bytes, { value: bytes })
      : formatGigabytes(bytes, t);
  return t(actions.checkSpace, {
    size: format(required),
    free: format(free),
    reserve: DOWNLOAD_RESERVE_MIB,
  });
}

function offersDownload(model: LocalMultimodalModelView) {
  return (
    model.can_download &&
    !model.installed &&
    model.state !== "downloading" &&
    model.state !== "removing"
  );
}

function ModelControlRow({
  canMutate,
  computerId,
  diskFreeBytes,
  isSimpleMode = false,
  label: { name, target },
  model,
  onManageAction,
  peakBytes,
  pendingTargetKey,
  strategy,
  t,
}: {
  canMutate: boolean;
  computerId: string;
  diskFreeBytes?: number;
  isSimpleMode?: boolean;
  label: ControlLabel;
  model: LocalMultimodalModelView;
  onManageAction?: (request: LocalMultimodalActionRequest) => void;
  peakBytes?: number;
  pendingTargetKey?: string | null;
  strategy?: MultimodalSchedulingStrategy;
  t: Translate;
}) {
  const key = targetActionKey("model", model.id);
  const pending = pendingTargetKey === key;
  const downloading = model.state === "downloading";
  const removing = model.state === "removing";
  const busy = pending || downloading || removing;
  const showDownload = offersDownload(model);
  const previousShortfall =
    model.state === "failed" && model.error?.code === "DISK_INSUFFICIENT";
  const hintId = useId();
  const errorId = useId();
  const hint =
    canMutate && showDownload
      ? downloadSpaceHint(model.estimated_disk_bytes, diskFreeBytes, t)
      : null;
  const [confirmation, setConfirmation] = useState<{
    key: string;
    opener: HTMLButtonElement;
  } | null>(null);
  // Drop an open prompt as soon as the action or its target changes. A
  // later refresh must not resurrect a stale approval on another computer.
  const confirmationKey =
    hint && !busy
      ? JSON.stringify([
          computerId,
          model.engine,
          model.id,
          model.repo_id,
          model.state,
          target,
        ])
      : null;
  if (confirmation && confirmation.key !== confirmationKey) {
    setConfirmation(null);
  }
  const download = () =>
    onManageAction?.({
      action: "download",
      target_id: model.id,
      target_type: "model",
    });

  const doneBytes = model.job?.done_bytes ?? 0;
  const totalBytes = model.job?.total_bytes ?? model.estimated_disk_bytes;
  const progressPct =
    downloading && totalBytes > 0
      ? Math.min(100, Math.max(0, Math.round((doneBytes / totalBytes) * 100)))
      : 0;
  const speedBps = model.job?.bytes_per_second ?? 0;
  const displayDiskBytes =
    model.installed && model.disk_bytes > 0
      ? model.disk_bytes
      : model.estimated_disk_bytes;

  const statusPill = (() => {
    if (downloading) {
      return {
        className:
          "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
        label:
          progressPct > 0
            ? t(m.multimodalModelDownloadingPercent, { percent: progressPct })
            : t(m.multimodalModelDownloading),
      };
    }
    if (removing) {
      return {
        className:
          "bg-(--app-status-warning-surface) text-(--app-status-warning-text)",
        label: t(m.multimodalModelRemoving),
      };
    }
    if (model.installed) {
      return {
        className:
          "bg-(--app-status-success-surface) text-(--app-status-success-text)",
        label:
          model.origin === "external"
            ? t(m.multimodalModelExternal)
            : t(m.multimodalModelInstalled),
      };
    }
    if (model.state === "failed") {
      return {
        className:
          "bg-(--app-status-danger-surface) text-(--app-status-danger-text)",
        label: t(m.multimodalModelFailed),
      };
    }
    return {
      className: "bg-muted text-muted-foreground",
      label: t(m.multimodalModelNotInstalled),
    };
  })();

  return (
    <li
      className="rounded-lg border border-border/50 bg-background/40 px-2.5 py-2"
      data-multimodal-model={model.id}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="truncate font-medium text-foreground/90">
              {name}
            </span>
            <StrategyPill
              className={statusPill.className}
              label={statusPill.label}
            />
            {strategy ? (
              <StrategyPill
                className={strategyBadgeTone(strategy)}
                label={strategyLabel(strategy, t)}
              />
            ) : null}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[10px] tabular-nums text-muted-foreground">
            {!isSimpleMode && model.quantization ? (
              <>
                <span>{model.quantization}</span>
                <span aria-hidden>·</span>
              </>
            ) : null}
            <span>
              {Number.isSafeInteger(displayDiskBytes) && displayDiskBytes > 0
                ? t(m.multimodalDiskSize, {
                    size: formatGigabytes(displayDiskBytes, t),
                  })
                : t(m.hubSearchFitUnknown)}
            </span>
            {peakBytes ? (
              <>
                <span aria-hidden>·</span>
                <span>
                  {t(m.multimodalPeakSize, {
                    size: formatGigabytes(peakBytes, t),
                  })}
                </span>
              </>
            ) : null}
          </div>
        </div>

        {canMutate && onManageAction ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {downloading ? (
              <TargetButton
                target={target}
                disabled={pending}
                loading={pending}
                onClick={() =>
                  onManageAction({
                    action: "cancel",
                    target_id: model.id,
                    target_type: "model",
                  })
                }
                size="compact"
                tone="subtle"
              >
                {t(m.multimodalActionCancel)}
              </TargetButton>
            ) : null}

            {showDownload ? (
              <TargetButton
                target={target}
                aria-describedby={
                  [hint && hintId, previousShortfall && errorId]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
                aria-haspopup={hint ? "dialog" : undefined}
                disabled={busy}
                loading={pending}
                onClick={(event) => {
                  if (confirmationKey) {
                    setConfirmation({
                      key: confirmationKey,
                      opener: event.currentTarget,
                    });
                  } else {
                    download();
                  }
                }}
                size="compact"
                tone="secondary"
              >
                {model.state === "failed"
                  ? t(m.multimodalActionRetry)
                  : t(m.multimodalActionDownloadModel)}
              </TargetButton>
            ) : null}

            {model.installed && model.can_remove ? (
              <TargetButton
                target={target}
                data-voice-risk="confirm"
                disabled={busy}
                loading={pending}
                onClick={() =>
                  onManageAction({
                    action: "remove",
                    target_id: model.id,
                    target_type: "model",
                  })
                }
                size="compact"
                tone="danger"
              >
                {t(m.multimodalActionRemoveModel)}
              </TargetButton>
            ) : null}
          </div>
        ) : null}
      </div>

      {hint ? (
        <p
          className="mt-1 text-[11px] text-balance tabular-nums text-(--app-status-warning-text)"
          id={hintId}
        >
          {hint}
        </p>
      ) : null}

      {downloading ? (
        <div className="mt-1.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-200 motion-reduce:transition-none"
              style={{
                transform: `scaleX(${Math.max(0.04, progressPct / 100)})`,
              }}
            />
          </div>
          <div className="mt-1 flex items-center justify-between gap-2 text-[10px] tabular-nums text-muted-foreground">
            <span>
              {t(m.multimodalDownloadProgressBytes, {
                done: formatGigabytes(doneBytes, t),
                total: formatGigabytes(totalBytes, t),
              })}
            </span>
            {speedBps > 0 ? (
              <span>
                {t(m.multimodalSpeedMbps, {
                  speed: (speedBps / MB).toFixed(1),
                })}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {model.state === "failed" &&
      (previousShortfall || isSimpleMode || Boolean(model.error?.message)) ? (
        <p
          id={previousShortfall ? errorId : undefined}
          className="mt-1 text-[11px] text-(--app-status-danger-text)"
        >
          {previousShortfall
            ? t(actions.previousShortfall)
            : isSimpleMode
              ? t(m.multimodalSimpleModelFailedNote)
              : model.error?.message}
          {previousShortfall && !isSimpleMode && model.error?.message
            ? ` ${model.error.message}`
            : null}
        </p>
      ) : null}
      {confirmation && hint && confirmation.key === confirmationKey ? (
        <ConfirmDialog
          title={t(actions.confirmTitle, { target })}
          description={t(actions.confirmDetails, { estimate: hint })}
          confirmLabel={t(actions.continueDownload)}
          confirmTone="primary"
          onCancel={() => setConfirmation(null)}
          onConfirm={() => {
            setConfirmation(null);
            download();
          }}
          returnFocusTo={() => confirmation.opener}
        />
      ) : null}
    </li>
  );
}

/**
 * Real-time unified memory multimodal budget bar and interactive non-LLM
 * engine/model management cards for Apple Silicon / unified-memory Computers.
 */
export function MultimodalBudgetSection({
  actionError,
  hideSummaryBar = false,
  liveStatus,
  offline = false,
  onManageAction,
  pendingTargetKey,
  readOnly = false,
  view,
}: {
  actionError?: string | null;
  /** Hide the top memory bar when `HardwareBudgetBar` already renders it above. */
  hideSummaryBar?: boolean;
  liveStatus?: LocalMultimodalStatusView | null;
  offline?: boolean;
  onManageAction?: (request: LocalMultimodalActionRequest) => void;
  pendingTargetKey?: string | null;
  readOnly?: boolean;
  view: LocalModelsView;
}) {
  const t = useT();
  const isSimpleMode = useCheckupInterfaceMode()?.simple === true;
  const computerId = view.computer?.computer_id;
  const sameComputer = Boolean(
    computerId?.trim() && computerId === liveStatus?.computer_id,
  );
  const budget = useMemo(() => {
    if (sameComputer) return computeUnifiedMultimodalBudget(view, liveStatus);
    // The parent keys the runtime query by the selected computer even when
    // older library snapshots omit its ID. Preserve only read-only telemetry.
    if (computerId === undefined && liveStatus?.computer_id?.trim()) {
      const { computer_id, online, available, arbiter } = liveStatus;
      return computeUnifiedMultimodalBudget(view, {
        computer_id,
        online,
        available,
        arbiter,
      });
    }
    return computeUnifiedMultimodalBudget(view);
  }, [computerId, liveStatus, sameComputer, view]);

  if (!budget) return null;

  const activeText = formatGigabytes(budget.activeModelBytes, t);
  const ceilingText = formatGigabytes(budget.safeCeilingBytes, t);
  const totalText = formatGigabytes(budget.totalBytes, t);
  const pinnedText = formatGigabytes(budget.pinnedBytes, t);
  const retrievalEstText = formatGigabytes(budget.retrievalEstimatedBytes, t);
  const retrievalFootprint = budget.retrievalFootprint;
  const pinnedLegendText = (() => {
    switch (retrievalFootprint.kind) {
      case "measured_resident":
        return t(m.multimodalLegendPinnedMeasured, { size: pinnedText });
      case "estimated_resident":
        return t(m.multimodalLegendPinnedEstimated, { size: pinnedText });
      case "inactive":
        return t(m.multimodalLegendPinnedInactive, {
          reserve: retrievalEstText,
        });
      case "telemetry_unavailable":
        return t(m.multimodalLegendPinnedUnavailable, {
          reserve: retrievalEstText,
        });
      default: {
        const _exhaustive: never = retrievalFootprint;
        return _exhaustive;
      }
    }
  })();
  const residentPill = (() => {
    switch (retrievalFootprint.kind) {
      case "measured_resident":
        return retrievalFootprint.partial
          ? {
              className: strategyBadgeTone("coexist"),
              label: t(m.multimodalStrategyPartialMeasured),
            }
          : {
              className: strategyBadgeTone("coexist"),
              label: strategyLabel("coexist", t),
            };
      case "estimated_resident":
        return retrievalFootprint.partial
          ? {
              className: strategyBadgeTone("coexist"),
              label: t(m.multimodalStrategyPartialEstimated),
            }
          : {
              className: strategyBadgeTone("coexist"),
              label: t(m.multimodalStrategyCoexistEstimated),
            };
      case "inactive":
        return {
          className: "bg-muted text-muted-foreground",
          label: t(m.multimodalStrategyStandby),
        };
      case "telemetry_unavailable":
        return {
          className: "bg-muted text-muted-foreground",
          label: t(m.multimodalStrategyTelemetryUnavailable),
        };
      default: {
        const _exhaustive: never = retrievalFootprint;
        return _exhaustive;
      }
    }
  })();
  const residentNoteText = (() => {
    switch (retrievalFootprint.kind) {
      case "measured_resident":
        return retrievalFootprint.partial
          ? t(m.multimodalGroupResidentMeasuredPartialNote, {
              reserve: retrievalEstText,
              size: pinnedText,
            })
          : t(m.multimodalGroupResidentMeasuredNote, { size: pinnedText });
      case "estimated_resident":
        return retrievalFootprint.partial
          ? t(m.multimodalGroupResidentEstimatedPartialNote, {
              reserve: retrievalEstText,
              size: pinnedText,
            })
          : t(m.multimodalGroupResidentEstimatedNote, { size: pinnedText });
      case "inactive":
        return isSimpleMode
          ? t(m.multimodalGroupResidentInactiveSimpleNote, {
              size: retrievalEstText,
            })
          : t(m.multimodalGroupResidentInactiveNote, {
              size: retrievalEstText,
            });
      case "telemetry_unavailable":
        return t(m.multimodalGroupResidentTelemetryUnavailableNote, {
          size: retrievalEstText,
        });
      default: {
        const _exhaustive: never = retrievalFootprint;
        return _exhaustive;
      }
    }
  })();
  const llmText = formatGigabytes(budget.loadedLlmBytes, t);
  const onnxText = formatGigabytes(budget.onnxResidentBytes, t);
  const audioText = formatGigabytes(budget.audioResidentBytes, t);
  const activeBurstText = formatGigabytes(budget.activeMultimodalBytes, t);
  const reserveText = formatGigabytes(budget.hostReserveBytes, t);
  const headroomText = formatGigabytes(budget.headroomBytes, t);

  const canMutate = Boolean(
    sameComputer &&
    budget.managementAvailable &&
    view.available &&
    view.viewer_is_owner &&
    view.computer?.status === "online" &&
    !offline &&
    !readOnly &&
    onManageAction,
  );
  const reportedFree = sameComputer
    ? view.computer.host?.disk_free_bytes
    : undefined;
  const diskFreeBytes =
    reportedFree !== undefined &&
    Number.isSafeInteger(reportedFree) &&
    reportedFree >= 0
      ? reportedFree
      : undefined;
  const omlxEngine = budget.enginesById.omlx;
  const labels = controlLabels(budget, isSimpleMode, t);
  const mfluxEngine = budget.enginesById.mflux;
  const mlxVideoEngine = budget.enginesById["mlx-video"];
  const hasAnyInstalledImageModel = budget.imagePresets.some(
    (preset) => budget.modelsById[preset.id]?.installed,
  );
  const videoModel = budget.modelsById[budget.videoPreset.id];

  const yieldedLabel = budget.yieldedToModality
    ? budget.yieldedModels.length > 0
      ? t(m.multimodalArbiterYielded, {
          modality: modalityLabel(budget.yieldedToModality, t),
          models: budget.yieldedModels.join(" · "),
        })
      : t(m.multimodalArbiterYieldedGeneric, {
          modality: modalityLabel(budget.yieldedToModality, t),
        })
    : null;
  const imageRuntimePill =
    !mfluxEngine && budget.imageRuntime
      ? runtimePillProps(budget.imageRuntime, t)
      : null;
  const videoRuntimePill =
    !mlxVideoEngine && budget.videoRuntime
      ? runtimePillProps(budget.videoRuntime, t)
      : null;

  const statusTone = budget.overSafeCeiling
    ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
    : budget.nearSafeCeiling
      ? "bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
      : "bg-(--app-status-success-surface) text-(--app-status-success-text)";
  const statusText = budget.overSafeCeiling
    ? t(m.multimodalBudgetStatusOver)
    : budget.nearSafeCeiling
      ? t(m.multimodalBudgetStatusNear)
      : t(m.multimodalBudgetStatusSafe);

  const llmActive = budget.loadedLlmBytes > 0;
  const llmSummary =
    budget.loadedLlmNames.length > 0
      ? budget.loadedLlmNames.join(" · ")
      : t(m.multimodalGroupLlmStandby);

  return (
    <section
      aria-label={t(m.multimodalBudgetRegion)}
      className="mt-4 rounded-2xl border border-border bg-card px-4 py-3.5"
      data-multimodal-budget=""
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-sm font-medium text-foreground">
            {t(m.multimodalBudgetTitle)}
          </h2>
          <StrategyPill className={statusTone} label={statusText} />
          {yieldedLabel ? (
            <StrategyPill
              className="bg-(--app-status-warning-surface) text-(--app-status-warning-text)"
              label={yieldedLabel}
            />
          ) : null}
          {budget.exclusiveActive ? (
            <StrategyPill
              className="bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
              label={t(m.multimodalArbiterExclusiveActive)}
            />
          ) : null}
          {budget.queuedWaiters > 0 ? (
            <StrategyPill
              className="bg-muted text-muted-foreground"
              label={t(m.multimodalArbiterQueued, {
                count: budget.queuedWaiters,
              })}
            />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
          <span className="font-medium text-foreground">
            {t(m.multimodalBudgetActive, {
              active: activeText,
              ceiling: ceilingText,
            })}
          </span>
          <span aria-hidden>·</span>
          <span>
            {t(m.multimodalBudgetSafeLine, {
              ceiling: ceilingText,
              total: totalText,
            })}
          </span>
        </div>
      </div>

      {budget.managementAvailable ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {budget.platformSupported
            ? t(m.multimodalBudgetSubtitle)
            : t(m.multimodalPlatformUnsupportedNote)}
        </p>
      ) : null}

      {canMutate &&
      diskFreeBytes === undefined &&
      Array.from(labels.keys()).some(
        (row) => "engine" in row && offersDownload(row),
      ) ? (
        <p className="mt-1 text-xs text-muted-foreground">
          {t(actions.freeUnknown)}
        </p>
      ) : null}

      {actionError ? (
        <div className="mt-2.5">
          <FormFeedback tone="danger">{actionError}</FormFeedback>
        </div>
      ) : null}

      {hideSummaryBar ? null : (
        <>
          <div className="relative mt-3">
            <div
              aria-label={t(m.multimodalBudgetBarAria, {
                active: activeText,
                ceiling: ceilingText,
                total: totalText,
              })}
              className="relative flex h-2.5 w-full overflow-hidden rounded-full bg-muted"
              role="img"
            >
              {budget.hostReservePercent > 0 ? (
                <span
                  className="pointer-events-none absolute inset-y-0 right-0 bg-muted-foreground/20"
                  style={{ width: `${budget.hostReservePercent}%` }}
                  title={t(m.multimodalLegendReserve, { size: reserveText })}
                />
              ) : null}
              {budget.pinnedPercent > 0 ? (
                <span
                  className="relative z-10 h-full shrink-0 border-r border-card bg-lichen-500"
                  style={{ width: `${budget.pinnedPercent}%` }}
                  title={pinnedLegendText}
                />
              ) : null}
              {budget.llmPercent > 0 ? (
                <span
                  className={cn(
                    "relative z-10 h-full shrink-0 border-r border-card",
                    budget.overSafeCeiling ? "bg-app-warning" : "bg-rain-500",
                  )}
                  style={{ width: `${budget.llmPercent}%` }}
                  title={t(m.multimodalLegendLlm, { size: llmText })}
                />
              ) : null}
              {budget.onnxPercent > 0 ? (
                <span
                  className="relative z-10 h-full shrink-0 border-r border-card"
                  data-multimodal-bar-segment="onnx"
                  style={{
                    backgroundColor: "var(--telemetry-kv)",
                    width: `${budget.onnxPercent}%`,
                  }}
                  title={t(ch.poolLegendOnnx, { size: onnxText })}
                />
              ) : null}
              {budget.audioPercent > 0 ? (
                <span
                  className="relative z-10 h-full shrink-0 border-r border-card"
                  data-multimodal-bar-segment="audio"
                  style={{
                    backgroundColor: "var(--telemetry-voice)",
                    width: `${budget.audioPercent}%`,
                  }}
                  title={t(ch.poolLegendAudio, { size: audioText })}
                />
              ) : null}
              {budget.multimodalPercent > 0 ? (
                <span
                  className="relative z-10 h-full shrink-0 border-r border-card bg-primary"
                  style={{ width: `${budget.multimodalPercent}%` }}
                  title={t(m.multimodalLegendActiveBurst, {
                    size: activeBurstText,
                  })}
                />
              ) : null}
            </div>
            <span
              aria-hidden
              className="pointer-events-none absolute -top-0.5 z-20 h-3.5 w-0.5 -translate-x-1/2 rounded-full bg-app-danger"
              style={{ left: `${budget.safeCeilingPercent}%` }}
              title={t(m.multimodalLegendCeiling, { ceiling: ceilingText })}
            />
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[11px] tabular-nums text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className={cn(
                  "size-1.5 rounded-full",
                  budget.pinnedBytes > 0
                    ? "bg-lichen-500"
                    : "bg-muted-foreground/45",
                )}
              />
              {pinnedLegendText}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className={cn(
                  "size-1.5 rounded-full",
                  budget.overSafeCeiling ? "bg-app-warning" : "bg-rain-500",
                )}
              />
              {t(m.multimodalLegendLlm, { size: llmText })}
            </span>
            {budget.onnxResidentBytes > 0 ? (
              <span
                className="inline-flex items-center gap-1.5"
                data-multimodal-legend="onnx"
              >
                <span
                  aria-hidden
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: "var(--telemetry-kv)" }}
                />
                {t(ch.poolLegendOnnx, { size: onnxText })}
              </span>
            ) : null}
            {budget.audioResidentBytes > 0 ? (
              <span
                className="inline-flex items-center gap-1.5"
                data-multimodal-legend="audio"
              >
                <span
                  aria-hidden
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: "var(--telemetry-voice)" }}
                />
                {t(ch.poolLegendAudio, { size: audioText })}
              </span>
            ) : null}
            {budget.activeMultimodalBytes > 0 ? (
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden
                  className="size-1.5 rounded-full bg-primary"
                />
                {t(m.multimodalLegendActiveBurst, { size: activeBurstText })}
              </span>
            ) : null}
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className="size-1.5 rounded-full bg-app-danger"
              />
              {t(m.multimodalLegendCeiling, { ceiling: ceilingText })}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span
                aria-hidden
                className="size-1.5 rounded-full bg-muted-foreground/30"
              />
              {t(m.multimodalLegendReserve, { size: reserveText })}
            </span>
          </div>
        </>
      )}

      <div className="mt-3.5 grid gap-2.5 sm:grid-cols-2">
        <div
          className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5"
          data-resident-retrieval-card={retrievalFootprint.kind}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupResidentTitle)}
            </span>
            <StrategyPill
              className={residentPill.className}
              label={residentPill.label}
            />
          </div>

          {omlxEngine ? (
            <>
              <EngineControlBar
                canMutate={canMutate}
                engine={omlxEngine}
                isSimpleMode={isSimpleMode}
                label={labels.get(omlxEngine)!}
                onManageAction={onManageAction}
                pendingTargetKey={pendingTargetKey}
                t={t}
              />
              {budget.retrievalModels.length > 0 ? (
                <ul className="mt-2 space-y-1.5">
                  {budget.retrievalModels.map((model) => (
                    <ModelControlRow
                      canMutate={canMutate}
                      computerId={computerId}
                      diskFreeBytes={diskFreeBytes}
                      isSimpleMode={isSimpleMode}
                      key={model.id}
                      label={labels.get(model)!}
                      model={model}
                      onManageAction={onManageAction}
                      peakBytes={model.estimated_peak_bytes}
                      pendingTargetKey={pendingTargetKey}
                      t={t}
                    />
                  ))}
                </ul>
              ) : null}
              <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                {residentNoteText}
              </p>
              {budget.retrievalActive && !isSimpleMode ? (
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                  {t(m.multimodalGroupResidentSystemOneHint)}
                </p>
              ) : null}
            </>
          ) : (
            <>
              {!isSimpleMode ? (
                <p className="mt-1 break-words text-[11px] leading-snug font-medium text-foreground/85">
                  {t(m.multimodalGroupResidentModels)}
                </p>
              ) : null}
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                {residentNoteText}
              </p>
            </>
          )}
        </div>

        <div className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupLlmTitle)}
            </span>
            <StrategyPill
              className={
                llmActive
                  ? budget.overSafeCeiling
                    ? "bg-(--app-status-danger-surface) text-(--app-status-danger-text)"
                    : "bg-(--app-status-success-surface) text-(--app-status-success-text)"
                  : "bg-muted text-muted-foreground"
              }
              label={
                llmActive
                  ? t(m.multimodalStrategyActive)
                  : t(m.multimodalStrategyStandby)
              }
            />
          </div>
          <p className="mt-1 flex items-center justify-between gap-2 text-[11px] font-medium text-foreground/85">
            <span className="min-w-0 truncate">{llmSummary}</span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {llmText}
            </span>
          </p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            {budget.overSafeCeiling
              ? t(m.multimodalGroupLlmOverNote)
              : isSimpleMode
                ? t(m.multimodalGroupLlmHeadroomSimple, {
                    headroom: headroomText,
                  })
                : t(m.multimodalGroupLlmHeadroom, { headroom: headroomText })}
          </p>
        </div>

        <div className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupImageTitle)}
            </span>
            {imageRuntimePill ? (
              <StrategyPill
                className={imageRuntimePill.className}
                label={imageRuntimePill.label}
              />
            ) : null}
          </div>

          {mfluxEngine ? (
            <>
              <EngineControlBar
                canMutate={canMutate}
                engine={mfluxEngine}
                isSimpleMode={isSimpleMode}
                label={labels.get(mfluxEngine)!}
                onManageAction={onManageAction}
                pendingTargetKey={pendingTargetKey}
                t={t}
              />
              <ul className="mt-2 space-y-1.5">
                {budget.imagePresets.map((preset) => {
                  const managed = budget.modelsById[preset.id];
                  if (managed) {
                    return (
                      <ModelControlRow
                        canMutate={canMutate}
                        computerId={computerId}
                        diskFreeBytes={diskFreeBytes}
                        isSimpleMode={isSimpleMode}
                        key={preset.id}
                        label={labels.get(managed)!}
                        model={managed}
                        onManageAction={onManageAction}
                        peakBytes={preset.peakBytes}
                        pendingTargetKey={pendingTargetKey}
                        strategy={preset.strategy}
                        t={t}
                      />
                    );
                  }
                  return (
                    <li
                      className="flex items-center justify-between gap-2 text-[11px]"
                      key={preset.id}
                    >
                      <span className="min-w-0 truncate font-medium text-foreground/90">
                        {preset.name}
                        <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">
                          {t(m.multimodalPeakSize, {
                            size: formatGigabytes(preset.peakBytes, t),
                          })}
                        </span>
                      </span>
                      <StrategyPill
                        className={strategyBadgeTone(preset.strategy)}
                        label={strategyLabel(preset.strategy, t)}
                      />
                    </li>
                  );
                })}
              </ul>
              {!mfluxEngine.installed && hasAnyInstalledImageModel ? (
                <p className="mt-1.5 text-[11px] text-(--app-status-warning-text)">
                  {t(m.multimodalEngineRequiredHint, {
                    engine: isSimpleMode
                      ? simpleEngineLabel(mfluxEngine.id, t)
                      : mfluxEngine.name,
                  })}
                </p>
              ) : null}
            </>
          ) : (
            <ul className="mt-1.5 space-y-1">
              {budget.imagePresets.map((preset) => (
                <li
                  className="flex items-center justify-between gap-2 text-[11px]"
                  key={preset.id}
                >
                  <span className="min-w-0 truncate font-medium text-foreground/90">
                    {preset.name}
                    <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">
                      {t(m.multimodalPeakSize, {
                        size: formatGigabytes(preset.peakBytes, t),
                      })}
                    </span>
                  </span>
                  <StrategyPill
                    className={strategyBadgeTone(preset.strategy)}
                    label={strategyLabel(preset.strategy, t)}
                  />
                </li>
              ))}
            </ul>
          )}

          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
            {isSimpleMode
              ? t(m.multimodalGroupImageSimpleNote)
              : t(m.multimodalGroupImageNote)}
          </p>
        </div>

        <div className="min-w-0 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {t(m.multimodalGroupVideoTitle)}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {videoRuntimePill ? (
                <StrategyPill
                  className={videoRuntimePill.className}
                  label={videoRuntimePill.label}
                />
              ) : null}
              <StrategyPill
                className={strategyBadgeTone(budget.videoPreset.strategy)}
                label={strategyLabel(budget.videoPreset.strategy, t)}
              />
            </div>
          </div>

          {mlxVideoEngine ? (
            <>
              <EngineControlBar
                canMutate={canMutate}
                engine={mlxVideoEngine}
                isSimpleMode={isSimpleMode}
                label={labels.get(mlxVideoEngine)!}
                onManageAction={onManageAction}
                pendingTargetKey={pendingTargetKey}
                t={t}
              />
              {videoModel ? (
                <ul className="mt-2 space-y-1.5">
                  <ModelControlRow
                    canMutate={canMutate}
                    computerId={computerId}
                    diskFreeBytes={diskFreeBytes}
                    isSimpleMode={isSimpleMode}
                    label={labels.get(videoModel)!}
                    model={videoModel}
                    onManageAction={onManageAction}
                    peakBytes={budget.videoPreset.peakBytes}
                    pendingTargetKey={pendingTargetKey}
                    t={t}
                  />
                </ul>
              ) : (
                <p className="mt-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-foreground/85">
                  <span className="min-w-0 truncate">
                    {budget.videoPreset.name}
                  </span>
                  <span className="shrink-0 tabular-nums text-muted-foreground">
                    {t(m.multimodalPeakSize, {
                      size: formatGigabytes(budget.videoPreset.peakBytes, t),
                    })}
                  </span>
                </p>
              )}
              {!mlxVideoEngine.installed && videoModel?.installed ? (
                <p className="mt-1.5 text-[11px] text-(--app-status-warning-text)">
                  {t(m.multimodalEngineRequiredHint, {
                    engine: isSimpleMode
                      ? simpleEngineLabel(mlxVideoEngine.id, t)
                      : mlxVideoEngine.name,
                  })}
                </p>
              ) : null}
            </>
          ) : (
            <p className="mt-1 flex items-center justify-between gap-2 text-[11px] font-medium text-foreground/85">
              <span className="min-w-0 truncate">
                {budget.videoPreset.name}
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {t(m.multimodalPeakSize, {
                  size: formatGigabytes(budget.videoPreset.peakBytes, t),
                })}
              </span>
            </p>
          )}

          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
            {isSimpleMode
              ? t(m.multimodalGroupVideoSimpleNote)
              : t(m.multimodalGroupVideoNote)}
          </p>
        </div>
      </div>

      {/* ONNX & Audio Runtime Memory Pool Breakdown (honest live resident footprint) */}
      <div
        className="mt-3 rounded-xl border border-border/70 bg-muted/20 px-3 py-2.5"
        data-multimodal-pool-breakdown={
          budget.onnxResidentBytes > 0 || budget.audioResidentBytes > 0
            ? "active"
            : "standby"
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] font-medium text-foreground">
              {t(ch.poolBreakdownTitle)}
            </span>
            {budget.residentMemoryEstimated &&
            (budget.onnxResidentBytes > 0 || budget.audioResidentBytes > 0) ? (
              <span
                className="inline-flex items-center rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
                data-pool-estimated-badge=""
              >
                {t(ch.poolEstimatedBadge)}
              </span>
            ) : null}
          </div>
          {budget.onnxResidentBytes === 0 && budget.audioResidentBytes === 0 ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] tabular-nums text-muted-foreground">
              <span
                className="inline-flex items-center gap-1.5"
                data-pool-segment="onnx"
              >
                <span
                  aria-hidden
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: "var(--telemetry-kv)" }}
                />
                {isSimpleMode
                  ? t(m.multimodalSimplePoolAssistLabel)
                  : t(ch.poolOnnxLabel)}
                : {t(ch.poolStandbyZero)}
              </span>
              <span
                className="inline-flex items-center gap-1.5"
                data-pool-segment="audio"
              >
                <span
                  aria-hidden
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: "var(--telemetry-voice)" }}
                />
                {isSimpleMode
                  ? t(m.multimodalSimplePoolVoiceLabel)
                  : t(ch.poolAudioLabel)}
                : {t(ch.poolStandbyZero)}
              </span>
            </div>
          ) : null}
        </div>
        {budget.onnxResidentBytes > 0 || budget.audioResidentBytes > 0 ? (
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <div
              className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/80 px-2.5 py-2"
              data-pool-segment="onnx"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: "var(--telemetry-kv)" }}
                  />
                  <span className="truncate text-xs font-medium text-foreground">
                    {isSimpleMode
                      ? t(m.multimodalSimplePoolAssistLabel)
                      : t(ch.poolOnnxLabel)}
                  </span>
                </div>
                {!isSimpleMode && budget.onnxActiveModels.length > 0 ? (
                  <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                    {t(ch.poolActiveModelsList, {
                      models: budget.onnxActiveModels.join(" · "),
                    })}
                  </p>
                ) : null}
              </div>
              <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-foreground">
                {budget.onnxResidentBytes > 0
                  ? onnxText
                  : t(ch.poolStandbyZero)}
              </span>
            </div>

            <div
              className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/80 px-2.5 py-2"
              data-pool-segment="audio"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: "var(--telemetry-voice)" }}
                  />
                  <span className="truncate text-xs font-medium text-foreground">
                    {isSimpleMode
                      ? t(m.multimodalSimplePoolVoiceLabel)
                      : t(ch.poolAudioLabel)}
                  </span>
                </div>
                {!isSimpleMode && budget.audioActiveModels.length > 0 ? (
                  <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                    {t(ch.poolActiveModelsList, {
                      models: budget.audioActiveModels.join(" · "),
                    })}
                  </p>
                ) : null}
              </div>
              <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-foreground">
                {budget.audioResidentBytes > 0
                  ? audioText
                  : t(ch.poolStandbyZero)}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
